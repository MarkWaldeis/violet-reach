// Fresh-page vs reset-reuse capture equivalence check.  The two captures are always launched
// serially (never concurrently), then every selected bookmark is compared by exact pixels,
// content signatures and stable rendered-content stats.
//
// Capture and analyse:
//   node tools/qa/validate-reuse.mjs --run reusecheck [--only G1,G5] [--quality high] [--extra "qaPlacement=...&qaPlacement=..."]
// Analyse two existing capture runs without opening Chrome:
//   node tools/qa/validate-reuse.mjs --run reusecheck-report --fresh-run my-fresh --reuse-run my-reuse
//
// Outputs in the validation run directory: validation.json, validation.md,
// pixel/<id>_heatmap.png, pixel/<id>_sheet.jpg, pixel/overview.jpg and capture logs.
// Exit codes: 0 pass/warnings, 1 tooling error, 2 usage error, 4 validation failed
// (or warnings with --strict-warnings).
import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  SHOTS, parseArgs, runDir, timestamp,
} from "./lib.mjs";
import {
  IMAGEQA_SCHEMA, bookmarkUnion, captureImagePath, compareBookmarkQueries,
  detectRunAnomalies, diffImagePairs, entriesById, escapeMarkdown, evaluateReuseComparison,
  formatBBox, inspectCaptureImages, portableRelative, readCaptureIndex,
} from "./capture-analysis.mjs";
import { runNodeCommand } from "./child-process.mjs";

const args = parseArgs(process.argv.slice(2), {
  run: "value", only: "value", quality: "value", tonemapping: "value", exposure: "value", extra: "value", timeout: "value", webgl: "flag",
  "fresh-run": "value", "reuse-run": "value",
  "pixel-threshold": "value", "max-diff-pixels": "value", "max-channel-delta": "value", "heatmap-scale": "value", "strict-warnings": "flag",
});

function usageError(message) {
  console.error(message);
  process.exit(2);
}

const existingFresh = args["fresh-run"];
const existingReuse = args["reuse-run"];
if ((existingFresh && !existingReuse) || (!existingFresh && existingReuse)) usageError("--fresh-run und --reuse-run müssen gemeinsam angegeben werden");
const pixelThreshold = Number(args["pixel-threshold"] ?? 0);
const maxDifferentPixels = Number(args["max-diff-pixels"] ?? 0);
const maxChannelDelta = Number(args["max-channel-delta"] ?? pixelThreshold);
const heatmapScale = Number(args["heatmap-scale"] ?? 64);
if (![pixelThreshold, maxDifferentPixels, maxChannelDelta].every((n) => Number.isInteger(n) && n >= 0)) {
  usageError("Pixel-Grenzen müssen nichtnegative ganze Zahlen sein");
}
if (!Number.isFinite(heatmapScale) || heatmapScale <= 0) usageError("--heatmap-scale muss positiv sein");

const run = args.run ?? `reusecheck-${timestamp()}`;
const outDir = runDir(run);
for (const [label, captureRun] of [["--fresh-run", existingFresh], ["--reuse-run", existingReuse]]) {
  if (captureRun && resolve(SHOTS, captureRun).toLowerCase() === outDir.toLowerCase()) usageError(`${label} darf nicht mit dem Report-Laufnamen identisch sein`);
}
const quality = args.quality ?? "high";
const timeoutSeconds = Number(args.timeout ?? 180);
if (!Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0) usageError("--timeout muss eine positive Zahl sein");

function captureArgs(mode, captureRun) {
  const out = [join("tools", "qa", "capture.mjs"), "--run", captureRun, "--quality", quality, "--timeout", String(timeoutSeconds), mode === "fresh" ? "--no-reuse" : "--reuse"];
  for (const key of ["only", "tonemapping", "exposure", "extra"]) if (args[key] !== undefined) out.push(`--${key}`, args[key]);
  if (args.webgl) out.push("--webgl");
  return out;
}

async function runCapture(mode, captureRun) {
  // Relative script path plus repo cwd keeps the child invocation independent of this file's location.
  const result = await runNodeCommand(captureArgs(mode, captureRun), { cwd: resolve(join(import.meta.dirname, "../..")) });
  return { mode, run: captureRun, ...result };
}

function uniqueAnomalies(items) {
  const seen = new Map();
  for (const item of items) {
    const key = item.bookmark
      ? `${item.severity}|${item.code}|${item.bookmark}`
      : `${item.severity}|${item.code}|${item.side ?? ""}|${item.message}`;
    if (!seen.has(key)) seen.set(key, item);
  }
  return [...seen.values()];
}

function stripPixelForReport(pixel, imageLinks) {
  if (!pixel) return null;
  const { a: _a, b: _b, artifactFiles: _artifactFiles, ...rest } = pixel;
  const artifacts = {};
  for (const [kind, path] of Object.entries(pixel.artifacts ?? {})) artifacts[kind] = `pixel/${path}`;
  return { ...rest, artifacts, images: imageLinks };
}

function signatureText(stats) {
  if (!stats) return "n/a";
  const mark = (value) => value.match ? "same" : "DIFF";
  return `assets ${mark(stats.signatures.assets)} · farveg ${mark(stats.signatures.farveg)}`;
}

function renderMarkdown(report) {
  const lines = [];
  lines.push(`# Fresh-vs-reuse validation \`${report.run}\``);
  lines.push("");
  lines.push(`**Result:** **${report.summary.result.toUpperCase()}** · ${report.summary.errors} errors · ${report.summary.warnings} warnings`);
  lines.push(`Created: ${report.created}`);
  lines.push("");
  lines.push("## Captures");
  lines.push("");
  lines.push("| side | run | exit | valid | renderer | bookmarks | time |");
  lines.push("|---|---:|---:|---|---|---:|---:|");
  for (const side of ["fresh", "reuse"]) {
    const capture = report.captures[side];
    lines.push(`| ${side} | ${escapeMarkdown(capture.run ?? "—")} | ${capture.exitCode ?? "existing"} | ${capture.valid ?? "unknown"} | ${escapeMarkdown(capture.renderer ?? "—")} | ${capture.bookmarks ?? 0} | ${capture.seconds ? `${capture.seconds.toFixed(1)} s` : "—"} |`);
  }
  lines.push("");
  lines.push(`Captures were executed **serially**: ${report.serialExecution ? "yes" : "no/existing runs"}.`);
  lines.push(`Pixel acceptance: at most ${report.thresholds.maxDifferentPixels} pixels with per-channel delta > ${report.thresholds.pixelThreshold}; maximum raw channel delta ≤ ${report.thresholds.maxChannelDelta}. Heatmap full scale: channel delta ${report.thresholds.heatmapScale}.`);
  if (report.artifacts.overview) lines.push(`[Overview contact sheet](${report.artifacts.overview})`);
  lines.push("");
  lines.push("## Per-bookmark pixel/content comparison");
  lines.push("");
  lines.push("| bookmark | verdict | different pixels | max channel d | bbox | stats/content | signatures | sheet |");
  lines.push("|---|---|---:|---:|---|---|---|---|");
  for (const item of report.bookmarks) {
    const pixel = item.pixel;
    const diff = pixel?.comparable ? `${pixel.differentPixels}/${pixel.pixels}` : "n/a";
    const max = pixel?.comparable ? pixel.maxChannelDelta : "n/a";
    const bbox = pixel?.comparable ? formatBBox(pixel.bbox) : "—";
    const stats = item.stats ? (item.stats.equal ? "equal" : `${item.stats.errors.length} diffs`) : "n/a";
    const sheet = pixel?.artifacts?.sheet ? `[sheet](${pixel.artifacts.sheet})` : "—";
    lines.push(`| ${item.id} | ${item.verdict} | ${diff} | ${max} | ${bbox} | ${stats} | ${signatureText(item.stats)} | ${sheet} |`);
  }
  lines.push("");
  lines.push("## Anomalies");
  lines.push("");
  const anomalies = [
    ...report.anomalies.fresh.map((a) => ({ ...a, source: "fresh" })),
    ...report.anomalies.reuse.map((a) => ({ ...a, source: "reuse" })),
    ...(report.anomalies.pairs ?? []).map((a) => ({ ...a, source: `pair/${a.side ?? "both"}` })),
    ...report.anomalies.validation,
  ];
  if (!anomalies.length) lines.push("No anomalies detected.");
  else {
    lines.push("| severity | source | code | message |");
    lines.push("|---|---|---|---|");
    for (const item of anomalies) lines.push(`| ${item.severity} | ${item.source} | ${escapeMarkdown(item.code)} | ${escapeMarkdown(item.message)} |`);
  }
  lines.push("");
  lines.push("## Interpretation");
  lines.push("");
  lines.push("- Pixel comparisons are exact 8-bit channel comparisons; screenshots are never resized or colour-managed before diffing.");
  lines.push("- `assets.contentSignature` and `farveg.contentSignature` must match. Terrain LODs, visible content counts, reflection counts, triangles and draw calls are hard comparisons.");
  lines.push("- Grass slot/pool allocation, cumulative build/update counters, texture residency and farveg occlusion revision are diagnostics only; they can differ after legitimate reuse without changing final content.");
  lines.push("- Repeated nonzero signatures or byte-identical screenshots across distinct bookmarks are warnings because they often indicate a stuck probe or wrong file wiring.");
  lines.push(`Machine-readable details: [validation.json](validation.json). Schema: \`${IMAGEQA_SCHEMA}\`.`);
  return `${lines.join("\n")}\n`;
}

const report = {
  schema: IMAGEQA_SCHEMA,
  kind: "fresh-vs-reuse-validation",
  run,
  created: new Date().toISOString(),
  serialExecution: !existingFresh,
  config: {
    only: args.only ?? null, quality, tonemapping: args.tonemapping ?? null, exposure: args.exposure ?? null,
    extra: args.extra ?? "", timeoutSeconds, webgl: !!args.webgl,
  },
  thresholds: { pixelThreshold, maxDifferentPixels, maxChannelDelta, heatmapScale, strictWarnings: !!args["strict-warnings"] },
  captures: {},
  artifacts: {},
  bookmarks: [],
  anomalies: { fresh: [], reuse: [], pairs: [], validation: [] },
  summary: {},
};
let exitCode = 0;

try {
  let freshRun = existingFresh;
  let reuseRun = existingReuse;
  if (!existingFresh) {
    freshRun = `${run}-fresh`;
    reuseRun = `${run}-reuse`;
    console.log(`Validierung ${run}: erst frische Seiten, dann Reset-Reuse — seriell, nie parallel.`);
    const freshCapture = await runCapture("fresh", freshRun);
    writeFileSync(join(outDir, "fresh.capture.log"), freshCapture.log);
    report.captures.fresh = { ...freshCapture, log: "fresh.capture.log" };
    const reuseCapture = await runCapture("reuse", reuseRun);
    writeFileSync(join(outDir, "reuse.capture.log"), reuseCapture.log);
    report.captures.reuse = { ...reuseCapture, log: "reuse.capture.log" };
  } else {
    report.captures.fresh = { mode: "fresh", run: freshRun, existing: true };
    report.captures.reuse = { mode: "reuse", run: reuseRun, existing: true };
  }

  const freshDir = resolve(SHOTS, freshRun);
  const reuseDir = resolve(SHOTS, reuseRun);
  const freshIndex = readCaptureIndex(freshDir);
  const reuseIndex = readCaptureIndex(reuseDir);
  report.captures.fresh.dir = portableRelative(outDir, freshDir);
  report.captures.reuse.dir = portableRelative(outDir, reuseDir);
  report.captures.fresh.index = freshIndex ? `${report.captures.fresh.dir}/index.json` : null;
  report.captures.reuse.index = reuseIndex ? `${report.captures.reuse.dir}/index.json` : null;
  for (const [side, index] of [["fresh", freshIndex], ["reuse", reuseIndex]]) {
    if (!index) report.anomalies.validation.push({ severity: "error", code: "index-missing", message: `${side}: index.json fehlt` });
    else Object.assign(report.captures[side], {
      valid: index.valid, renderer: index.renderer, backend: index.backend, adapter: index.adapter,
      bookmarks: index.bookmarks?.length ?? 0, errors: index.errors?.length ?? 0,
    });
    if ((report.captures[side].exitCode ?? 0) !== 0) {
      report.anomalies.validation.push({ severity: "error", code: "capture-exit", message: `${side}: capture.mjs exited with ${report.captures[side].exitCode}` });
    }
  }

  if (freshRun === reuseRun) {
    report.anomalies.validation.push({ severity: "error", code: "same-capture-run", message: "fresh-run and reuse-run are identical; there is no independent baseline/candidate pair" });
  }
  if (freshIndex && freshIndex.reuse?.stills !== false) {
    report.anomalies.validation.push({ severity: "error", code: "fresh-mode-unproven", message: `fresh run ${freshRun} does not record reuse.stills=false (--no-reuse)` });
  }
  if (reuseIndex && reuseIndex.reuse?.stills !== true) {
    report.anomalies.validation.push({ severity: "error", code: "reuse-mode-unproven", message: `reuse run ${reuseRun} does not record reuse.stills=true` });
  }

  const freshImages = inspectCaptureImages(freshIndex, freshDir);
  const reuseImages = inspectCaptureImages(reuseIndex, reuseDir);
  // Bookmark-level missing-content/readiness evidence is evaluated per pair below; excluding it
  // here avoids counting the same defect once as a run anomaly and once as a pair anomaly.
  report.anomalies.fresh = detectRunAnomalies(freshIndex, { ...freshImages, includeBookmarks: false });
  report.anomalies.reuse = detectRunAnomalies(reuseIndex, { ...reuseImages, includeBookmarks: false });

  const freshById = entriesById(freshIndex);
  const reuseById = entriesById(reuseIndex);
  const ids = bookmarkUnion(freshIndex, reuseIndex);
  const pairs = ids.map((id) => ({
    id,
    label: id,
    a: captureImagePath(freshDir, freshById.get(id)),
    b: captureImagePath(reuseDir, reuseById.get(id)),
  }));
  const pixelBatch = await diffImagePairs(pairs, join(outDir, "pixel"), { threshold: pixelThreshold, heatmapScale });
  report.artifacts.pixelSpec = pixelBatch.spec ? portableRelative(outDir, pixelBatch.spec) : null;
  report.artifacts.pixelResults = pixelBatch.output ? portableRelative(outDir, pixelBatch.output) : null;
  report.artifacts.overview = pixelBatch.summarySheet ? `pixel/${pixelBatch.summarySheet}` : null;
  const pixelById = new Map(pixelBatch.results.map((pixel) => [pixel.id, pixel]));

  const allPairErrors = [], allPairWarnings = [];
  for (const id of ids) {
    const freshEntry = freshById.get(id);
    const reuseEntry = reuseById.get(id);
    const pixel = pixelById.get(id) ?? null;
    const imageLinks = {
      fresh: freshEntry?.image ? `${report.captures.fresh.dir}/${freshEntry.image}` : null,
      reuse: reuseEntry?.image ? `${report.captures.reuse.dir}/${reuseEntry.image}` : null,
    };
    const evaluation = evaluateReuseComparison({
      id, freshEntry, reuseEntry, pixel,
      thresholds: { maxDifferentPixels, maxChannelDelta },
    });
    allPairErrors.push(...evaluation.errors);
    allPairWarnings.push(...evaluation.warnings);
    report.anomalies.pairs.push(...evaluation.errors, ...evaluation.warnings);
    report.bookmarks.push({
      id,
      verdict: evaluation.verdict,
      query: evaluation.query ?? compareBookmarkQueries(freshEntry, reuseEntry),
      pixel: stripPixelForReport(pixel, imageLinks),
      stats: evaluation.stats,
      errors: evaluation.errors,
      warnings: evaluation.warnings,
    });
  }

  const validationErrors = report.anomalies.validation.filter((item) => item.severity === "error");
  const runErrors = [...report.anomalies.fresh, ...report.anomalies.reuse].filter((item) => item.severity === "error");
  const uniqueErrors = uniqueAnomalies([...validationErrors, ...runErrors, ...allPairErrors]);
  const uniqueWarnings = uniqueAnomalies([
    ...report.anomalies.fresh.filter((item) => item.severity === "warning"),
    ...report.anomalies.reuse.filter((item) => item.severity === "warning"),
    ...allPairWarnings,
  ]);
  const pixelEqual = report.bookmarks.filter((item) => item.pixel?.exactEqual).length;
  const pixelAccepted = report.bookmarks.filter((item) => item.pixel?.comparable
    && item.pixel.differentPixels <= maxDifferentPixels && item.pixel.maxChannelDelta <= maxChannelDelta).length;
  report.summary = {
    result: uniqueErrors.length ? "fail" : uniqueWarnings.length ? "warn" : "pass",
    errors: uniqueErrors.length,
    warnings: uniqueWarnings.length,
    bookmarks: report.bookmarks.length,
    pixelEqual,
    pixelAccepted,
    statsEqual: report.bookmarks.filter((item) => item.stats?.equal).length,
    queryKeysEqual: report.bookmarks.filter((item) => item.query?.match).length,
  };
  exitCode = uniqueErrors.length || (args["strict-warnings"] && uniqueWarnings.length) ? 4 : 0;
} catch (error) {
  exitCode = 1;
  report.anomalies.validation.push({ severity: "error", code: "tooling-error", message: String(error.message ?? error), stack: String(error.stack ?? "") });
  report.summary = { result: "fail", errors: 1, warnings: 0 };
  console.error(error.stack ?? error);
} finally {
  writeFileSync(join(outDir, "validation.json"), JSON.stringify(report, null, 2) + "\n");
  writeFileSync(join(outDir, "validation.md"), renderMarkdown(report));
}

console.log(`validation.json: ${join(outDir, "validation.json")}`);
console.log(`validation.md:  ${join(outDir, "validation.md")}`);
console.log(`Ergebnis: ${report.summary.result ?? "fail"} (${report.summary.errors ?? 1} Fehler, ${report.summary.warnings ?? 0} Warnungen)`);
process.exit(exitCode);
