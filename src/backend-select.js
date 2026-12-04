// backend-select.js — choose WebGPU or WebGL at startup, and fall back safely when a device misbehaves.
//
// WebGPU drivers are still young: on some devices startup crashes or the device gets lost. This module
//   * counts "startup attempted but never finished" and "device lost" events in localStorage;
//   * after 2 consecutive problems, that device uses WebGL for 3 days (then WebGPU is tried again: the browser may have updated);
//   * lets the user force a backend (stored preference or ?gpu=webgl / ?gpu=webgpu), which skips every automatic rule;
//   * by default only trusts Chromium's WebGPU (Dawn): Safari/Firefox expose navigator.gpu too, but "does not crash
//     but renders wrong" never trips the crash counters, so they stay on WebGL 2 unless forced;
//   * rejects software (fallback) adapters, which are much slower than WebGL's hardware path.
//
// Usage:
//   import { selectBackend, markStartupFinished, markDeviceLost, setBackendPreference } from './backend-select.js';
//   const choice = await selectBackend();           // { backend: 'webgpu' | 'webgl', reason, adapter }
//   const renderer = choice.backend === 'webgpu' ? new WebGPURenderer() : new THREE.WebGLRenderer();
//   // ...once the first real frame has been drawn:
//   markStartupFinished();
//   // ...from renderer.backend.device.lost.then(markDeviceLost) (or your own device-lost hook)
const DEFAULTS = {
    storagePrefix: 'three-perf-toolkit',
    queryParam: 'gpu',
    counterLifetimeMs: 3 * 24 * 3600 * 1000,
    maxProblems: 2,
    adapterTimeoutMs: 2500,
    chromiumOnly: true,
    /** Phones: field data from one project showed WebGL smoother in 10 of 13 same-device comparisons.
     *  Default false: measure your own app before turning this on. */
    androidUsesWebGL: false,
    /** Android devices with <4 GB RAM or old Adreno/PowerVR/Mali GPUs use WebGL (only when androidUsesWebGL is false). */
    legacyAndroidFilter: true,
};

const read = (k) => { try { return localStorage.getItem(k); } catch (_) { return null; } };
const write = (k, v) => { try { if (v === null) localStorage.removeItem(k); else localStorage.setItem(k, v); } catch (_) {} };
function counter(key, lifetime) {
    try { const o = JSON.parse(read(key) || 'null'); if (o && typeof o.n === 'number' && Date.now() - o.t < lifetime) return o; } catch (_) {}
    return { n: 0, t: 0 };
}
const bump = (key, lifetime) => write(key, JSON.stringify({ n: counter(key, lifetime).n + 1, t: Date.now() }));
const withTimeout = (p, ms) => { let z; return Promise.race([p, new Promise((r) => { z = setTimeout(() => r(null), ms); })]).finally(() => clearTimeout(z)); };

let cfg = { ...DEFAULTS };
// The storage prefix is the one given to the last selectBackend() call, unless the helper receives its own { storagePrefix }.
const keys = (o) => { const p = (o && o.storagePrefix) || cfg.storagePrefix; return { pref: p + '.backend', tries: p + '.webgpuTries', lost: p + '.webgpuLost' }; };

export function getBackendPreference(o) { return read(keys(o).pref) || 'auto'; }
/** 'webgpu' | 'webgl' | anything else = auto. A manual choice also clears the failure counters (a retry should not be blocked by history). */
export function setBackendPreference(p, o) {
    const k = keys(o);
    write(k.pref, p === 'webgpu' || p === 'webgl' ? p : null);
    write(k.tries, null); write(k.lost, null);
}
/** Call once the first real frame was drawn: the startup attempt is complete. */
export function markStartupFinished(o) { write(keys(o).tries, null); }
/** Call when the GPU device is lost. */
export function markDeviceLost(o) { bump(keys(o).lost, cfg.counterLifetimeMs); }

export async function selectBackend(options = {}) {
    cfg = { ...DEFAULTS, ...options };
    const k = keys();
    const result = (backend, reason, adapter = null) => ({ backend, reason, adapter, preference: pref });
    let q = null; try { q = new URLSearchParams(location.search).get(cfg.queryParam); } catch (_) {}
    const pref = (q === 'webgl' || q === 'webgpu') ? q : getBackendPreference(cfg);
    if (pref === 'webgl') return result('webgl', 'forced-webgl');
    if (!navigator.gpu) return result('webgl', 'no-webgpu');

    const ua = navigator.userAgent, uad = navigator.userAgentData;
    const android = /android/i.test(ua) || (uad && uad.platform === 'Android');   // "desktop site" mode strips Android from the UA
    if (pref !== 'webgpu') {
        if (cfg.chromiumOnly && !(uad && uad.brands && uad.brands.some((m) => /Chromium/i.test(m.brand)))) return result('webgl', 'webgpu-not-validated');
        if (android && cfg.androidUsesWebGL) return result('webgl', 'android-webgl');
        if (counter(k.tries, cfg.counterLifetimeMs).n >= cfg.maxProblems) return result('webgl', 'previous-startup-incomplete');
        if (counter(k.lost, cfg.counterLifetimeMs).n >= cfg.maxProblems) return result('webgl', 'device-lost');
    }
    let adapter = null;
    try { adapter = await withTimeout(navigator.gpu.requestAdapter({ powerPreference: 'high-performance' }), cfg.adapterTimeoutMs); } catch (_) {}
    if (!adapter) return result('webgl', 'no-adapter');
    const info = adapter.info || {};
    const adapterInfo = { vendor: info.vendor || '', architecture: info.architecture || '', device: info.device || '', description: info.description || '' };
    if (info.isFallbackAdapter === true || adapter.isFallbackAdapter === true) return result('webgl', 'software-adapter', adapterInfo);
    if (pref !== 'webgpu' && android && cfg.legacyAndroidFilter) {
        if (typeof navigator.deviceMemory === 'number' && navigator.deviceMemory < 4) return result('webgl', 'android-low-ram', adapterInfo);
        const text = Object.values(adapterInfo).join(' ');
        if (/adreno[ -]?[2-6]xx|\badreno\s*\(tm\)\s*[2-6]\d\d\b/i.test(text)) return result('webgl', 'old-adreno', adapterInfo);
        if (/powervr|rogue|imagination/i.test(text)) return result('webgl', 'powervr', adapterInfo);
        if (/bifrost|midgard|mali[- ]?t\d|mali[- ]?g(31|51|52|57|68|71|72|76)\b/i.test(text)) return result('webgl', 'old-mali', adapterInfo);
    }
    // A startup is "in progress" from here until markStartupFinished(): if the page dies in between, the next visit counts it.
    if (pref !== 'webgpu') bump(k.tries, cfg.counterLifetimeMs);
    return result('webgpu', pref === 'webgpu' ? 'forced-webgpu' : 'auto', adapterInfo);
}
