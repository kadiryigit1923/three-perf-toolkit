// cheap-bloom.js — a post-process glow that costs roughly 3% of a full bloom chain.
//
// Why: the stock UnrealBloomPass chain wants a half-float scene target plus ~5 blur levels at
// full resolution. That is too much for phones. This module does NOT touch how the scene is drawn:
// the scene renders straight to the canvas as usual (MSAA, shader cache and pre-compilation all
// stay as they are). Afterwards:
//   1) the canvas is copied once into a texture (one full-size copy),
//   2) it is downsampled to 1/4 size while a brightness threshold is applied (4 taps),
//   3) it goes down to 1/8, 1/16, 1/32 and comes back up (every pass is 4 taps on a small target;
//      the whole pyramid costs about 14% of a full-screen pass in pixels), refreshed every
//      `updateInterval` frames,
//   4) the 1/4-size result is added on top of the canvas with ONE tap and additive blending.
// Full-screen cost: 1 copy + 1 single-tap pass. If anything throws, the effect disables itself
// permanently (the scene has already been drawn, so the frame is never lost).
//
// Works on WebGL (ShaderMaterial) and WebGPU (TSL twin). The WebGPU path reads the canvas back
// through renderer internals (`renderer._textures`, `renderer.backend`): see the note in README.
//
// Usage:
//   import * as THREE from 'three';
//   import { createCheapBloom } from './cheap-bloom.js';
//   const bloom = createCheapBloom(renderer);                       // WebGLRenderer
//   const bloom = createCheapBloom(renderer, { webgpu: true, TSL, WebGPU }); // WebGPURenderer
//   // each frame, AFTER renderer.render(scene, camera):
//   bloom.render(camera);
import * as THREE from 'three';

const DEFAULTS = {
    webgpu: false,
    TSL: null,                 // `import * as TSL from 'three/tsl'`   (WebGPU only)
    WebGPU: null,              // `import * as WebGPU from 'three/webgpu'` (WebGPU only)
    threshold: [0.9, 1.0],     // display-space brightness: only overbright whites glow
    upWeights: [0.8, 0.45],    // [this level, level coming from the smaller (wider) one]
    strength: 1.0,
    updateInterval: 2,         // refresh the glow texture every N frames (1 = every frame)
    exclude: null,             // () => Object3D[]  objects whose screen rectangle must NOT glow (max 4)
};
const EXCLUDE_MAX = 4;

const _boxes = new WeakMap(), _v = new THREE.Vector3(), _box = new THREE.Box3();

// Writes the screen-space rectangles (0..1 uv) of the excluded objects into `out` (Vector4[4]).
// Objects are assumed static: the world box is computed once.
function excludeRects(camera, list, out) {
    let n = 0;
    for (const o of list) {
        if (!o || n >= EXCLUDE_MAX) continue;
        let visible = true;
        for (let q = o; q; q = q.parent) if (!q.visible) { visible = false; break; }
        if (!visible || !o.parent) continue;
        let b = _boxes.get(o);
        if (!b) { o.updateWorldMatrix(true, true); b = new THREE.Box3().setFromObject(o); _boxes.set(o, b); }
        let x0 = 2, y0 = 2, x1 = -2, y1 = -2, behind = false;
        for (let i = 0; i < 8; i++) {
            _v.set(i & 1 ? b.max.x : b.min.x, i & 2 ? b.max.y : b.min.y, i & 4 ? b.max.z : b.min.z).applyMatrix4(camera.matrixWorldInverse);
            if (_v.z > -0.05) { behind = true; break; }
            _v.applyMatrix4(camera.projectionMatrix);
            x0 = Math.min(x0, _v.x); x1 = Math.max(x1, _v.x); y0 = Math.min(y0, _v.y); y1 = Math.max(y1, _v.y);
        }
        if (behind) {
            // a corner is behind the camera: if the camera is inside/near the box, cover the whole screen
            _box.copy(b);
            if (_box.distanceToPoint(camera.position) > 0.5) continue;
            out[n++].set(0, 0, 1, 1);
            continue;
        }
        if (x1 < -1 || x0 > 1 || y1 < -1 || y0 > 1) continue;
        out[n++].set(x0 * 0.5 + 0.5 - 0.01, y0 * 0.5 + 0.5 - 0.01, x1 * 0.5 + 0.5 + 0.01, y1 * 0.5 + 0.5 + 0.01);
    }
    for (; n < EXCLUDE_MAX; n++) out[n].set(2, 2, 2, 2);
}

export function createCheapBloom(renderer, options = {}) {
    const o = { ...DEFAULTS, ...options };
    const gpu = !!o.webgpu, T = o.TSL;
    if (gpu && (!o.TSL || !o.WebGPU)) throw new Error('createCheapBloom: webgpu:true needs { TSL, WebGPU } namespaces');

    const cam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    const scene = new THREE.Scene();
    const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), null); quad.frustumCulled = false; scene.add(quad);
    const size = new THREE.Vector2(), rect = new THREE.Vector4();
    const fakeCtx = { renderTarget: null, camera: {}, depthTexture: null, textures: null };
    const EX = Array.from({ length: EXCLUDE_MAX }, () => new THREE.Vector4(2, 2, 2, 2));
    let EXU = null;
    let w0 = 0, h0 = 0, frame = null, H = null, failed = false, M = null, flip = 0, ready = false;

    const target = (w, h) => {
        const p = { depthBuffer: false, stencilBuffer: false, type: THREE.UnsignedByteType, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter, generateMipmaps: false };
        return gpu ? new THREE.RenderTarget(w, h, p) : new THREE.WebGLRenderTarget(w, h, p);
    };
    function resize(w, h) {
        w0 = w; h0 = h;
        if (frame) frame.dispose();
        frame = new THREE.FramebufferTexture(w, h);
        frame.minFilter = frame.magFilter = THREE.LinearFilter; frame.generateMipmaps = false;
        if (H) for (const k in H) H[k].dispose();
        const b = (n) => [Math.max(2, Math.round(w / n)), Math.max(2, Math.round(h / n))];
        // a/b/c/d = 1/4, 1/8, 1/16, 1/32 going down; c2/b2/a2 = coming back up
        H = { a: target(...b(4)), b: target(...b(8)), c: target(...b(16)), d: target(...b(32)), c2: target(...b(16)), b2: target(...b(8)), a2: target(...b(4)) };
        ready = false;
    }

    // ── materials ──
    function webglMaterials() {
        const V = 'varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }';
        const four = 'vec3 four(sampler2D t) { return (texture2D(t, vUv + px).rgb + texture2D(t, vUv - px).rgb + texture2D(t, vUv + vec2(px.x, -px.y)).rgb + texture2D(t, vUv + vec2(-px.x, px.y)).rgb) * 0.25; }';
        const make = (f, extra = {}) => new THREE.ShaderMaterial(Object.assign({
            vertexShader: V, depthTest: false, depthWrite: false, toneMapped: false,
            uniforms: { t1: { value: null }, t2: { value: null }, px: { value: new THREE.Vector2() } },
            fragmentShader: 'uniform sampler2D t1; uniform sampler2D t2; uniform vec2 px; varying vec2 vUv;\n' + four + '\n' + f,
        }, extra));
        const [t0, t1] = o.threshold, [uw0, uw1] = o.upWeights;
        return {
            threshold: make(`uniform vec4 excl[${EXCLUDE_MAX}];
float outside() { for (int i = 0; i < ${EXCLUDE_MAX}; i++) { vec4 h = excl[i]; if (vUv.x > h.x && vUv.y > h.y && vUv.x < h.z && vUv.y < h.w) return 0.0; } return 1.0; }
void main() { vec3 c = four(t1); float m = max(c.r, max(c.g, c.b)); gl_FragColor = vec4(c * smoothstep(${t0.toFixed(3)}, ${t1.toFixed(3)}, m) * outside(), 1.0); }`),
            down: make('void main() { gl_FragColor = vec4(four(t1), 1.0); }'),
            up: make(`void main() { gl_FragColor = vec4(four(t1) * ${uw0.toFixed(3)} + texture2D(t2, vUv).rgb * ${uw1.toFixed(3)}, 1.0); }`),
            blit: make(`void main() { gl_FragColor = vec4(texture2D(t1, vUv).rgb * ${o.strength.toFixed(3)}, 1.0); }`, { blending: THREE.AdditiveBlending, transparent: true }),
            set(m, t1, t2, px, py) { m.uniforms.t1.value = t1; m.uniforms.t2.value = t2; m.uniforms.px.value.set(px, py); },
        };
    }
    function webgpuMaterials() {
        const blank = new THREE.DataTexture(new Uint8Array([0, 0, 0, 255]), 1, 1); blank.needsUpdate = true;
        EXU = Array.from({ length: EXCLUDE_MAX }, (_, i) => T.uniform(EX[i]));
        // On WebGPU the canvas copy arrives vertically flipped (measured): flip v when reading it.
        const flipUv = () => T.vec2(T.uv().x, T.uv().y.oneMinus());
        const make = (f, extra = {}) => {
            const u = { t1: T.texture(blank), t2: T.texture(blank), px: T.uniform(new THREE.Vector2()) };
            const four = (t, uv = T.uv()) => t.sample(uv.add(u.px)).rgb.add(t.sample(uv.sub(u.px)).rgb)
                .add(t.sample(uv.add(T.vec2(u.px.x, u.px.y.negate()))).rgb).add(t.sample(uv.add(T.vec2(u.px.x.negate(), u.px.y))).rgb).mul(0.25);
            const m = new o.WebGPU.MeshBasicNodeMaterial(Object.assign({ depthTest: false, depthWrite: false, toneMapped: false, fog: false }, extra));
            m.colorNode = f(u, four); m.u = u;
            m.vertexNode = T.vec4(T.positionGeometry.xy, 0, 1);
            return m;
        };
        const [t0, t1] = o.threshold, [uw0, uw1] = o.upWeights;
        return {
            threshold: make((u, four) => {
                const c = four(u.t1, flipUv()).toVar(), uv = T.uv();
                let d = T.float(1);
                for (const h of EXU) d = d.mul(T.float(1).sub(T.step(h.x, uv.x).mul(T.step(h.y, uv.y)).mul(T.step(uv.x, h.z)).mul(T.step(uv.y, h.w))));
                return c.mul(T.smoothstep(t0, t1, T.max(c.r, T.max(c.g, c.b)))).mul(d);
            }),
            down: make((u, four) => four(u.t1)),
            // On WebGPU every target->target pass flips the image vertically. The two layers being summed
            // (t1: from the smaller level, t2: this level's downsample copy) must be read with the same
            // orientation, otherwise one layer's halo ends up mirrored (measured over 16 combinations).
            up: make((u, four) => four(u.t1).mul(uw0).add(u.t2.sample(flipUv()).rgb.mul(uw1))),
            // On WebGPU a second pass onto the canvas does not preserve the previous content (it stays black),
            // so instead of additive blending the copied frame and the glow are written together, opaque.
            blit: make((u) => u.t2.sample(flipUv()).rgb.add(u.t1.sample(flipUv()).rgb.mul(o.strength))),
            set(m, t1, t2, px, py) { m.u.t1.value = t1; if (t2) m.u.t2.value = t2; m.u.px.value.set(px, py); },
        };
    }

    function pass(mat, rt) {
        quad.material = mat;
        renderer.setRenderTarget(rt);
        renderer.render(scene, cam);
    }

    return {
        /** true once the effect hit an error and switched itself off for good */
        get failed() { return failed; },
        /** Call right AFTER the scene has been drawn to the canvas. */
        render(camera) {
            if (failed) return;
            const prevTarget = renderer.getRenderTarget(), prevAutoClear = renderer.autoClear;
            // keep renderer.info (draw calls / triangles) about the scene, not about these small passes
            const info = renderer.info && renderer.info.render, c0 = info ? info.calls : 0, t0 = info ? info.triangles : 0;
            try {
                renderer.getDrawingBufferSize(size);
                const w = size.x | 0, h = size.y | 0;
                if (w < 16 || h < 16) return;
                if (w !== w0 || h !== h0) resize(w, h);
                if (!M) { M = gpu ? webgpuMaterials() : webglMaterials(); if (!gpu) M.threshold.uniforms.excl = { value: EX }; }
                // 1) canvas -> texture. The glow texture is refreshed every `updateInterval` frames (a quarter-size
                //    blurry texture: a one-frame lag is invisible). On WebGL the copy is skipped on in-between frames.
                flip = (flip + 1) % Math.max(1, o.updateInterval);
                const refresh = flip === 0 || !ready;
                if (!gpu) { if (refresh) renderer.copyFramebufferToTexture(frame); }
                else {
                    renderer._textures.updateTexture(frame, { renderTarget: null });
                    renderer.backend.copyFramebufferToTexture(frame, fakeCtx, rect.set(0, 0, w, h));
                }
                if (refresh) {
                    if (camera && o.exclude) excludeRects(camera, o.exclude() || [], EX);
                    else for (const r of EX) r.set(2, 2, 2, 2);
                    renderer.autoClear = true;   // small targets: clear + full-size quad
                    M.set(M.threshold, frame, null, 1 / w, 1 / h); pass(M.threshold, H.a);              // threshold + 1/4
                    M.set(M.down, H.a.texture, null, 1 / H.a.width, 1 / H.a.height); pass(M.down, H.b);  // 1/8
                    M.set(M.down, H.b.texture, null, 1 / H.b.width, 1 / H.b.height); pass(M.down, H.c);  // 1/16
                    M.set(M.down, H.c.texture, null, 1 / H.c.width, 1 / H.c.height); pass(M.down, H.d);  // 1/32
                    M.set(M.up, H.d.texture, H.c.texture, 1 / H.d.width, 1 / H.d.height); pass(M.up, H.c2);
                    M.set(M.up, H.c2.texture, H.b.texture, 1 / H.c2.width, 1 / H.c2.height); pass(M.up, H.b2);
                    M.set(M.up, H.b2.texture, H.a.texture, 1 / H.b2.width, 1 / H.b2.height); pass(M.up, H.a2);
                    ready = true;
                }
                // 4) add the glow onto the canvas
                renderer.autoClear = gpu;
                M.set(M.blit, H.a2.texture, gpu ? frame : null, 0, 0); pass(M.blit, null);
            } catch (e) {
                failed = true; console.warn('[cheap-bloom] disabled after error:', e);
            } finally {
                renderer.autoClear = prevAutoClear;
                renderer.setRenderTarget(prevTarget);
                if (info) { try { info.calls = c0; info.triangles = t0; } catch (_) {} }
            }
        },
        dispose() {
            if (frame) frame.dispose();
            if (H) for (const k in H) H[k].dispose();
            quad.geometry.dispose();
            if (M) for (const k in M) if (M[k] && M[k].dispose) M[k].dispose();
            failed = true;
        },
    };
}
