# Violet Reach agent notes

## Verification

- Explorer tests: `cd web/explore && node --test test/*.test.ts`
- TypeScript/build: `cd web/explore && npm run build`
- Asset gate: `python tools/vr.py check`
- World checks: `python tools/world/test_world.py` and relevant `tools/world/test_*.py`

## 3D asset sourcing

- Trellis-first: before any new Meshy generation, check `docs/grafik/TRELLIS.md` and the external library `C:\Users\Mark Waldeis\Desktop\Violet Reach Trellis\`.
- Trellis GLBs are raw inputs only: convert with `gltf-transform ktxdecompress` + `dequantize` before Blender import, then normalize, deduplicate materials/textures, rebudget LODs, review, export, and performance-test.
- Do not spend Meshy credits on variants already covered by Trellis (rocks, ruins, trunks/logs/snags, crystals, floating rocks, skyship parts); Meshy is only for documented gaps or failed Trellis candidates.

## Generative media

- Always use Grok for image generation when images are needed for this project.
- Use Grok for video generation when videos are needed or useful for this project.
- Prefer Grok whenever it meaningfully helps with visual asset ideation or generation; do not fall back to placeholder or purely procedural substitutes when Grok can produce the needed image/video/reference.

## QA captures

- Captures belong in `C:\Users\Mark Waldeis\devin-screenshots\violet-reach\`.
- Use `node tools/qa/capture.mjs` / `tools/qa/shot.mjs` on port `5198`; valid performance/visual captures require real Chrome, WebGPU and the AMD adapter.
- Do not manually start a reusable Vite QA server unless `VR_GATE_CACHE_MS` is set (normally `30000`). The world-content middleware otherwise runs the synchronous asset gate for every terrain/asset request, making captures appear hung. Prefer letting `capture.mjs` start its own correctly configured server.
- Do not run production builds or edit source files while captures are active; Vite watcher/HMR noise invalidates or destabilises runs.
