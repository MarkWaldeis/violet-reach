# Violet Reach agent notes

## Verification

- Explorer tests: `cd web/explore && node --test test/*.test.ts`
- TypeScript/build: `cd web/explore && npm run build`
- Asset gate: `python tools/vr.py check`
- World checks: `python tools/world/test_world.py` and relevant `tools/world/test_*.py`
- Aircraft smoothness: `node tools/qa/aircraft-bench.mjs` (target Ø ≥ 59.5, 1%-low ≥ 55, max < 34 ms; run twice, single-run noise is real). `--extra "buildlog=1"` lists node/pipeline builds during flight (must be 0); `--profile` / `--heap all` / `--trace` for attribution.

## Generative media

- Always use Grok for image generation when images are needed for this project.
- Use Grok for video generation when videos are needed or useful for this project.
- Prefer Grok whenever it meaningfully helps with visual asset ideation or generation; do not fall back to placeholder or purely procedural substitutes when Grok can produce the needed image/video/reference.

## QA captures

- Captures belong in `C:\Users\Mark Waldeis\devin-screenshots\violet-reach\`.
- Use `node tools/qa/capture.mjs` / `tools/qa/shot.mjs` on port `5198`; valid performance/visual captures require real Chrome, WebGPU and the AMD adapter.
- Do not manually start a reusable Vite QA server unless `VR_GATE_CACHE_MS` is set (normally `30000`). The world-content middleware otherwise runs the synchronous asset gate for every terrain/asset request, making captures appear hung. Prefer letting `capture.mjs` start its own correctly configured server.
- Do not run production builds or edit source files while captures are active; Vite watcher/HMR noise invalidates or destabilises runs.
- Let sub-agents edit in a separate git worktree (`C:\Users\Mark Waldeis\vr-team\<name>`, node_modules junctioned) while benches run from the main repo.
- 1001 ms frames = Chrome throttled the QA window (occlusion/minimised), not the game; `tools/qa/lib.mjs` disables native occlusion tracking.
