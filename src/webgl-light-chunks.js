// webgl-light-chunks.js — two small ShaderChunk patches for WebGL lighting (MeshStandard/Physical materials).
//
//  1) skipInvisibleLights  — three's forward renderer runs the FULL light formula (GGX + Fresnel, plus a second layer on
//     clearcoat floors) for every point/spot light at every lit pixel, even when the light does not reach that pixel
//     (out of range, outside the spot cone, zero intensity) and the result is multiplied by 0. This wraps the point
//     and spot RE_Direct calls in `if ( directLight.visible )`. The skipped term is exactly 0, so the image is identical.
//     In one museum scene with ~25 ranged lights per pixel, the light loop was ~80% of GPU time (GTX 1660S, high quality).
//
//  2) cheapLights(material, true) — marks a material so direct light is only Lambert diffuse (no GGX / Fresnel). Meant for
//     a "low quality" profile where everything is fully rough/matt anyway: there, per-light specular adds almost nothing
//     but is the most expensive part of the light loop (16 lights per pixel on phones). Only applied to materials that are
//     already matte (roughness >= 0.9, metalness <= 0.05, no clearcoat), so the brightness difference stays within a few percent.
//
// They edit chunk TEXT, so they depend on the exact three.js revision. Each patch checks that the text it expects is
// there and returns false if not (nothing is changed). Tested against three r186.
//
// Usage (BEFORE creating the renderer / compiling materials):
//   import { installLightChunks, cheapLights } from './webgl-light-chunks.js';
//   const applied = installLightChunks();            // { skipInvisibleLights: true, cheapLights: true }
//   cheapLights(material, true);                     // then material.needsUpdate is set for you
import * as THREE from 'three';

const CHEAP = 'CHEAP_LIGHT';

export function installLightChunks({ skipInvisibleLights = true, cheap = true } = {}) {
    const applied = { skipInvisibleLights: false, cheapLights: false };
    const C = THREE.ShaderChunk;

    if (skipInvisibleLights) {
        const name = 'lights_fragment_begin';
        const call = 'RE_Direct( directLight, geometryPosition, geometryNormal, geometryViewDir, geometryClearcoatNormal, material, reflectedLight );';
        const chunk = C[name] || '';
        // The first two calls are the point and spot loops (the later ones are directional/sun lights: always visible).
        const i1 = chunk.indexOf(call);
        const i2 = i1 >= 0 ? chunk.indexOf(call, i1 + call.length) : -1;
        if (chunk.indexOf('SKIP_INVISIBLE_LIGHTS') >= 0) applied.skipInvisibleLights = true;
        else if (i2 > 0 && chunk.indexOf('NUM_POINT_LIGHTS') < i1 && chunk.indexOf('NUM_SPOT_LIGHTS') < i2) {
            const wrapped = '/* SKIP_INVISIBLE_LIGHTS */ if ( directLight.visible ) { ' + call + ' }';
            C[name] = chunk.slice(0, i1) + wrapped + chunk.slice(i1 + call.length, i2) + wrapped + chunk.slice(i2 + call.length);
            applied.skipInvisibleLights = true;
        }
    }

    if (cheap) {
        const name = 'lights_physical_pars_fragment';
        const chunk = C[name] || '';
        const i = chunk.indexOf('void RE_Direct_Physical(');
        const j = i >= 0 ? chunk.indexOf('{', i) : -1;
        if (chunk.indexOf(CHEAP) >= 0) applied.cheapLights = true;
        else if (j > 0 && chunk.indexOf('material.diffuseContribution') >= 0) {
            C[name] = chunk.slice(0, j + 1) + `
	#ifdef ${CHEAP}
		reflectedLight.directDiffuse += saturate( dot( geometryNormal, directLight.direction ) ) * directLight.color * BRDF_Lambert( material.diffuseContribution );
		return;
	#endif
` + chunk.slice(j + 1);
            applied.cheapLights = true;
        }
    }
    return applied;
}

/** Turn the Lambert-only light path on/off for one MeshStandard/Physical material. Returns true if the material changed. */
export function cheapLights(material, on, { force = false } = {}) {
    if (!material || material.isMeshStandardMaterial !== true) return false;
    // only matte materials: with gloss/metal/clearcoat the specular term is visible
    if (on && !force && ((material.clearcoat || 0) > 0 || material.metalness > 0.05 || material.roughness < 0.9)) on = false;
    const has = !!(material.defines && material.defines[CHEAP] !== undefined);
    if (has === on) return false;
    const d = Object.assign({}, material.defines);   // `defines` may be shared with clones
    if (on) d[CHEAP] = ''; else delete d[CHEAP];
    material.defines = d;
    material.needsUpdate = true;
    return true;
}
