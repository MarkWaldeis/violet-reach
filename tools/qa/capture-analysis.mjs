// Pure-ish capture analysis helpers shared by validate-reuse.mjs and ablation.mjs.
// The orchestrators own browser/process control; these functions compare already written
// index.json/stats data, derive anomaly lists and prepare portable machine-readable reports.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { REPO, canonicalQueryKey, queryObjectFromEntries, runPython } from "./lib.mjs";

export const REPEATABLE_QUERY_KEYS = new Set(["qaPlacement"]);
export const HARNESS_QUERY_KEYS = new Set(["cam", "hud", "freeze", "agl", "fov", "quality", "tonemapping", "exposure", "webgl"]);
export const IMAGEQA_SCHEMA = "violet-reach.capture-comparison/v1";

const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

export function deepEqual(a, b, tolerance = 0) {
  if (typeof a === "number" && typeof b === "number") {
    if (Number.isNaN(a) && Number.isNaN(b)) return true;
    return Math.abs(a - b) <= tolerance;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((value, index) => deepEqual(value, b[index], tolerance));
  }
  if (isObject(a) || isObject(b)) {
    if (!isObject(a) || !isObject(b)) return false;
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    for (const key of keys) if (!deepEqual(a[key], b[key], tolerance)) return false;
    return true;
  }
  return Object.is(a, b);
}

function getPath(object, path) {
  let current = object;
  for (const part of path.split(".")) {
    if (current === null || current === undefined) return undefined;
    current = current[part];
  }
  return current;
}

function diffEntry(path, fresh, reuse, severity, reason = "value mismatch") {
  return { path, severity, reason, fresh, reuse };
}

function comparePath(errors, warnings, freshStats, reuseStats, path, { severity = "error", tolerance = 0, reason } = {}) {
  const fresh = getPath(freshStats, path);
  const reuse = getPath(reuseStats, path);
  if (fresh === undefined && reuse === undefined) return false;
  if (!deepEqual(fresh, reuse, tolerance)) {
    (severity === "warning" ? warnings : errors).push(diffEntry(path, fresh, reuse, severity, reason));
    return false;
  }
  return true;
}

function compareOptionalSystem(errors, warnings, freshStats, reuseStats, system, fields) {
  const fresh = freshStats?.[system];
  const reuse = reuseStats?.[system];
  if ((fresh === null || fresh === undefined) && (reuse === null || reuse === undefined)) return;
  if ((fresh === null || fresh === undefined) !== (reuse === null || reuse === undefined)) {
    errors.push(diffEntry(system, fresh ?? null, reuse ?? null, "error", `${system} missing on one side`));
    return;
  }
  for (const field of fields) {
    if (typeof field === "string") comparePath(errors, warnings, freshStats, reuseStats, `${system}.${field}`);
    else comparePath(errors, warnings, freshStats, reuseStats, `${system}.${field.path}`, field);
  }
}

/**
 * Compares the parts of capture stats that describe final rendered content.  Allocation and
 * cumulative work counters are intentionally not hard failures: reuse may legitimately retain
 * pooled GPU objects or have performed more streaming work before reaching the same final state.
 */
export function compareCaptureStats(freshStats, reuseStats) {
  const errors = [], warnings = [];
  if (!freshStats || !reuseStats) {
    return {
      equal: false, errors: [diffEntry("stats", freshStats ?? null, reuseStats ?? null, "error", "stats missing")],
      warnings: [], signatures: {}, renderer: {}, ignored: [],
    };
  }

  for (const path of ["quality", "frozen", "ready", "triangles", "drawCalls"]) {
    comparePath(errors, warnings, freshStats, reuseStats, path);
  }
  for (const path of ["lods", "total", "loaded", "failed", "pending", "complete"]) {
    comparePath(errors, warnings, freshStats, reuseStats, `terrain.${path}`);
  }
  for (const path of ["passes", "triangles", "drawCalls"]) {
    comparePath(errors, warnings, freshStats, reuseStats, `reflection.${path}`);
  }

  compareOptionalSystem(errors, warnings, freshStats, reuseStats, "assets", [
    "assets", "total", "lods", "visibleChunks", "chunks", "contentSignature", "byAsset",
  ]);
  compareOptionalSystem(errors, warnings, freshStats, reuseStats, "grass", [
    "cells", "sectors", "instances", "visibleInstances", "triangles", "wanted", "pending", "pendingVisible", "building", "suspended",
  ]);
  compareOptionalSystem(errors, warnings, freshStats, reuseStats, "farveg", [
    "instances", "occludedInstances", "visibleInstances", "triangles", "drawCalls", "chunks", "visibleChunks", "variants", "contentSignature",
    "occlusion.ready", "occlusion.building", "occlusion.pendingBatches",
    { path: "occlusion.centreDistance", tolerance: 0.02 },
  ]);

  for (const field of ["x", "y", "z", "yaw", "pitch", "agl", "fov"]) {
    comparePath(errors, warnings, freshStats, reuseStats, `camera.${field}`, { tolerance: 1e-5 });
  }
  comparePath(errors, warnings, freshStats, reuseStats, "camera.mode");

  // Resource residency is diagnostic, not proof of different pixels/content.  It is still surfaced
  // because large deltas often explain memory or performance differences in an ablation.
  for (const path of ["textureBytes", "textureBytesThree", "textures", "geometries"]) {
    comparePath(errors, warnings, freshStats, reuseStats, path, { severity: "warning", reason: "resource residency differs" });
  }

  const signature = (system) => ({
    fresh: freshStats?.[system]?.contentSignature ?? null,
    reuse: reuseStats?.[system]?.contentSignature ?? null,
    match: (freshStats?.[system]?.contentSignature ?? null) === (reuseStats?.[system]?.contentSignature ?? null),
  });
  const rendererValue = (field) => ({
    fresh: freshStats?.[field] ?? null,
    reuse: reuseStats?.[field] ?? null,
    match: (freshStats?.[field] ?? null) === (reuseStats?.[field] ?? null),
  });
  return {
    equal: errors.length === 0,
    errors,
    warnings,
    signatures: { assets: signature("assets"), farveg: signature("farveg") },
    renderer: { triangles: rendererValue("triangles"), drawCalls: rendererValue("drawCalls") },
    ignored: [
      "grass.builds/updates/placed/skip counters (cumulative work)",
      "grass.slots/pooled (retained allocation)",
      "farveg.occlusion.revision (rebuild sequence number)",
      "stableFrames beyond the readiness threshold plus frame/fps/frameTimes/cpuTimes/load (timing data)",
    ],
  };
}

/** Converts an absolute capture URL back to a repeated-key-preserving query object. */
export function queryObjectFromURL(url) {
  try {
    return queryObjectFromEntries(new URL(url).searchParams);
  } catch {
    return {};
  }
}

export function canonicalURLQueryKey(url, omit = ["cam"]) {
  return canonicalQueryKey(queryObjectFromURL(url), omit);
}

export function compareBookmarkQueries(freshEntry, reuseEntry) {
  const freshKey = freshEntry?.queryKey ?? (freshEntry?.url ? canonicalURLQueryKey(freshEntry.url, ["cam"]) : null);
  const reuseKey = reuseEntry?.queryKey ?? (reuseEntry?.url ? canonicalURLQueryKey(reuseEntry.url, ["cam"]) : null);
  return { match: freshKey !== null && freshKey === reuseKey, freshKey, reuseKey };
}

export function firstQueryValue(query, key) {
  const value = query[key];
  return Array.isArray(value) ? value[0] : value;
}

export function qaFlag(value) {
  return value !== undefined && value !== null && !["0", "false", "no", "off"].includes(String(value).trim().toLowerCase());
}

/** Which content systems the URL is expected to instantiate (matching main.ts' diagnostic gates). */
export function expectedContentSystems(url) {
  const query = queryObjectFromURL(url);
  return {
    assets: !hasOwn(query, "noassets"),
    grass: !hasOwn(query, "nograss"),
    farveg: !hasOwn(query, "nofarveg"),
    reflection: !hasOwn(query, "nowater") && !qaFlag(firstQueryValue(query, "noreflection")),
  };
}

function anomaly(severity, code, message, details = {}) {
  return { severity, code, message, ...details };
}

const finiteCameraFields = ["x", "y", "z", "yaw", "pitch", "fov"];

/** Per-bookmark sanity checks that do not require another capture run. */
export function detectBookmarkAnomalies(entry) {
  const out = [];
  const id = entry?.id ?? "<unknown>";
  const stats = entry?.stats;
  if (!stats) {
    out.push(anomaly("error", "stats-missing", `${id}: bookmark has no stats object`));
    return out.map((item) => ({ bookmark: id, ...item }));
  }
  if (entry.ready === false || stats.ready === false) out.push(anomaly("error", "not-ready", `${id}: stats report ready=false at screenshot time`));
  if (typeof stats.stableFrames === "number" && stats.stableFrames < 30) {
    out.push(anomaly("error", "unstable-readiness", `${id}: only ${stats.stableFrames} stable frames before screenshot`));
  }
  if (!stats.camera || finiteCameraFields.some((field) => !Number.isFinite(stats.camera[field]))) {
    out.push(anomaly("error", "camera-missing", `${id}: camera pose is missing or non-finite`));
  }
  if (stats.frozen !== true) out.push(anomaly("error", "not-frozen", `${id}: world time was not frozen`, { frozen: stats.frozen ?? null }));
  if (!(stats.triangles > 0) || !(stats.drawCalls > 0)) {
    out.push(anomaly("error", "empty-render", `${id}: rendered triangles/drawCalls are zero`, { triangles: stats.triangles ?? null, drawCalls: stats.drawCalls ?? null }));
  }
  const terrain = stats.terrain;
  if (!terrain || terrain.complete !== true || terrain.pending !== 0 || terrain.failed !== 0 || !(terrain.loaded > 0)) {
    out.push(anomaly("error", "terrain-incomplete", `${id}: terrain is missing/incomplete at screenshot time`, { terrain: terrain ?? null }));
  }

  const expected = expectedContentSystems(entry.url ?? "");
  if (expected.assets && !stats.assets) out.push(anomaly("error", "assets-missing", `${id}: assets stats are null although noassets is not set`));
  if (expected.grass && !stats.grass) out.push(anomaly("error", "grass-missing", `${id}: grass stats are null although nograss is not set`));
  if (expected.farveg && !stats.farveg) out.push(anomaly("error", "farveg-missing", `${id}: farveg stats are null although nofarveg is not set`));
  if (stats.assets && !Number.isFinite(stats.assets.contentSignature)) {
    out.push(anomaly("error", "assets-signature-missing", `${id}: assets contentSignature is absent/non-finite`));
  }
  if (stats.farveg && !Number.isFinite(stats.farveg.contentSignature)) {
    out.push(anomaly("error", "farveg-signature-missing", `${id}: farveg contentSignature is absent/non-finite`));
  }
  if (stats.grass && stats.grass.suspended !== 1 && stats.grass.wanted > 0 && stats.grass.visibleInstances === 0) {
    out.push(anomaly("warning", "grass-empty", `${id}: grass has a wanted working set but no visible instances`));
  }
  if (stats.assets && stats.assets.total > 0 && stats.assets.visibleChunks === 0) {
    out.push(anomaly("warning", "assets-empty-view", `${id}: no asset chunk is visible in this view`));
  }
  if (stats.farveg && stats.farveg.instances > 0 && stats.farveg.visibleInstances === 0) {
    out.push(anomaly("warning", "farveg-empty-view", `${id}: no far-vegetation instance is visible in this view`));
  }
  if ((stats.textureBytes ?? 0) <= 0) out.push(anomaly("warning", "textures-empty", `${id}: texture byte estimate is zero`));
  return out.map((item) => ({ bookmark: id, ...item }));
}

function groupBy(values) {
  const groups = new Map();
  for (const { id, key } of values) {
    if (key === null || key === undefined || key === "" || key === 0) continue;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(id);
  }
  return [...groups.values()].filter((ids) => ids.length > 1);
}

/**
 * Run-level checks, including the important "impossibly stable probe" cases: exact duplicate
 * screenshots, repeated nonzero content signatures across different poses, or repeated renderer
 * counters can mean the probe/screenshot pipeline is stuck rather than merely deterministic.
 */
export function detectRunAnomalies(index, { missingImages = [], imageHashes = {}, includeBookmarks = true } = {}) {
  const out = [];
  if (!index) return [anomaly("error", "index-missing", "capture index.json is missing")];
  if (index.valid === false) out.push(anomaly("error", "run-invalid", `capture run is marked invalid: ${index.renderer ?? "no renderer label"}`));
  else if (index.valid !== true) out.push(anomaly("error", "run-incomplete", "capture run never validated its backend"));
  for (const error of index.errors ?? []) {
    out.push(anomaly("error", "capture-error", `${error.id}: ${error.error}`));
  }
  for (const fallback of index.reuse?.fallbacks ?? []) {
    out.push(anomaly("warning", "reuse-fallback", `${fallback.id}: reuse failed and fell back to a fresh page: ${fallback.error}`));
  }
  if (index.reuse?.stills && index.reuse.supported === false) {
    out.push(anomaly("warning", "reuse-unsupported", "reuse was requested but the app did not expose resetStreaming"));
  }
  const entries = index.bookmarks ?? [];
  if (!entries.length) out.push(anomaly("error", "bookmarks-missing", "capture index contains no bookmark results"));
  if (includeBookmarks) for (const entry of entries) out.push(...detectBookmarkAnomalies(entry));
  for (const id of missingImages) out.push(anomaly("error", "image-missing", `${id}: screenshot file is missing`, { bookmark: id }));

  const duplicateImages = groupBy(entries.map((entry) => ({ id: entry.id, key: imageHashes[entry.id] })));
  for (const ids of duplicateImages) {
    out.push(anomaly("warning", "duplicate-images", `screenshots are byte-identical across bookmarks: ${ids.join(", ")}`, { ids }));
  }
  for (const system of ["assets", "farveg"]) {
    const duplicates = groupBy(entries.map((entry) => ({ id: entry.id, key: entry.stats?.[system]?.contentSignature })));
    for (const ids of duplicates) {
      out.push(anomaly("warning", `duplicate-${system}-signature`, `${system} contentSignature is repeated across bookmarks: ${ids.join(", ")}`, { ids }));
    }
  }
  const rendererKeys = entries.map((entry) => ({
    id: entry.id,
    key: entry.stats ? `${entry.stats.triangles}/${entry.stats.drawCalls}` : null,
  }));
  for (const ids of groupBy(rendererKeys).filter((list) => list.length >= 3)) {
    out.push(anomaly("warning", "duplicate-renderer-counts", `triangles/drawCalls repeat across at least three bookmarks: ${ids.join(", ")}`, { ids }));
  }
  return out;
}

export function entriesById(index) {
  return new Map((index?.bookmarks ?? []).map((entry) => [entry.id, entry]));
}

/** Union of bookmark ids in the baseline's original order, then candidate-only ids in candidate order. */
export function bookmarkUnion(freshIndex, reuseIndex) {
  const freshEntries = freshIndex?.bookmarks ?? [];
  const reuseEntries = reuseIndex?.bookmarks ?? [];
  const ids = freshEntries.map((entry) => entry.id);
  for (const entry of reuseEntries) if (!ids.includes(entry.id)) ids.push(entry.id);
  return ids;
}

export function sha256File(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/** Hashes existing bookmark screenshots and lists missing ones for duplicate/stuck-image checks. */
export function inspectCaptureImages(index, runDirectory) {
  const missingImages = [], imageHashes = {};
  for (const entry of index?.bookmarks ?? []) {
    const path = captureImagePath(runDirectory, entry);
    if (!path || !existsSync(path)) missingImages.push(entry.id);
    else imageHashes[entry.id] = sha256File(path);
  }
  return { missingImages, imageHashes };
}

export function portableRelative(from, to) {
  const value = relative(from, to).replaceAll("\\", "/");
  return value || ".";
}

export function captureImagePath(runDirectory, entry) {
  return entry?.image ? join(runDirectory, entry.image) : null;
}

/**
 * Runs imageqa batch for existing image pairs.  Missing files are represented as null results so
 * reports remain complete instead of losing the rest of the matrix because one capture failed.
 */
export async function diffImagePairs(pairs, outputDirectory, { threshold = 0, heatmapScale = 64 } = {}) {
  mkdirSync(outputDirectory, { recursive: true });
  const jobs = [];
  const missing = [];
  for (const pair of pairs) {
    if (!pair.a || !pair.b || !existsSync(pair.a) || !existsSync(pair.b)) {
      missing.push({ id: pair.id, aExists: !!(pair.a && existsSync(pair.a)), bExists: !!(pair.b && existsSync(pair.b)) });
      continue;
    }
    const safeId = pair.id.replace(/[^\w.-]+/g, "_");
    const job = {
      id: pair.id,
      label: pair.label ?? pair.id,
      a: pair.a,
      b: pair.b,
      threshold,
      heatmap: join(outputDirectory, `${safeId}_heatmap.png`),
      sheet: join(outputDirectory, `${safeId}_sheet.jpg`),
    };
    jobs.push(job);
  }
  if (!jobs.length) return { results: [], missing, spec: null, output: null, summarySheet: null };

  const specPath = join(outputDirectory, "imageqa-jobs.json");
  const outputPath = join(outputDirectory, "imageqa-results.json");
  const summarySheet = join(outputDirectory, "overview.jpg");
  writeFileSync(specPath, JSON.stringify({
    output: outputPath,
    summarySheet,
    summaryColumns: 2,
    summaryTileWidth: 640,
    threshold,
    heatmapScale,
    jobs,
  }, null, 2) + "\n");
  await runPython([join(REPO, "tools/qa/imageqa.py"), "batch", specPath], () => {});
  const payload = JSON.parse(readFileSync(outputPath, "utf8"));
  const byId = new Map(payload.results.map((result) => [result.id, result]));
  const results = pairs.map((pair) => {
    const result = byId.get(pair.id);
    if (!result) {
      return { id: pair.id, comparable: false, error: "image input missing", missingInput: true };
    }
    const artifacts = {};
    for (const [kind, path] of Object.entries(result.artifacts ?? {})) artifacts[kind] = portableRelative(outputDirectory, path);
    return { ...result, artifacts, artifactFiles: result.artifacts ?? {} };
  });
  return { results, missing, spec: specPath, output: outputPath, summarySheet: existsSync(summarySheet) ? portableRelative(outputDirectory, summarySheet) : null };
}

export function evaluateReuseComparison({ id, freshEntry, reuseEntry, pixel, thresholds }) {
  const errors = [], warnings = [];
  const query = compareBookmarkQueries(freshEntry, reuseEntry);
  if (!freshEntry) errors.push(anomaly("error", "fresh-missing", `${id}: no fresh-page bookmark result`));
  if (!reuseEntry) errors.push(anomaly("error", "reuse-missing", `${id}: no reused-page bookmark result`));
  if (freshEntry && reuseEntry && !query.match) {
    errors.push(anomaly("error", "query-mismatch", `${id}: non-pose query keys differ between fresh and reuse capture`, { freshKey: query.freshKey, reuseKey: query.reuseKey }));
  }
  if (!pixel || pixel.missingInput) errors.push(anomaly("error", "image-missing", `${id}: cannot pixel-compare because one or both screenshots are missing`));
  else if (!pixel.comparable) errors.push(anomaly("error", "image-incomparable", `${id}: ${pixel.error ?? "images are not comparable"}`));
  else {
    if ((pixel.differentPixels ?? Infinity) > thresholds.maxDifferentPixels) {
      errors.push(anomaly("error", "pixel-count-exceeded", `${id}: ${pixel.differentPixels} differing pixels exceeds ${thresholds.maxDifferentPixels}`, {
        differentPixels: pixel.differentPixels, limit: thresholds.maxDifferentPixels,
      }));
    }
    if ((pixel.maxChannelDelta ?? Infinity) > thresholds.maxChannelDelta) {
      errors.push(anomaly("error", "pixel-delta-exceeded", `${id}: maximum channel delta ${pixel.maxChannelDelta} exceeds ${thresholds.maxChannelDelta}`, {
        maxChannelDelta: pixel.maxChannelDelta, limit: thresholds.maxChannelDelta,
      }));
    }
  }

  let stats = null;
  if (freshEntry?.stats && reuseEntry?.stats) {
    stats = compareCaptureStats(freshEntry.stats, reuseEntry.stats);
    for (const difference of stats.errors) {
      errors.push(anomaly("error", "stats-mismatch", `${id}: ${difference.path} differs (${difference.reason})`, difference));
    }
    for (const difference of stats.warnings) {
      warnings.push(anomaly("warning", "resource-differs", `${id}: ${difference.path} differs (${difference.reason})`, difference));
    }
  } else if (freshEntry && reuseEntry) {
    errors.push(anomaly("error", "stats-missing", `${id}: stats missing on one side`));
  }
  if (freshEntry) warnings.push(...detectBookmarkAnomalies(freshEntry).filter((item) => item.severity === "warning").map((item) => ({ ...item, side: "fresh" })));
  if (reuseEntry) warnings.push(...detectBookmarkAnomalies(reuseEntry).filter((item) => item.severity === "warning").map((item) => ({ ...item, side: "reuse" })));
  if (freshEntry) errors.push(...detectBookmarkAnomalies(freshEntry).filter((item) => item.severity === "error").map((item) => ({ ...item, side: "fresh" })));
  if (reuseEntry) errors.push(...detectBookmarkAnomalies(reuseEntry).filter((item) => item.severity === "error").map((item) => ({ ...item, side: "reuse" })));
  const tag = (items) => items.map((item) => ({ bookmark: id, ...item }));
  const taggedErrors = tag(errors), taggedWarnings = tag(warnings);
  return { errors: taggedErrors, warnings: taggedWarnings, stats, query, verdict: taggedErrors.length ? "fail" : taggedWarnings.length ? "warn" : "pass" };
}

export function escapeMarkdown(value) {
  return String(value ?? "").replaceAll("|", "\\|").replaceAll("\n", " ");
}

export function formatBBox(bbox) {
  return bbox ? `${bbox.x},${bbox.y} ${bbox.width}x${bbox.height}` : "—";
}

export function readCaptureIndex(runDirectory) {
  const path = join(runDirectory, "index.json");
  if (!existsSync(path)) return null;
  return JSON.parse(readFileSync(path, "utf8"));
}
