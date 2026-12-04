# three-perf-toolkit

[![CI](https://github.com/kadiryigit1923/three-perf-toolkit/actions/workflows/ci.yml/badge.svg)](https://github.com/kadiryigit1923/three-perf-toolkit/actions/workflows/ci.yml)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**Live demos, tests and benchmark in your browser: https://kadiryigit1923.github.io/three-perf-toolkit/**

Small, independent performance helpers for [three.js](https://threejs.org) (WebGL **and** WebGPU), extracted from
a browser-based 3D multiplayer world (~90k lines of own code) that has to run on phones. Each file is standalone:
copy one file or import only what you need. No build step, ES modules, `three` is the only peer dependency (r186+).

> **Status: 0.1, first public cut.** Pieces were extracted from a production codebase and rewritten to take
> options instead of reading that project's globals. What is verified standalone, and what is not, is listed under
> [Testing](#testing). Numbers in this README were measured in the original project and have **not** been reproduced
> in this repo yet; treat them as "where the idea came from", not as benchmarks of this package.

| Module | What it does | Backend |
|---|---|---|
| [`matrix-skip`](src/matrix-skip.js) | Skips `updateMatrixWorld` work for unchanged objects and hidden subtrees. Same result, less CPU. | both |
| [`webgl-light-chunks`](src/webgl-light-chunks.js) | `if (directLight.visible)` around point/spot light math + a Lambert-only "cheap light" path for matte materials. | WebGL |
| [`cheap-bloom`](src/cheap-bloom.js) | Post-process glow at ~3% of a full bloom chain's cost (1 canvas copy + 1 single-tap pass on the full-size frame). | both |
| [`packed-lighting`](src/packed-lighting.js) | WebGPU: point/spot/ambient lights packed into uniform arrays, so light count changes never recompile the shader. Env-map/IBL kept. | WebGPU |
| [`texture-tools`](src/texture-tools.js) | One GPU copy per URL, one texture upload per frame, off-main-thread decode, shared KTX2 loader that frees its wasm, `compileAsync` with timeout. | both |
| [`octahedral`](src/octahedral.js) | Octahedral probe lookup (GLSL + TSL) and a multiply-only Fresnel. No `atan`/`asin` per pixel. | both |
| [`backend-select`](src/backend-select.js) | Pick WebGPU vs WebGL at startup; crash/device-loss counters send a misbehaving device to WebGL for 3 days. | both |

## Quick start

```html
<script type="importmap">
{ "imports": { "three": "https://cdn.jsdelivr.net/npm/three@0.186.0/build/three.module.js",
               "three/addons/": "https://cdn.jsdelivr.net/npm/three@0.186.0/examples/jsm/" } }
</script>
<script type="module">
import * as THREE from 'three';
import { installMatrixSkip, installLightChunks, cheapLights, createCheapBloom } from './src/index.js';

installLightChunks();            // before the renderer compiles materials
installMatrixSkip();             // before the first frame
const renderer = new THREE.WebGLRenderer({ antialias: true });
const bloom = createCheapBloom(renderer);
// per frame:
renderer.render(scene, camera);
bloom.render(camera);            // right after the scene is drawn to the canvas
</script>
```

WebGPU: `createCheapBloom(renderer, { webgpu: true, TSL, WebGPU })` with `import * as TSL from 'three/tsl'` and
`import * as WebGPU from 'three/webgpu'`; `renderer.lighting = new PackedLighting({ maxPointLights: 64, maxSpotLights: 40 })`
(import it from `three-perf-toolkit/packed-lighting`, it is not re-exported from the index so WebGL users never load `three/webgpu`).

Run the demo: `python -m http.server` in this folder, then open `http://localhost:8000/examples/demo.html`
(`?bloom=0` / `?skip=0` toggle the effects).

## Module notes (read before using)

**matrix-skip** monkey-patches `Object3D.prototype.updateMatrixWorld/add/remove` and `Skeleton.prototype.init`
(`uninstall()` restores them). Hidden subtrees are skipped after one full computation; only their root keeps fresh
matrices, so code that reads `matrixWorld` of a hidden *descendant* sees a stale value until it is visible again.
Subtrees containing audio or bones are never skipped. If your code edits `object.matrix` by hand while `matrixAutoUpdate`
is true, prefer setting position/quaternion/scale instead.

**webgl-light-chunks** edits three's shader chunk *text*. Each patch verifies the text it expects and returns `false`
(no change) if it is not found, so it fails safe on other revisions. Tested on r186 only.

**cheap-bloom (WebGPU path)** copies the canvas through renderer internals (`renderer._textures`, `renderer.backend`).
Those are private APIs and may change between three releases. The WebGL path uses public API only
(`copyFramebufferToTexture`). If anything throws, the effect disables itself (`bloom.failed`) and the scene is unaffected.

**packed-lighting** is derived from three's own `DynamicLighting` addon (MIT, see `NOTICE.md`). Directional and hemisphere
lights are deliberately not packed: each array is a separate uniform buffer and WebGPU allows 12 per stage.
On three r186 the upstream `DynamicLightsNode.setupLightsNode()` replaced the base class's version without reading
`builder.context.materialLightings`, so materials lit by an environment map (or light map / AO) lost that lighting; this module
re-adds those nodes. (Found by reading the r186 and r187 sources: r187's `DynamicLightsNode` calls `super.setupLightsNode()`,
which includes them, so the issue looks fixed upstream. Not re-tested visually on r187.)

**backend-select** defaults are conservative: Chromium-only WebGPU, software adapters rejected, user preference and
`?gpu=webgl|webgpu` override all automatic rules. `androidUsesWebGL` is **off** by default; the original project turned it on
after comparing its own field data, so measure your app first.

## What came from where

Extracted from the engine of [3d.cbh.org.tr](https://3d.cbh.org.tr), a WebGL/WebGPU multiplayer 3D world that runs in the
browser on phones and desktops. Figures from the original code comments (measured there, not reproduced here):

* In one hallway scene (GTX 1660 Super, high quality) the point/spot light loop was ~80% of GPU time; `webgl-light-chunks`
  targets exactly that cost.
* Rebuilding matrices of unchanged objects was ~12% of a walking frame on a 4x-throttled CPU profile (phone simulation);
  `matrix-skip` removes that work. (A reproducible synthetic benchmark is in [Benchmarks](#benchmarks) below.)
* On phones the project compressed its baked light atlases to KTX2/UASTC (about 53 MB of GPU texture memory down to about 13 MB in total).
  `texture-tools` only provides the shared loader pool for that; the compression itself is done offline with `toktx`.

## Testing

Everything runs in a plain browser page, no build tools. Serve the folder (`python -m http.server`) and open the pages below.
The first two also run headless in CI on every push, against three r186 and r187 (`npm test`, Playwright + Chromium; see `.github/workflows/ci.yml`);
locally: `npm i --no-save playwright && npx playwright install chromium && npm test` (or `PW_CHANNEL=chrome npm test` to reuse an installed Chrome).

| Page | What it checks | Result when this was written |
|---|---|---|
| `examples/unit-tests.html` | texture cache (dedupe, failed loads not cached), ImageBitmap path, staggered GPU upload, `precompile`, octahedral GLSL vs a JS reference (500 directions, max uv error 5e-8), `backend-select` rules, light-chunk patches (idempotent, shaders compile), `cheapLights` | 13/13 pass, three r186, Chromium 156 on Windows (WebGL 2) |
| `examples/matrix-skip-test.html` | randomized equivalence: 4 seeds x 400 random operations (move, toggle visibility, re-parent, add) on a 250-node hierarchy; `matrixWorld` of every node with a fully visible ancestor chain must be identical with and without the patch | 1600 steps, 0 differences |
| `examples/demo.html` | WebGL: `cheap-bloom`, `matrix-skip`, light chunks on a real scene | renders, no console errors, both patches applied |
| `examples/demo-webgpu.html` | WebGPU: `backend-select` picks WebGPU, `PackedLighting` + `cheap-bloom` (WebGPU path); a point light is hidden and another zeroed at runtime | renders, bloom visible, no errors, `bloom.failed === false` (NVIDIA Turing) |

While writing the tests one real bug turned up and was fixed: `setBackendPreference()` ignored a custom `storagePrefix` unless
`selectBackend()` had run first. The helpers now take `{ storagePrefix }` too.

**Not verified yet (be careful, device reports welcome):**
`packed-lighting` on three r187 beyond "it renders" (r187 reworked `DynamicLightsNode`, which `packed-lighting` was adapted from;
the WebGPU demo runs on r187 with no errors and `bloom.failed === false` on an NVIDIA Turing GPU, and the WebGL tests pass, but nothing was pixel-compared),
`octTsl` (the TSL twin; only the GLSL version is tested), `createKTX2Pool` (needs a `.ktx2` file and the Basis transcoder),
`matrix-skip` with skinned meshes and positional audio (the rule is implemented and was checked in the original project, but the
randomized test uses plain groups), a pixel-level comparison of `PackedLighting` against three's default lighting, the WebGPU path of
`cheap-bloom` on non-NVIDIA GPUs and on mobile, and everything on Safari/Firefox.

## Benchmarks

`examples/bench-matrix-skip.html` (CPU only, no GPU needed) times `scene.updateMatrixWorld()` on a synthetic scene of 20,201 nodes
(1 root, 200 regions, 100 children each), with and without `installMatrixSkip()`. Run it with `BENCH=1 npm test` or open the page.
Three runs on one Windows desktop (headless Chrome 158, three r186, machine not otherwise idle, so run-to-run spread is about +/-25%):

| Scenario | three's default | with `matrix-skip` | Speed-up (3 runs) |
|---|---|---|---|
| all visible, 50 objects move per frame | 3.3 - 4.1 ms | 1.7 - 2.3 ms | 1.8x - 2.0x |
| all visible, nothing moves | 3.5 - 4.1 ms | 2.0 - 3.0 ms | 1.4x - 1.8x |
| 75% of regions hidden, 50 objects move | 3.4 - 4.2 ms | 0.20 - 0.24 ms | 17x - 19x |

Read this as "the mechanism works and by roughly how much on a synthetic scene", not as a promise for your scene: a real scene has
fewer nodes per frame to skip, or more. The numbers are CPU time of that one call only, not frame time. If you get very different
results on your hardware, please open an issue with the page's output.

## Roadmap

* GPU-enabled CI run for the WebGPU demo (CI currently covers the WebGL unit tests and the matrix-skip equivalence test only).
* Benchmarks reproducing the numbers above on public scenes.
* Per-module npm entry points and a bundled single-file build (`dist/`).

## License

MIT, see [LICENSE](LICENSE) and [NOTICE.md](NOTICE.md).
