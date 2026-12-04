// packed-lighting.js — PackedLighting for the WebGPU renderer (three r186+).
//
// Adapted from three's own `DynamicLighting` / `DynamicLightsNode`
// (examples/jsm/tsl/lighting/DynamicLightsNode.js, MIT, (c) three.js authors).
// Non-shadow-casting POINT, SPOT and AMBIENT lights are packed: each type is read from uniform
// arrays inside ONE loop, so adding/removing lights never changes the shader (no recompiles).
//
// Differences from the stock addon:
//   * Directional and hemisphere lights are NOT packed. Every array becomes its own uniform buffer
//     in the fragment shader and WebGPU's per-stage limit is 12; packing all four light types
//     (12 arrays + the base buffer) exceeded it and pipelines could not be created.
//   * Lights whose contribution is exactly zero at a pixel (out of range, outside the cone, zero
//     intensity) skip the lighting-model call entirely (`skipBlackLights`). Same image, noticeably
//     less GPU time in scenes with many local lights.
//   * Material-level lightings (environment map / IBL, light map, AO) are kept. The stock addon dropped
//     them in r186, so materials with an env map (marble, polished floors) went dark.
//   * The light type key is `light.type`, NOT `constructor.name`: minifiers rename classes and packing
//     would silently turn off (every light became its own node; shader setup got 4-5x slower).
//
// Usage:
//   import { PackedLighting } from './packed-lighting.js';
//   renderer.lighting = new PackedLighting({ maxPointLights: 64, maxSpotLights: 40 });
import { Lighting, LightsNode, NodeUtils } from 'three/webgpu';
import { nodeObject, If, Loop, getDistanceAttenuation, positionView, smoothstep, vec3 } from 'three/tsl';
import AmbientLightDataNode from 'three/addons/tsl/lighting/data/AmbientLightDataNode.js';
import PointLightDataNode from 'three/addons/tsl/lighting/data/PointLightDataNode.js';
import SpotLightDataNode from 'three/addons/tsl/lighting/data/SpotLightDataNode.js';

// Module-level switch; PackedLighting({ skipBlackLights:false }) flips it for all instances.
let SKIP_BLACK = true;
function direct(builder, lightingModel, data) {
    if (!SKIP_BLACK) { lightingModel.direct(data, builder); return; }
    const c = data.lightColor;
    If(c.r.add(c.g).add(c.b).greaterThan(0), () => { lightingModel.direct(data, builder); });
}

class PointLightPacked extends PointLightDataNode {
    static get type() { return 'PointLightPacked'; }
    setup(builder) {
        const surfacePosition = builder.context.positionView || positionView;
        const { lightingModel, reflectedLight } = builder.context;
        const dynDiffuse = vec3(0).toVar('dynPointDiffuse');
        const dynSpecular = vec3(0).toVar('dynPointSpecular');
        Loop(this.countNode, ({ i }) => {
            const positionAndCutoff = this.positionsAndCutoffNode.element(i);
            const lightViewPosition = positionAndCutoff.xyz;
            const cutoffDistance = positionAndCutoff.w;
            const decayExponent = this.decaysNode.element(i).x;
            const lightVector = lightViewPosition.sub(surfacePosition).toVar();
            const lightDirection = lightVector.normalize().toVar();
            const lightDistance = lightVector.length();
            const attenuation = getDistanceAttenuation({ lightDistance, cutoffDistance, decayExponent });
            const lightColor = this.colorsNode.element(i).mul(attenuation).toVar();
            direct(builder, lightingModel, {
                lightDirection, lightColor,
                lightNode: { light: {}, shadowNode: null },
                reflectedLight: { directDiffuse: dynDiffuse, directSpecular: dynSpecular },
            });
        });
        reflectedLight.directDiffuse.addAssign(dynDiffuse);
        reflectedLight.directSpecular.addAssign(dynSpecular);
    }
}
class SpotLightPacked extends SpotLightDataNode {
    static get type() { return 'SpotLightPacked'; }
    setup(builder) {
        const surfacePosition = builder.context.positionView || positionView;
        const { lightingModel, reflectedLight } = builder.context;
        const dynDiffuse = vec3(0).toVar('dynSpotDiffuse');
        const dynSpecular = vec3(0).toVar('dynSpotSpecular');
        Loop(this.countNode, ({ i }) => {
            const positionAndCutoff = this.positionsAndCutoffNode.element(i);
            const lightViewPosition = positionAndCutoff.xyz;
            const cutoffDistance = positionAndCutoff.w;
            const directionAndDecay = this.directionsAndDecayNode.element(i);
            const spotDirection = directionAndDecay.xyz;
            const decayExponent = directionAndDecay.w;
            const cone = this.conesNode.element(i);
            const coneCos = cone.x;
            const penumbraCos = cone.y;
            const lightVector = lightViewPosition.sub(surfacePosition).toVar();
            const lightDirection = lightVector.normalize().toVar();
            const lightDistance = lightVector.length();
            const angleCos = lightDirection.dot(spotDirection);
            const spotAttenuation = smoothstep(coneCos, penumbraCos, angleCos);
            const distanceAttenuation = getDistanceAttenuation({ lightDistance, cutoffDistance, decayExponent });
            const lightColor = this.colorsNode.element(i).mul(spotAttenuation).mul(distanceAttenuation).toVar();
            direct(builder, lightingModel, {
                lightDirection, lightColor,
                lightNode: { light: {}, shadowNode: null },
                reflectedLight: { directDiffuse: dynDiffuse, directSpecular: dynSpecular },
            });
        });
        reflectedLight.directDiffuse.addAssign(dynDiffuse);
        reflectedLight.directSpecular.addAssign(dynSpecular);
    }
}

const _lightNodes = new WeakMap();
const _summary = [];
const _dataClass = { AmbientLight: AmbientLightDataNode, PointLight: PointLightPacked, SpotLight: SpotLightPacked };
const _capName = { PointLight: 'maxPointLights', SpotLight: 'maxSpotLights' };

// Type key is `l.type`, never `constructor.name`: minification renames three's classes
// (PointLight -> short name) and packing would silently switch off (measured: shader setup 6 s -> 27 s).
const isPackable = (l) => l.isNode !== true && l.castShadow !== true &&
    !(l.isSpotLight === true && (l.map !== null || l.colorNode !== undefined)) &&
    _dataClass[l.type] !== undefined;

class PackedLightsNode extends LightsNode {
    static get type() { return 'PackedLightsNode'; }
    constructor(options) {
        super();
        this.maxPointLights = options.maxPointLights;
        this.maxSpotLights = options.maxSpotLights;
        this._data = new Map();
        // If you cull dim lights before they reach the renderer, a light type may first appear many frames in
        // and trigger a recompile. Point and spot are registered up front so the cache key stays constant.
        this._data.set('PointLight', new _dataClass.PointLight(this.maxPointLights));
        this._data.set('SpotLight', new _dataClass.SpotLight(this.maxSpotLights));
    }
    customCacheKey() {
        const types = new Set(this._data.keys());
        for (const l of this._lights) {
            if (isPackable(l)) { types.add(l.type); continue; }
            _summary.push(l.id, l.castShadow ? 1 : 0);
            if (l.isSpotLight === true) _summary.push(l.map !== null ? l.map.id : -1, l.colorNode ? l.colorNode.getCacheKey() : -1);
        }
        for (const t of [...types].sort()) _summary.push(NodeUtils.hashString(t));
        const key = NodeUtils.hashArray(_summary);
        _summary.length = 0;
        return key;
    }
    setupLightsNode(builder) {
        const byType = new Map();
        // Material-level lightings (env map / IBL, light map, AO): in r186 they arrive in this list together
        // with the scene lights. The stock addon skipped them, so env-mapped materials went dark.
        const nodes = [...(builder.context.materialLightings || [])];
        const lights = this._lights.sort((a, b) => a.id - b.id);
        const library = builder.renderer.library;
        for (const l of lights) {
            if (l.isNode === true) { nodes.push(nodeObject(l)); continue; }
            if (isPackable(l)) {
                const t = l.type;
                if (!byType.has(t)) byType.set(t, []);
                byType.get(t).push(l);
                continue;
            }
            const Cls = library.getLightNodeClass(l.constructor);
            if (Cls === null) continue;
            if (!_lightNodes.has(l)) _lightNodes.set(l, new Cls(l));
            nodes.push(_lightNodes.get(l));
        }
        for (const [t, list] of byType) {
            let node = this._data.get(t);
            if (node === undefined) {
                const cap = _capName[t] ? this[_capName[t]] : undefined;
                node = cap !== undefined ? new _dataClass[t](cap) : new _dataClass[t]();
                this._data.set(t, node);
            }
            node.setLights(list);
            nodes.push(node);
        }
        // A type seen once stays in the shader even when it has 0 lights right now: keeps the cache key stable.
        for (const [t, node] of this._data) {
            if (!byType.has(t)) { node.setLights([]); nodes.push(node); }
        }
        return nodes;
    }
    setLights(lights) {
        super.setLights(lights);
        if (this._data.size > 0) {
            const byType = new Map();
            for (const l of lights) {
                if (!isPackable(l)) continue;
                const t = l.type;
                if (!byType.has(t)) byType.set(t, []);
                byType.get(t).push(l);
            }
            for (const [t, node] of this._data) node.setLights(byType.get(t) || []);
        }
        return this;
    }
    get hasLights() { return super.hasLights || this._data.size > 0; }
}

const _default = new LightsNode();
export class PackedLighting extends Lighting {
    constructor(options = {}) {
        super();
        this.options = { maxPointLights: 64, maxSpotLights: 40, skipBlackLights: true, ...options };
        SKIP_BLACK = this.options.skipBlackLights !== false;
        this._nodes = new WeakMap();
    }
    createNode(lights = []) { return new PackedLightsNode(this.options).setLights(lights); }
    getNode(scene) {
        if (scene.isQuadMesh) return _default;
        let d = this._nodes.get(scene);
        if (d === undefined) { d = this.createNode(); this._nodes.set(scene, d); }
        return d;
    }
}
