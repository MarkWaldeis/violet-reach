# QA capture analysis tooling

This directory contains the GPU capture harness (`capture.mjs`, `bench.mjs`, `shot.mjs`) and the
offline analysis layer added for reset-reuse validation and high-throughput ablation work.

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
