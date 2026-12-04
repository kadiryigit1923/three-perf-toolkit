// texture-tools.js — small helpers that keep texture loading and shader compilation from hitching the frame.
//
//  1) createTextureCache()     one GPU copy per URL: concurrent requests share the same promise.
//  2) uploadOneTexturePerFrame()   three uploads a texture to the GPU on the first frame it is DRAWN; a big atlas plus mipmaps
//                               uploaded in the same frame freezes the game for a moment. This uploads them one per frame
//                               before the object enters the scene (renderer.initTexture; both WebGL and WebGPU have it).
//  3) loadBitmapTexture()      decodes with fetch + createImageBitmap (off the main thread in Blink/Gecko) so a 2048^2 WebP
//                               does not cost 15-30 ms of main-thread decode on the upload frame. Falls back to the normal path.
//  4) createKTX2Pool()         one shared KTX2Loader (workers + wasm) for many textures, disposed automatically a few
//                               seconds after the last request finishes, so the wasm memory is given back.
//  5) precompile()             renderer.compileAsync with a timeout, so a missing/stalled compile never blocks loading.
import * as THREE from 'three';

// ── 1) one copy per URL ──────────────────────────────────────────────────────
export function createTextureCache(loader = new THREE.TextureLoader()) {
    const cache = new Map();   // url -> Promise<Texture>
    return {
        /** settings are applied by the FIRST caller of a url (later callers get the same texture). */
        get(url, settings) {
            let p = cache.get(url);
            if (!p) {
                p = new Promise((resolve, reject) => {
                    loader.load(url, (t) => { Object.assign(t, settings); t.needsUpdate = true; resolve(t); },
                        undefined, (e) => { cache.delete(url); reject(new Error('texture failed: ' + url + ' ' + (e && e.message || ''))); });
                });
                cache.set(url, p);
            }
            return p;
        },
        clear() { cache.clear(); },
    };
}

// ── 2) one upload per frame ──────────────────────────────────────────────────
const nextFrame = () => new Promise((r) => {
    let done = false; const fin = () => { if (!done) { done = true; r(); } };
    requestAnimationFrame(fin); setTimeout(fin, 120);   // rAF stops in hidden tabs: time out
});
const uploaded = new WeakSet();
export async function uploadOneTexturePerFrame(renderer, textures) {
    if (!renderer || typeof renderer.initTexture !== 'function') return;
    for (const t of textures) {
        if (!t || !t.isTexture || uploaded.has(t)) continue;
        uploaded.add(t);
        await nextFrame();
        try { renderer.initTexture(t); } catch (e) { console.warn('[texture-tools] upload', e); return; }
    }
}

// ── 3) decode off the main thread ────────────────────────────────────────────
/** `settings` must not contain flipY (ignored for ImageBitmap; the texture is created with flipY=false). */
export async function loadBitmapTexture(url, settings, fallback = createTextureCache()) {
    if (typeof createImageBitmap !== 'function') return fallback.get(url, settings);
    try {
        const r = await fetch(url, { credentials: 'same-origin' });
        if (!r.ok) throw new Error('HTTP ' + r.status);
        const bmp = await createImageBitmap(await r.blob(), { premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
        const t = new THREE.Texture(bmp);
        Object.assign(t, settings);
        t.flipY = false; t.needsUpdate = true;
        return t;
    } catch (e) {
        console.warn('[texture-tools] bitmap path failed, using the normal loader:', url, e && e.message || e);
        return fallback.get(url, settings);
    }
}

// ── 4) shared KTX2 loader ────────────────────────────────────────────────────
/**
 * const ktx = createKTX2Pool({ renderer, transcoderPath: 'libs/basis/', KTX2Loader });
 * const tex = await ktx.load('atlas.ktx2');
 * `KTX2Loader` comes from 'three/addons/loaders/KTX2Loader.js' (passed in so this file stays bundler-agnostic).
 * Every error rejects: catch it and fall back to a WebP/PNG.
 */
export function createKTX2Pool({ renderer, transcoderPath, KTX2Loader, workerLimit = 1, idleMs = 15000 }) {
    let loaderPromise = null, pending = 0, releaseTimer = 0;
    // The promise is cached (not the instance) so concurrent callers share one loader.
    const getLoader = () => {
        if (!loaderPromise) loaderPromise = Promise.resolve().then(() => {
            const l = new KTX2Loader();
            l.setTranscoderPath(transcoderPath);
            l.setWorkerLimit(workerLimit);   // every worker opens its own wasm heap: keep it at 1 on phones
            l.detectSupport(renderer);
            // Start fetching the transcoder (basis_transcoder.js + .wasm) now instead of at the first parse.
            try { const s = l.init(); if (s && s.catch) s.catch(() => {}); } catch (_) {}
            return l;
        });
        return loaderPromise;
    };
    const done = () => {
        if (--pending <= 0) releaseTimer = setTimeout(() => {
            if (pending <= 0 && loaderPromise) { const p = loaderPromise; loaderPromise = null; p.then((l) => l.dispose()).catch(() => {}); }
        }, idleMs);
    };
    return {
        load(url) {
            pending++; clearTimeout(releaseTimer);
            const p = getLoader().then((l) => l.loadAsync(url));
            p.then(done, done);
            return p;
        },
    };
}

// ── 5) precompile with a timeout ─────────────────────────────────────────────
export async function precompile(renderer, object, camera, scene, timeoutMs = 4000) {
    if (!renderer || typeof renderer.compileAsync !== 'function' || !object) return;
    try {
        const p = renderer.compileAsync(object, camera, scene);
        if (p && p.then) await Promise.race([p.catch(() => {}), new Promise((r) => setTimeout(r, timeoutMs))]);
    } catch (e) { /* the shader will compile on first draw instead */ }
}
