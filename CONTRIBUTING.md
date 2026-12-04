# Contributing

Small, focused PRs are welcome. The most useful contributions right now:

1. **Device reports.** Open an issue with the "Device report" template: browser + version, OS, GPU, which example page you ran and what you saw.
   Mobile GPUs (Mali, Adreno, Apple) and Safari/Firefox are the biggest gaps.
2. **Reproducible benchmarks** for any module, on a public scene.
3. **Other three.js revisions.** `webgl-light-chunks` and the WebGPU parts of `cheap-bloom` depend on three internals; a note or a fix for r187+ is valuable.

Rules of thumb: no build step, no dependencies other than the `three` peer dependency, one module per file, every behavior change needs a case in
`examples/unit-tests.html` (or the matrix-skip test). Run `npm run check` before opening a PR.
