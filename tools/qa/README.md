# QA capture analysis tooling

This directory contains the GPU capture harness (`capture.mjs`, `bench.mjs`, `shot.mjs`) and the
offline analysis layer added for reset-reuse validation and high-throughput ablation work.

## Transporter VFX QA

`aircraft-vfx-qa.mjs` checks the Transporter in Chrome/WebGPU. It verifies loading `player/flight-fx.glb`, thrust vectoring, both wakes, spray and the landing veto over Spiegelsee, touchdown bursts, repeat landings and the `window.__vr.player.vfxStats()` kill switch. Use `--orbit` for side views; both runs include portrait framing and a short performance sample.

```sh
node tools/qa/aircraft-vfx-qa.mjs --run aircraft-vfx-check
```

Use `?noaircraftvfx=1` through `--extra` for A/B attribution. The full smoothness regression remains `aircraft-bench.mjs`; run it with build logging when changing VFX materials or warmup behavior:

```sh
node tools/qa/aircraft-bench.mjs --extra "buildlog=1" --run aircraft-vfx-bench
node tools/qa/aircraft-bench.mjs --extra "buildlog=1&noaircraftvfx=1" --run aircraft-vfx-control
```

## Startup load-time measurement

`loadtime.mjs` is the objective harness for the <15 s startup target. It starts its own Vite server
on port 5197 (`VR_GATE_CACHE_MS=30000`), launches real headed Chrome, and never waits for Playwright's
late `waitUntil: "load"` promise before observing the app. Navigation returns at `commit`; the status,
ready, load-state, CDP and browser-probe measurements all run concurrently with module loading.

```sh
# Standard measurement, two page runs in one server/browser process
node tools/qa/loadtime.mjs --runs 2 --outdir "$USERPROFILE/devin-screenshots/violet-reach/loadtime"

# Fast iteration without waiting for the much later __vr.ready signal
node tools/qa/loadtime.mjs --runs 1 --no-ready --outdir /tmp/vr-loadtime

# Warm shader-cache profile: use the same directory in two independent tool processes
node tools/qa/loadtime.mjs --runs 1 --userdir /tmp/vr-chrome-load-profile --outdir /tmp/vr-loadtime

# Measure against an already running warm Vite server on the selected port
node tools/qa/loadtime.mjs --reuse-server --port 5197
```

Useful options: `--query "quality=high"` passes app parameters, `--timeout <s>` controls milestone
timeouts, `--profile cpu.json` writes an optional Chrome CPU sampling profile (it can distort timings),
`--dump wgsl` writes shader text, `--no-critical-path` skips the post-run transformed-module fetch, and
`--server-timeout <s>` controls Vite/world-gate startup. Relative `--profile`/`--dump` paths are placed
inside `--outdir`; use `{run}` in multi-run artifact names when desired.

The harness writes `loadtime-<timestamp>-<pid>.json` plus `latest.json` in `--outdir`
(schema `violet-reach.loadtime/v1`). If `--outdir` is omitted the default is
`%USERPROFILE%\devin-screenshots\violet-reach\loadtime`. The JSON is the canonical result; console
output is only a summary.

### Timing semantics in `violet-reach.loadtime/v1`

The most important fields are deliberately separate rather than one ambiguous “visible” number:

- `server.startupMs` — Vite child-process spawn until the real `/slice.json` world-gate path answers.
- `browser.launchMs` — Chrome launch cost. It is reported separately because server-start totals include it.
- `run.wallMs.statusHidden` — external wall clock from immediately before `page.goto` to the synchronous
  `status.hidden = true` property setter. The init probe hooks the reflected browser accessor, so this is
  not delayed by a blocked first render task.
- `run.wallMs.statusHiddenObserved` — when the MutationObserver is actually delivered. A large delta to
  `statusHidden` means the first render/frame task blocked the main thread after the overlay was hidden.
- `run.wallMs.statusHiddenNextFrame` — first later animation frame that can observe the hidden status;
  use this as the conservative “pixels may actually be visible” proxy.
- `run.wallMs.ready` — external wall clock until the probe first observes `__vr.ready === true` (rAF-based, therefore frame granular rather than setter exact).
- `run.wallMs.serverStartTo*` — the same milestones from Vite-server spawn, including server, gate,
  browser-launch and page time. Use the component fields before comparing these totals.
- `run.internalLoad.visibleTotalMs` — unmodified runtime value from `__vr.stats().load.visibleTotal`,
  relative to the start of `src/main.ts` evaluation. It excludes HTML, Vite module loading, browser and server.
- `run.pageMs.inferredMainModuleStart` — `statusHidden(page time) - visibleTotal`. Together with
  `run.decomposition` it checks the clock identity
  `external statusHidden ≈ navigation offset + pre-main-module time + visibleTotal`.
- `run.vite.criticalPath` — slowest static dependency branch of the transformed Vite module graph,
  reconstructed after the measured run from the same dev server plus ResourceTiming. It is a module/network
  critical path, not a JavaScript execution profile.
- `run.resources` — count/bytes/end-time summaries by class (`vite-module`, `world-data`, `terrain-tile`,
  `asset-glb`, `texture`, …), plus slowest/latest resources and `criticalPaths`: greedy temporal resource
  chains to status-hidden, next-frame and ready. Those chains expose serial waterfalls but only prove
  temporal precedence, not causal dependency.
- `run.mainThread` — PerformanceObserver long tasks clipped exactly to milestone intervals, plus CDP
  `TaskDuration`/`ScriptDuration` deltas. `waitingOrNonMainThreadMs` is wall time minus CDP task time and
  therefore contains network/GPU/IPC/browser work and short tasks; it is not proof of idle time.
  CDP samples cannot be boundary-exact while the renderer main thread is inside one blocked frame.

Cold/warm comparisons must state their cache mode. A fresh non-persistent browser measures browser-warm
Vite but cold Chrome GPU shader cache; `--userdir` preserves the Chrome shader cache only across separate
tool processes. `--reuse-server` removes server startup and Vite warm-up from the experiment but then
`serverStartTo*` is intentionally null.

## Fresh-vs-reuse validation

Run both capture modes serially and compare every selected bookmark exactly:

```sh
node tools/qa/validate-reuse.mjs --run reusecheck --only G1,G4,G5,F2 --quality high
```

The command first runs `capture.mjs --no-reuse`, waits for it to exit, then runs
`capture.mjs --reuse`.  It never overlaps the two GPU capture processes.  Output is written to
`%USERPROFILE%\devin-screenshots\violet-reach\reusecheck\` (using the actual run name):

- `validation.json` — complete machine-readable verdict (`violet-reach.capture-comparison/v1`)
- `validation.md` — review report with tables and links
- `pixel/<id>_heatmap.png` — per-pixel delta heatmap
- `pixel/<id>_sheet.jpg` — full fresh/reuse/heatmap plus zoomed bounding-box panels
- `pixel/overview.jpg` — contact sheet for fast triage
- `fresh.capture.log`, `reuse.capture.log` — complete child capture logs
- sibling directories `reusecheck-fresh/` and `reusecheck-reuse/` — the underlying captures

The default pixel acceptance is strict: zero pixels with any channel difference and maximum raw
channel delta zero.  If a controlled experiment needs a tolerance, make it explicit:

```sh
node tools/qa/validate-reuse.mjs --run reusecheck-tolerant \
  --pixel-threshold 2 --max-diff-pixels 20 --max-channel-delta 4
```

`--pixel-threshold` affects the counted pixel set (`delta > threshold`).  If `--max-channel-delta`
is omitted it defaults to the same value as `--pixel-threshold`.

Existing captures can be analysed offline without opening Chrome:

```sh
node tools/qa/validate-reuse.mjs --run reuse-report \
  --fresh-run old-fresh --reuse-run old-reuse
```

The validator fails on missing images, query-key mismatch, missing expected content/signatures,
terrain/readiness problems, camera mismatch, renderer content-count mismatch and pixel differences
outside the configured tolerance.  Texture residency and cumulative work counters are warnings, not
proof of different final content.  Byte-identical screenshots or repeated nonzero content signatures
across distinct bookmarks are reported as suspicious-probe warnings.  `--strict-warnings` turns those
warnings into exit status 4.

## Serial ablation matrix

Create a JSON spec (see `ablation.example.json`):

```json
{
  "quality": "high",
  "baseExtra": "qaPlacement=tree_ancient_a,240,1520,0,1&qaPlacement=fern_lush_a,242,1522,0.3,0.8",
  "variants": [
    { "id": "baseline" },
    { "id": "no-reflection", "set": { "noreflection": "1" } },
    { "id": "extra-tree", "add": { "qaPlacement": "tree_ancient_a,244,1524,0.2,1" } }
  ]
}
```

Patch order is `extra` → `remove` → `set` → `add`; `null` in `set` removes a key.  `add` is accepted
only for repeatable keys.  Repeated keys are preserved, but only keys that the runtime actually reads
with `getAll()` are repeatable (currently `qaPlacement`; specs may extend this with `repeatableKeys`).
Harness-owned keys such as `cam`,
`freeze`, `quality`, `fov` and `webgl` are rejected inside extras because `capture.mjs` would
override them.  `quality`, `tonemapping`, `exposure` and `webgl` can instead be explicit spec or
variant fields.

Run all variants serially:

```sh
node tools/qa/ablation.mjs --spec tools/qa/ablation.example.json --run reflection-matrix --only G1,G5,F2
```

Each variant is a separate complete `capture.mjs` run.  The runner awaits each child before starting
the next one, so GPU captures are serial by construction.  It validates that the actual bookmark
URLs have the planned canonical non-pose query key, including repeated `qaPlacement` order.

Outputs in the matrix run directory:

- `ablation.json` — machine-readable matrix (`violet-reach.ablation-matrix/v1`)
- `ablation.md` — variant/bookmark effect matrix
- `ablation-plan.json` — canonical effective query plan
- `<variant>.capture.log` — one complete serial capture log per variant
- `pixel/<variant>/overview.jpg` and per-bookmark diff sheets/heatmaps, all relative to baseline

Pixel differences in an ablation are measurements, not failures.  Failures are invalid/incomplete
captures, missing content, broken query wiring, camera drift or missing images.  A zero-diff row
means no effect was measured at the selected bookmarks, not that the ablation is globally a no-op.

Useful non-GPU modes:

```sh
# Validate and inspect the effective serial plan without opening Chrome
node tools/qa/ablation.mjs --spec tools/qa/ablation.example.json --run matrix-plan --dry-run

# Rebuild reports from already captured <run>-<variant> directories without opening Chrome
node tools/qa/ablation.mjs --spec matrix.json --run existing-matrix --analyze-only
```

## Offline image utilities

`imageqa.py` is reusable independently of the capture harness and never resizes inputs for diffing:

```sh
python tools/qa/imageqa.py diff --a fresh.png --b reuse.png \
  --heatmap heat.png --sheet sheet.jpg --json diff.json
python tools/qa/imageqa.py crop --input shot.png --output crop.png --box 400,200,512,288
python tools/qa/imageqa.py sheet --output overview.jpg --columns 3 image1.png image2.png
python tools/qa/imageqa.py batch jobs.json
```

Diff JSON includes exact different-pixel count/share, maximum/mean/RMS channel delta, thresholded
bounding box and per-channel statistics.  Size mismatches are reported as incomparable instead of
being silently resampled.

Synthetic tests (no Chrome, no GPU capture):

```sh
python tools/qa/test_imageqa.py
cd web/explore && node --test test/qa.test.ts
```
