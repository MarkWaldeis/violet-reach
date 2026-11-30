// Serial ablation-matrix runner for controlled QA query overrides.
//
//   node tools/qa/ablation.mjs --spec tools/qa/ablation.example.json --run my-matrix [--only G1,G5] [--dry-run]
//
// Each variant is one complete capture.mjs run.  Variant processes are awaited one at a time —
// never overlapped — because concurrent GPU captures are not valid measurements.  After the
// captures, every variant is compared against the baseline per bookmark with the offline imageqa
// pixel differ and stable content-stat comparison.  Outputs: ablation.json, ablation.md,
// ablation-plan.json, per-variant logs and pixel/<variant>/ contact/diff artifacts.
//
// Spec format (JSON):
//   {
//     "quality": "high",                     // optional default; variant may override quality,
//     "baseExtra": "reflscatter=1",           // optional query string/object; repeated qaPlacement survives
//     "repeatableKeys": ["qaPlacement"],      // optional additions for future getAll keys
//     "variants": [
//       {"id": "baseline"},
//       {"id": "no-reflection", "set": {"noreflection": "1"}},
//       {"id": "probe", "add": {"qaPlacement": "tree_a,500,1500,0,1"}}
//     ]
//   }
// Patch order is extra -> remove -> set -> add.  Null in set removes a key.  Harness-owned keys
// (cam/hud/freeze/agl/fov/quality/tonemapping/exposure/webgl) are rejected in extras rather than
// silently ignored; quality/tonemapping/exposure/webgl have explicit spec/variant fields.
// Exit codes: 0 ok/warnings, 1 tooling error, 2 usage error, 4 invalid/incomplete matrix
// (or warnings with --strict-warnings).
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { REPO, SHOTS, canonicalQueryKey, parseArgs, runDir, timestamp } from "./lib.mjs";
import { captureArgvForVariant, planAblation } from "./ablation-plan.mjs";
import { runNodeCommand } from "./child-process.mjs";
import {
  bookmarkUnion, captureImagePath, compareCaptureStats, detectRunAnomalies, diffImagePairs,
  entriesById, escapeMarkdown, formatBBox, inspectCaptureImages, portableRelative, queryObjectFromURL, readCaptureIndex,
} from "./capture-analysis.mjs";

const args = parseArgs(process.argv.slice(2), {
  spec: "value", run: "value", only: "value", timeout: "value", fresh: "flag", "dry-run": "flag", "analyze-only": "flag",
  "pixel-threshold": "value", "heatmap-scale": "value", "strict-warnings": "flag",
});
if (!args.spec) {
  console.error("--spec <datei.json> wird benötigt");
  process.exit(2);
}
const timeoutSeconds = Number(args.timeout ?? 180);
const pixelThreshold = Number(args["pixel-threshold"] ?? 0);
const heatmapScale = Number(args["heatmap-scale"] ?? 64);
if (!Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0 || !Number.isInteger(pixelThreshold) || pixelThreshold < 0 || !Number.isFinite(heatmapScale) || heatmapScale <= 0) {
  console.error("--timeout muss positiv sein, --pixel-threshold eine nichtnegative ganze Zahl und --heatmap-scale positiv");
  process.exit(2);
}

let spec;
let plan;
try {
  spec = JSON.parse(readFileSync(args.spec, "utf8"));
  plan = planAblation(spec);
} catch (error) {
  console.error(`Ablationsspec ungültig: ${error.message ?? error}`);
  process.exit(2);
}

const run = args.run ?? `ablation-${timestamp()}`;
const outDir = runDir(run);
writeFileSync(join(outDir, "ablation-plan.json"), JSON.stringify({ ...plan, run, only: args.only ?? null, timeoutSeconds, fresh: !!args.fresh }, null, 2) + "\n");
if (args["dry-run"]) {
  console.log(`Dry-run: ${plan.variants.length} Varianten, seriell geplant. Plan: ${join(outDir, "ablation-plan.json")}`);
  for (const variant of plan.variants) {
    console.log(`${variant.id}: ${variant.extraString || "<no extra overrides>"} · quality=${variant.quality} · key=${variant.canonicalKey}`);
  }
  process.exit(0);
}

function uniqueAnomalies(items) {
  const seen = new Map();
  for (const item of items) {
    const key = item.bookmark
      ? `${item.severity}|${item.code}|${item.variant ?? ""}|${item.bookmark}`
      : `${item.severity}|${item.code}|${item.variant ?? ""}|${item.message}`;
    if (!seen.has(key)) seen.set(key, item);
  }
  return [...seen.values()];
}

function getPath(object, path) {
  let current = object;
  for (const part of path.split(".")) {
    if (current === null || current === undefined) return undefined;
    current = current[part];
  }
  return current;
}

function numberEffect(baseStats, variantStats, path) {
  const baseline = getPath(baseStats ?? {}, path);
  const variant = getPath(variantStats ?? {}, path);
  const numeric = typeof baseline === "number" && typeof variant === "number";
  return {
    baseline: baseline ?? null,
    variant: variant ?? null,
    delta: numeric ? variant - baseline : null,
    deltaPct: numeric && baseline !== 0 ? (variant - baseline) / baseline : null,
    match: baseline === variant,
  };
}

function stripPixel(pixel, prefix, baseDir, targetDir, baseEntry, targetEntry) {
  if (!pixel) return null;
  const { a: _a, b: _b, artifactFiles: _artifactFiles, ...rest } = pixel;
  const artifacts = {};
  for (const [kind, path] of Object.entries(pixel.artifacts ?? {})) artifacts[kind] = `${prefix}/${path}`;
  return {
    ...rest,
    artifacts,
    images: {
      baseline: baseEntry?.image ? `${portableRelative(outDir, baseDir)}/${baseEntry.image}` : null,
      variant: targetEntry?.image ? `${portableRelative(outDir, targetDir)}/${targetEntry.image}` : null,
    },
  };
}

function pixelEffect(pixel) {
  if (!pixel || !pixel.comparable) return "incomparable";
  if (pixel.exactEqual) return "identical";
  if (pixel.equalAtThreshold) return "subthreshold";
  return "changed";
}

function actualAblationKey(url) {
  const query = queryObjectFromURL(url);
  for (const key of ["cam", "hud", "freeze", "agl", "fov"]) delete query[key];
  return canonicalQueryKey(query);
}

function renderMarkdown(report) {
  const lines = [];
  lines.push(`# Ablation matrix \`${report.run}\``);
  lines.push("");
  lines.push(`**Result:** **${report.summary.result.toUpperCase()}** · ${report.summary.errors} errors · ${report.summary.warnings} warnings`);
  lines.push(`Created: ${report.created} · baseline: \`${report.baselineId}\` · serial capture execution: **${report.serialExecution ? "yes" : "not run (analyze-only)"}**`);
  lines.push("");
  lines.push("## Variants");
  lines.push("");
  lines.push("| variant | exit | valid | bookmarks | time | query/render key |");
  lines.push("|---|---:|---|---:|---:|---|");
  for (const variant of report.variants) {
    lines.push(`| ${escapeMarkdown(variant.id)} | ${variant.capture?.exitCode ?? "—"} | ${variant.valid ?? "unknown"} | ${variant.bookmarks ?? 0} | ${variant.capture?.seconds ? `${variant.capture.seconds.toFixed(1)} s` : "—"} | \`${escapeMarkdown(variant.canonicalKey)}\` |`);
  }
  lines.push("");
  lines.push("## Effective overrides");
  lines.push("");
  for (const variant of report.variants) {
    lines.push(`- \`${variant.id}\`: \`${escapeMarkdown(variant.extraString || "<no extra overrides>")}\` · quality \`${variant.quality}\`${variant.tonemapping ? ` · tonemapping \`${escapeMarkdown(variant.tonemapping)}\`` : ""}${variant.exposure ? ` · exposure \`${escapeMarkdown(variant.exposure)}\`` : ""}${variant.webgl ? " · WebGL2" : ""}`);
  }
  lines.push("");
  lines.push("## Per-bookmark effects relative to baseline");
  lines.push("");
  lines.push("Zero-diff rows mean no measured effect at these bookmarks; they are not proof that the knob is globally ineffective. `subthreshold` means all raw deltas are at/below the chosen counting threshold.");
  lines.push("");
  lines.push("| variant | bookmark | effect | different pixels | max channel d | bbox | triangles Δ | draw calls Δ | signatures | sheet |");
  lines.push("|---|---|---|---:|---:|---|---:|---:|---|---|");
  const signed = (value) => value === null || value === undefined ? "—" : value > 0 ? `+${value}` : String(value);
  for (const row of report.matrix) {
    const pixel = row.pixel;
    const diff = pixel?.comparable ? `${pixel.differentPixels}/${pixel.pixels}` : "n/a";
    const max = pixel?.comparable ? pixel.maxChannelDelta : "n/a";
    const bbox = pixel?.comparable ? formatBBox(pixel.bbox) : "—";
    const tri = row.stats ? signed(row.stats.renderer.triangles.delta) : "—";
    const draws = row.stats ? signed(row.stats.renderer.drawCalls.delta) : "—";
    const sig = row.stats ? `assets ${row.stats.signatures.assets.match ? "same" : "DIFF"} · farveg ${row.stats.signatures.farveg.match ? "same" : "DIFF"}` : "n/a";
    const sheet = pixel?.artifacts?.sheet ? `[sheet](${pixel.artifacts.sheet})` : "—";
    lines.push(`| ${row.variant} | ${row.bookmark} | ${row.effect} | ${diff} | ${max} | ${bbox} | ${tri} | ${draws} | ${sig} | ${sheet} |`);
  }
  lines.push("");
  lines.push("## Pixel artifact overviews");
  lines.push("");
  for (const variant of report.variants) if (variant.artifacts?.overview) lines.push(`- [${variant.id} overview](${variant.artifacts.overview})`);
  lines.push("");
  lines.push("## Anomalies");
  lines.push("");
  const anomalies = report.anomalies.all;
  if (!anomalies.length) lines.push("No anomalies detected.");
  else {
    lines.push("| severity | variant | bookmark | code | message |");
    lines.push("|---|---|---|---|---|");
    for (const item of anomalies) lines.push(`| ${item.severity} | ${item.variant ?? "matrix"} | ${item.bookmark ?? "—"} | ${escapeMarkdown(item.code)} | ${escapeMarkdown(item.message)} |`);
  }
  lines.push("");
  lines.push("## Interpretation");
  lines.push("");
  lines.push("- Pixel deltas are measurements of the ablation effect, not failures. Missing files, invalid backends, broken query wiring, camera mismatch and missing content are failures.");
  lines.push("- Nonzero asset/farveg signature differences are expected for effective content/visibility knobs; equality rows help identify no-op ablations.");
  lines.push("- Texture bytes and allocation counters are diagnostic warnings because reuse may retain pooled resources without changing final pixels.");
  lines.push("- Every capture command is present in `<variant>.capture.log`; machine-readable details are in [ablation.json](ablation.json).");
  return `${lines.join("\n")}\n`;
}

const report = {
  schema: "violet-reach.ablation-matrix/v1",
  kind: "serial-ablation-matrix",
  run,
  created: new Date().toISOString(),
  serialExecution: !args["analyze-only"],
  spec: resolve(args.spec),
  baselineId: plan.baselineId,
  config: { only: args.only ?? null, timeoutSeconds, fresh: !!args.fresh, analyzeOnly: !!args["analyze-only"], pixelThreshold, heatmapScale, strictWarnings: !!args["strict-warnings"] },
  variants: [],
  matrix: [],
  anomalies: { validation: [], byVariant: {}, all: [] },
  summary: {},
};
let exitCode = 0;

try {
  // One await at a time: this loop is the serial execution enforcement point.
  for (const [index, variant] of plan.variants.entries()) {
    if (args["analyze-only"]) {
      report.variants.push({ ...variant, capture: null, existing: true, runName: `${run}-${variant.id}` });
      continue;
    }
    const argv = captureArgvForVariant(variant, run, { only: args.only, timeout: timeoutSeconds, fresh: !!args.fresh });
    console.log(`[${index + 1}/${plan.variants.length}] ${variant.id}: capture seriell …`);
    const result = await runNodeCommand(argv, { cwd: REPO });
    const logName = `${variant.id}.capture.log`;
    writeFileSync(join(outDir, logName), result.log);
    report.variants.push({ ...variant, capture: { ...result, log: logName }, runName: `${run}-${variant.id}` });
  }

  for (const variant of report.variants) {
    const dir = resolve(SHOTS, variant.runName);
    const index = readCaptureIndex(dir);
    variant.dir = portableRelative(outDir, dir);
    variant.index = index ? `${variant.dir}/index.json` : null;
    variant.valid = index?.valid ?? null;
    variant.renderer = index?.renderer ?? null;
    variant.backend = index?.backend ?? null;
    variant.adapter = index?.adapter ?? null;
    variant.bookmarks = index?.bookmarks?.length ?? 0;
    variant.captureErrors = index?.errors ?? [];
    const images = inspectCaptureImages(index, dir);
    const anomalies = detectRunAnomalies(index, images).map((item) => ({ ...item, variant: variant.id }));
    if (!index) anomalies.push({ severity: "error", code: "index-missing", variant: variant.id, message: `${variant.id}: index.json fehlt` });
    if (index && index.reuse?.stills !== !args.fresh) {
      anomalies.push({ severity: "error", code: "capture-mode-mismatch", variant: variant.id, message: `${variant.id}: index reuse.stills=${index.reuse?.stills} does not match the matrix mode (${args.fresh ? "fresh" : "reuse"})` });
    }
    if (!variant.existing && (variant.capture?.exitCode ?? 1) !== 0) anomalies.push({ severity: "error", code: "capture-exit", variant: variant.id, message: `${variant.id}: capture.mjs exited with ${variant.capture?.exitCode}` });
    const keyMismatches = [];
    for (const entry of index?.bookmarks ?? []) {
      const actual = actualAblationKey(entry.url);
      if (actual !== variant.canonicalKey) keyMismatches.push({ id: entry.id, actual });
    }
    variant.queryKeyMismatches = keyMismatches;
    if (keyMismatches.length) {
      anomalies.push({
        severity: "error", code: "query-key-mismatch", variant: variant.id,
        message: `${variant.id}: actual capture query differs from the planned ablation key for ${keyMismatches.map((item) => item.id).join(", ")}`,
        mismatches: keyMismatches,
      });
    }
    variant.indexData = index;
    variant.imageInfo = { missingImages: images.missingImages, hashes: images.imageHashes };
    report.anomalies.byVariant[variant.id] = anomalies;
  }
} catch (error) {
  exitCode = 1;
  report.anomalies.validation.push({ severity: "error", code: "tooling-error", message: String(error.message ?? error), stack: String(error.stack ?? "") });
  console.error(error.stack ?? error);
} finally {
  // Analysis is intentionally outside the capture loop below; this first write preserves capture
  // evidence even if analysis itself fails.  It is rewritten after the matrix analysis completes.
  writeFileSync(join(outDir, "ablation.partial.json"), JSON.stringify({ ...report, matrix: undefined, anomalies: { ...report.anomalies, all: undefined } }, null, 2) + "\n");
}

function pushVariantAnomaly(variantId, item) {
  report.anomalies.byVariant[variantId] ??= [];
  report.anomalies.byVariant[variantId].push({ ...item, variant: variantId });
}

try {
  const baseline = report.variants.find((variant) => variant.id === report.baselineId);
  if (!baseline) throw new Error(`baseline variant ${report.baselineId} was not executed`);
  if (!baseline.indexData) {
    pushVariantAnomaly(baseline.id, { severity: "error", code: "baseline-index-missing", message: "baseline capture has no readable index; pixel matrix cannot be built" });
  } else {
    const baselineById = entriesById(baseline.indexData);
    const baselineDir = resolve(SHOTS, baseline.runName);
    for (const target of report.variants) {
      const targetDir = resolve(SHOTS, target.runName);
      if (!target.indexData) {
        pushVariantAnomaly(target.id, { severity: "error", code: "variant-index-missing", message: `${target.id}: no readable index; comparison skipped` });
        continue;
      }
      const targetById = entriesById(target.indexData);
      const ids = bookmarkUnion(baseline.indexData, target.indexData);
      const pairs = ids.map((id) => ({
        id,
        label: `${target.id} vs ${report.baselineId} · ${id}`,
        a: captureImagePath(baselineDir, baselineById.get(id)),
        b: captureImagePath(targetDir, targetById.get(id)),
      }));
      const pixelDirectory = join(outDir, "pixel", target.id);
      mkdirSync(pixelDirectory, { recursive: true });
      const batch = await diffImagePairs(pairs, pixelDirectory, { threshold: pixelThreshold, heatmapScale });
      const artifactPrefix = `pixel/${target.id}`;
      target.artifacts = {
        pixelSpec: batch.spec ? portableRelative(outDir, batch.spec) : null,
        pixelResults: batch.output ? portableRelative(outDir, batch.output) : null,
        overview: batch.summarySheet ? `${artifactPrefix}/${batch.summarySheet}` : null,
      };
      const pixelById = new Map(batch.results.map((pixel) => [pixel.id, pixel]));

      for (const id of ids) {
        const baselineEntry = baselineById.get(id);
        const targetEntry = targetById.get(id);
        const pixel = pixelById.get(id) ?? null;
        const rowErrors = [], rowWarnings = [];
        if (!baselineEntry) rowErrors.push({ severity: "error", code: "baseline-bookmark-missing", bookmark: id, message: `${id}: missing in baseline ${baseline.id}` });
        if (!targetEntry) rowErrors.push({ severity: "error", code: "variant-bookmark-missing", bookmark: id, message: `${id}: missing in variant ${target.id}` });
        if (!pixel || pixel.missingInput) rowErrors.push({ severity: "error", code: "image-missing", bookmark: id, message: `${id}: cannot compare pixels because a screenshot is missing` });
        else if (!pixel.comparable) rowErrors.push({ severity: "error", code: "image-incomparable", bookmark: id, message: `${id}: ${pixel.error ?? "images are not comparable"}` });

        let stats = null;
        if (baselineEntry?.stats && targetEntry?.stats) {
          const comparison = compareCaptureStats(baselineEntry.stats, targetEntry.stats);
          const cameraDifferences = comparison.errors.filter((difference) => difference.path.startsWith("camera."));
          for (const difference of cameraDifferences) {
            rowErrors.push({
              severity: "error", code: "camera-mismatch", bookmark: id,
              message: `${target.id}/${id}: camera changed although ablation must keep the bookmark pose fixed`,
              difference,
            });
          }
          stats = {
            sameFinalContent: comparison.equal,
            changedPaths: comparison.errors.map((difference) => difference.path),
            differences: comparison.errors,
            resourceWarningPaths: comparison.warnings.map((difference) => difference.path),
            resourceDifferences: comparison.warnings,
            signatures: comparison.signatures,
            renderer: {
              triangles: numberEffect(baselineEntry.stats, targetEntry.stats, "triangles"),
              drawCalls: numberEffect(baselineEntry.stats, targetEntry.stats, "drawCalls"),
              textureBytes: numberEffect(baselineEntry.stats, targetEntry.stats, "textureBytes"),
            },
            ignored: comparison.ignored,
          };
        } else {
          rowErrors.push({ severity: "error", code: "stats-missing", bookmark: id, message: `${id}: stats missing in baseline or variant` });
        }

        for (const item of [...rowErrors, ...rowWarnings]) pushVariantAnomaly(target.id, item);
        report.matrix.push({
          variant: target.id,
          bookmark: id,
          baseline: baseline.id,
          effect: pixelEffect(pixel),
          verdict: rowErrors.length ? "fail" : "ok",
          pixel: stripPixel(pixel, artifactPrefix, baselineDir, targetDir, baselineEntry, targetEntry),
          stats,
          errors: rowErrors,
          warnings: rowWarnings,
        });
      }
    }
  }
} catch (error) {
  exitCode = 1;
  report.anomalies.validation.push({ severity: "error", code: "analysis-error", message: String(error.message ?? error), stack: String(error.stack ?? "") });
  console.error(error.stack ?? error);
} finally {
  for (const variant of report.variants) delete variant.indexData;
  const all = uniqueAnomalies([
    ...report.anomalies.validation,
    ...Object.values(report.anomalies.byVariant).flat(),
  ]);
  report.anomalies.all = all;
  const errors = all.filter((item) => item.severity === "error");
  const warnings = all.filter((item) => item.severity === "warning");
  const comparableRows = report.matrix.filter((row) => row.pixel?.comparable);
  report.summary = {
    result: errors.length ? "fail" : warnings.length ? "warn" : "pass",
    errors: errors.length,
    warnings: warnings.length,
    variants: report.variants.length,
    rows: report.matrix.length,
    comparableRows: comparableRows.length,
    identicalRows: report.matrix.filter((row) => row.effect === "identical").length,
    subthresholdRows: report.matrix.filter((row) => row.effect === "subthreshold").length,
    changedRows: report.matrix.filter((row) => row.effect === "changed").length,
    failedRows: report.matrix.filter((row) => row.verdict === "fail").length,
  };
  if (errors.length || (args["strict-warnings"] && warnings.length)) exitCode = Math.max(exitCode, 4);
  else if (exitCode !== 1) exitCode = 0;
  writeFileSync(join(outDir, "ablation.json"), JSON.stringify(report, null, 2) + "\n");
  writeFileSync(join(outDir, "ablation.md"), renderMarkdown(report));
}

console.log(`ablation.json: ${join(outDir, "ablation.json")}`);
console.log(`ablation.md:  ${join(outDir, "ablation.md")}`);
console.log(`Ergebnis: ${report.summary.result ?? "fail"} (${report.summary.errors ?? 1} Fehler, ${report.summary.warnings ?? 0} Warnungen), ${report.summary.changedRows ?? 0}/${report.summary.rows ?? 0} Zeilen mit Bildänderung`);
process.exit(exitCode);
