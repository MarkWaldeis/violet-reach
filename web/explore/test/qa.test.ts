import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { DataTexture, DepthTexture, FloatType, LinearFilter, LinearMipmapLinearFilter, PerspectiveCamera, RGBAFormat, UnsignedByteType, Vector3 } from "three/webgpu";
import { Navigation } from "../src/navigation.ts";
import { DEFAULT_FOV, parseCamera, parseQAParams, viewDirection } from "../src/qa-params.ts";
import { DEFAULT_QUALITY, QUALITY, QUALITY_NAMES, qualityLevel } from "../src/quality.ts";
import { estimateTextureBytes, FrameHistory, FrameStability, STABLE_FRAMES, trackTextures } from "../src/qa-probe.ts";
import { assetRenderOptions } from "../src/instance-lod.ts";
// @ts-expect-error plain ESM tooling module without types
import { camParam, canonicalQueryKey, interpolateKeys, parseExtraQuery, stringifyQuery, validateBackend } from "../../../tools/qa/lib.mjs";
// @ts-expect-error plain ESM tooling module without types
import { compareBookmarkQueries, compareCaptureStats, detectRunAnomalies, evaluateReuseComparison } from "../../../tools/qa/capture-analysis.mjs";
// @ts-expect-error plain ESM tooling module without types
import { applyQueryPatch, captureArgvForVariant, planAblation, queryFromInput } from "../../../tools/qa/ablation-plan.mjs";
// @ts-expect-error plain ESM tooling module without types
import {
  analyseMainThreadWindow,
  analyseModuleGraph,
  analyseResources,
  decomposeVisibleTime,
  diffCdpMetrics,
  extractImportSpecifiers,
  inferMainModuleStartMs,
  normaliseResourceEntry,
  resolveModuleSpecifier,
  summariseLoadRuns,
  summariseLongTasks,
  temporalResourceCriticalPath,
} from "../../../tools/qa/loadtime-core.mjs";

const params = (query: string) => parseQAParams(new URLSearchParams(query));

test("without QA parameters the runtime keeps its previous behaviour", () => {
  const p = params("");
  assert.equal(p.cam, undefined);
  assert.equal(p.agl, false);
  assert.equal(p.fov, DEFAULT_FOV);
  assert.equal(p.fov, 57);
  assert.equal(p.hud, true);
  assert.equal(p.freeze, false);
  assert.equal(p.reflectionScatter, 1);
  assert.equal(p.reliefRefine, true);
  assert.equal(p.terrainMesh, "rtin");
  assert.equal(p.shoreWetFade, true);
  assert.deepEqual(p.atmosphere, {
    integratedHeight: true,
    aerialScale: 1,
    valleyMistScale: 1,
    sunForwardScale: 1,
    hazeSeparation: 1,
    sunScale: 1,
    fillScale: 1,
  });
  assert.equal(p.quality.name, "high");
  assert.deepEqual(QUALITY.high, { name: "high", pixelRatio: 1.5, shadows: true, shadowMapSize: 2048, shadowCascades: 2, assetDistanceScale: 1 });
  assert.deepEqual(assetRenderOptions(2, { distanceScale: QUALITY.high.assetDistanceScale }), assetRenderOptions(2));
});

test("cam, agl, fov, hud, freeze and quality parse and validate", () => {
  const p = params("cam=449,1.7,1398,-2.8,-0.05&agl=1&fov=70&hud=0&freeze=1&quality=ULTRA");
  assert.deepEqual(p.cam, { x: 449, y: 1.7, z: 1398, yaw: -2.8, pitch: -0.05 });
  assert.equal(p.agl, true);
  assert.equal(p.fov, 70);
  assert.equal(p.hud, false);
  assert.equal(p.freeze, true);
  assert.equal(p.quality.name, "ultra");
  assert.equal(params("agl=0&freeze=false&hud=1").agl, false);
  assert.equal(params("freeze").freeze, true);
  assert.equal(params("hud").hud, true);
  for (const bad of ["1,2,3,4", "1,2,3,4,5,6", "1,,3,4,5", "a,2,3,4,5", "1,2,3,4,2"]) assert.throws(() => parseCamera(bad), /cam:/);
  for (const fov of ["0", "9", "121", "abc"]) assert.throws(() => params(`fov=${fov}`), /fov/);
  assert.throws(() => params("quality=extreme"), /quality/);
});


test("QA quality overrides can reduce shadow cascades without changing the base quality table", () => {
  const base = params("quality=high").quality;
  assert.equal(base.shadowCascades, 2);
  const reduced = params("quality=high&cascades=1").quality;
  assert.equal(reduced.name, "high");
  assert.equal(reduced.shadowCascades, 1);
  assert.equal(reduced.shadows, true);
  assert.equal(QUALITY.high.shadowCascades, 2);
  assert.equal(params("quality=high&cascades=0").quality.shadows, false);
  assert.equal(params("quality=high&shadows=0").quality.shadows, false);
  assert.equal(params("quality=high&shadows=0&cascades=3").quality.shadowCascades, 3);
  for (const value of ["-1", "5", "1.5", "abc"]) assert.throws(() => params(`cascades=${value}`), /cascades/);
});

test("reflection scatter diagnostic parses as an explicit bounded multiplier", () => {
  assert.equal(params("reflscatter=0").reflectionScatter, 0);
  assert.equal(params("reflscatter=0.65").reflectionScatter, 0.65);
  assert.equal(params("reflscatter=3").reflectionScatter, 3);
  for (const value of ["-0.1", "3.1", "abc", "NaN"]) assert.throws(() => params(`reflscatter=${value}`), /reflscatter/);
});

test("relief refinement and shore wet-fade diagnostics default on and accept explicit boolean off/on", () => {
  assert.equal(params("").reliefRefine, true);
  assert.equal(params("reliefrefine=0").reliefRefine, false);
  assert.equal(params("reliefrefine=off").reliefRefine, false);
  assert.equal(params("reliefrefine=1").reliefRefine, true);
  assert.equal(params("terrainmesh=grid").terrainMesh, "grid");
  assert.equal(params("terrainmesh=rtin").terrainMesh, "rtin");
  assert.throws(() => params("terrainmesh=adaptive"), /terrainmesh/);
  assert.equal(params("").terrainWorker, true);
  assert.equal(params("terrainworker=0").terrainWorker, false);
  assert.equal(params("terrainworker=1").terrainWorker, true);
  assert.equal(params("").shoreWetFade, true);
  assert.equal(params("shorewetfade=0").shoreWetFade, false);
  assert.equal(params("shorewetfade=off").shoreWetFade, false);
  assert.equal(params("shorewetfade=1").shoreWetFade, true);
  for (const key of ["depthsmooth", "depthbreakup", "reflfloor", "reflprefilter"] as const) {
    const prop = { depthsmooth: "depthSmoothing", depthbreakup: "depthBreakup", reflfloor: "reflectionFloor", reflprefilter: "reflectionPrefilter" }[key];
    assert.equal(params("")[prop], true, `${key} default on`);
    assert.equal(params(`${key}=0`)[prop], false, `${key}=0 off`);
    assert.equal(params(`${key}=1`)[prop], true, `${key}=1 on`);
  }
});

test("atmosphere QA diagnostics parse bounded numeric A/B controls", () => {
  const p = params("airintegral=0&airdensity=0.7&valleymist=0.4&sunforward=1.35&hazesep=0.55&sunscale=1.12&fillscale=0.86");
  assert.deepEqual(p.atmosphere, {
    integratedHeight: false,
    aerialScale: 0.7,
    valleyMistScale: 0.4,
    sunForwardScale: 1.35,
    hazeSeparation: 0.55,
    sunScale: 1.12,
    fillScale: 0.86,
  });
  assert.equal(params("airintegral=1").atmosphere.integratedHeight, true);
  assert.equal(params("airintegral").atmosphere.integratedHeight, true);
  for (const [key, value] of [
    ["airdensity", "2.1"], ["airdensity", "-0.1"], ["airdensity", "abc"],
    ["valleymist", "2.1"], ["sunforward", "2.1"], ["hazesep", "1.51"],
    ["sunscale", "0.74"], ["sunscale", "1.31"], ["fillscale", "0.59"], ["fillscale", "1.31"],
  ]) assert.throws(() => params(`${key}=${value}`), new RegExp(key));
});

test("yaw/pitch convention matches Navigation: yaw 0 looks north (−Z), positive yaw turns west, positive pitch up", () => {
  const close = (a: number[], b: number[]) => a.forEach((v, i) => assert.ok(Math.abs(v - b[i]) < 1e-9, `${a} vs ${b}`));
  close(viewDirection(0, 0), [0, 0, -1]);
  close(viewDirection(Math.PI / 2, 0), [-1, 0, 0]);
  close(viewDirection(-Math.PI / 2, 0), [1, 0, 0]);
  close(viewDirection(0, Math.PI / 2), [0, 1, 0]);
});

test("setPose keeps a pinned pose (no ground clamp) until a movement key is held, and matches viewDirection", () => {
  const camera = new PerspectiveCamera();
  const manifest = { version: 1 as const, tilesX: 2, tilesZ: 2, tileSize: 512, samples: 17, originX: 0, originZ: 0, minHeight: 0, maxHeight: 100 };
  const nav = new Navigation(camera, manifest, () => 50);
  nav.setPose(100, 51, 200, 0.7, -0.3, "walk");
  nav.update(0.05);
  assert.deepEqual(camera.position.toArray(), [100, 51, 200]);
  const d = camera.getWorldDirection(new Vector3()).toArray();
  viewDirection(0.7, -0.3).forEach((v, i) => assert.ok(Math.abs(v - d[i]) < 1e-6));
  assert.equal(nav.yaw, 0.7);
  assert.equal(nav.pitch, -0.3);
  nav.keys.add("KeyW");
  nav.update(0.05);
  assert.equal(camera.position.y, 51.8, "walking resumes at eye height above ground");
});

test("quality table is ordered and every level is reachable", () => {
  assert.equal(DEFAULT_QUALITY, "high");
  assert.deepEqual(QUALITY_NAMES, ["low", "medium", "high", "ultra"]);
  for (let i = 1; i < QUALITY_NAMES.length; i++) {
    const a = QUALITY[QUALITY_NAMES[i - 1]], b = QUALITY[QUALITY_NAMES[i]];
    assert.ok(b.pixelRatio >= a.pixelRatio && b.shadowMapSize >= a.shadowMapSize && b.assetDistanceScale > a.assetDistanceScale && b.shadowCascades >= a.shadowCascades);
  }
  assert.equal(QUALITY.low.shadows, false);
  for (const name of QUALITY_NAMES) assert.equal(qualityLevel(` ${name.toUpperCase()} `).name, name);
  assert.equal(qualityLevel(null).name, "high");
  assert.equal(assetRenderOptions(2, { distanceScale: 0.5 }, { maxDistance: 100 }).maxDistance, 50);
  assert.equal(assetRenderOptions(2, { distanceScale: 0.5, maxDistance: 30 }, { maxDistance: 100 }).maxDistance, 30);
  assert.equal(assetRenderOptions(2, { distanceScale: 1.25 }).maxDistance, 100);
  for (const distanceScale of [0, -1, NaN, Infinity]) assert.throws(() => assetRenderOptions(2, { distanceScale }), /Invalid asset/);
});

test("readiness needs STABLE_FRAMES identical frames; any change restarts the count", () => {
  const s = new FrameStability();
  for (let i = 0; i < STABLE_FRAMES; i++) s.observe("a");
  assert.equal(s.frames, STABLE_FRAMES - 1);
  assert.equal(s.observe("a"), STABLE_FRAMES);
  assert.equal(s.observe("b"), 0);
  s.reset();
  assert.equal(s.observe("b"), 0);
  const h = new FrameHistory(3);
  for (const frameMs of [100, 20, 20, 20]) h.push({ now: 0, frameMs, cpuMs: 1, triangles: 0, drawCalls: 0 });
  assert.equal(h.records.length, 3);
  assert.equal(h.fps(), 50);
});

test("texture memory estimate: w × h × bytes/pixel × 4/3 with mips; tracker follows create/destroy", () => {
  const rgba = new DataTexture(new Uint8Array(256 * 256 * 4), 256, 256, RGBAFormat, UnsignedByteType);
  rgba.generateMipmaps = true;
  rgba.minFilter = LinearMipmapLinearFilter;
  assert.equal(estimateTextureBytes(rgba), Math.round(256 * 256 * 4 * 4 / 3));
  rgba.minFilter = LinearFilter;
  assert.equal(estimateTextureBytes(rgba), 256 * 256 * 4);
  const float = new DataTexture(new Float32Array(64 * 32 * 4), 64, 32, RGBAFormat, FloatType);
  float.minFilter = LinearFilter;
  assert.equal(estimateTextureBytes(float), 64 * 32 * 16);
  assert.equal(estimateTextureBytes(new DepthTexture(2048, 2048)), 2048 * 2048 * 4);
  const created: unknown[] = [];
  const info = { createTexture: (t: unknown) => { created.push(t); }, destroyTexture: () => {} };
  const tracker = trackTextures(info as never);
  info.createTexture(float as never);
  assert.equal(created.length, 1);
  assert.equal(tracker.bytes(), 64 * 32 * 16);
  assert.deepEqual(tracker.summary(), { "64x32": { count: 1, bytes: 64 * 32 * 16 } });
  info.destroyTexture(float as never);
  assert.equal(tracker.bytes(), 0);
});

test("QA tooling: key interpolation, cam parameter and backend validation", () => {
  const keys = [{ t: 0, x: 0, z: 0, agl: 2, yaw: 3, pitch: 0 }, { t: 2, x: 10, z: -10, agl: 4, yaw: -3, pitch: 0.2 }];
  const mid = interpolateKeys(keys, 1);
  assert.equal(mid.x, 5);
  assert.equal(mid.agl, 3);
  assert.ok(Math.abs(mid.yaw - (3 + (2 * Math.PI - 6) / 2)) < 1e-9, "yaw turns the short way across ±π");
  assert.deepEqual(interpolateKeys(keys, 5), keys[1]);
  assert.equal(camParam({ x: 1, agl: 1.7, z: 2, yaw: -0.123456, pitch: 0 }), "1,1.7,2,-0.1235,0");
  const amd = { backend: "WebGPU", adapter: { vendor: "amd", architecture: "rdna-2", device: "", description: "" } };
  assert.equal(validateBackend(amd, false).valid, true);
  assert.equal(validateBackend({ ...amd, adapter: { vendor: "intel", architecture: "gen-12lp", device: "", description: "" } }, false).valid, false);
  assert.equal(validateBackend({ backend: "WebGL2", adapter: null }, false).valid, false);
  assert.equal(validateBackend({ backend: "WebGL2", adapter: null }, true).valid, true);
});

test("QA tooling: repeated extras survive and capture reuse keys only ignore the pose", () => {
  assert.deepEqual(parseExtraQuery("noreflection=1&qaPlacement=tree_a,1,2,0,1&qaPlacement=fern_a,3,4,0,1"), {
    noreflection: "1",
    qaPlacement: ["tree_a,1,2,0,1", "fern_a,3,4,0,1"],
  });
  const base = { hud: 0, freeze: 1, cam: "1,2,3,4,5", agl: 1, fov: 57, quality: "high", qaPlacement: ["a", "b"] };
  assert.equal(canonicalQueryKey(base, ["cam"]), canonicalQueryKey({ ...base, cam: "9,9,9,0,0" }, ["cam"]));
  assert.equal(canonicalQueryKey({ quality: "high", fov: 57 }), canonicalQueryKey({ fov: 57, quality: "high" }));
  assert.notEqual(canonicalQueryKey(base, ["cam"]), canonicalQueryKey({ ...base, fov: 60 }, ["cam"]));
  assert.notEqual(canonicalQueryKey(base, ["cam"]), canonicalQueryKey({ ...base, qaPlacement: ["b", "a"] }, ["cam"]));
  assert.equal(canonicalQueryKey({ a: undefined, b: false, c: 1 }), canonicalQueryKey({ c: 1 }));
});

test("QA query serialisation keeps repeated keys and URL keys ignore only cam", () => {
  const query = parseExtraQuery("noreflection=1&qaPlacement=tree_a,1,2,0,1&qaPlacement=fern_a,3,4,0,1&x=0");
  const serialised = stringifyQuery(query);
  const params = new URLSearchParams(serialised);
  assert.equal(params.getAll("qaPlacement").length, 2);
  assert.equal(params.get("noreflection"), "1");
  assert.equal(stringifyQuery({ a: undefined, b: false, c: 1, d: [2, 3] }), "c=1&d=2&d=3");

  const poseA = "http://127.0.0.1:5198/?hud=0&freeze=1&cam=1,2,3,0,0&quality=high&qaPlacement=a&qaPlacement=b";
  const poseB = "http://127.0.0.1:5198/?quality=high&qaPlacement=a&qaPlacement=b&freeze=1&hud=0&cam=9,2,3,0,0";
  assert.equal(compareBookmarkQueries({ url: poseA }, { url: poseB }).match, true);
  const recorded = compareBookmarkQueries({ url: poseA }, { url: poseB });
  assert.equal(compareBookmarkQueries({ url: poseA, queryKey: recorded.freshKey }, { url: poseB }).match, true);
  const reversed = poseB.replace("qaPlacement=a&qaPlacement=b", "qaPlacement=b&qaPlacement=a");
  assert.equal(compareBookmarkQueries({ url: poseA }, { url: reversed }).match, false);
});

function captureStatsFixture() {
  return {
    quality: { name: "high", pixelRatio: 1.5 }, ready: true, stableFrames: 30, frozen: true,
    triangles: 1000, drawCalls: 20, textureBytes: 1024, textureBytesThree: 1000, textures: 4, geometries: 5,
    terrain: { lods: [1, 2, 0, 0], total: 3, loaded: 3, failed: 0, pending: 0, complete: true },
    assets: { assets: 2, total: 10, lods: [4, 6], visibleChunks: 2, chunks: 3, contentSignature: 123, byAsset: { tree: { lods: [4, 6], reflections: 1, shadows: 2 } } },
    grass: { cells: 4, sectors: 4, instances: 100, visibleInstances: 80, triangles: 400, wanted: 4, pending: 0, pendingVisible: 0, building: 0, suspended: 0, slots: 4, pooled: 0, builds: 4, updates: 9 },
    farveg: { instances: 50, occludedInstances: 5, visibleInstances: 45, triangles: 90, drawCalls: 2, chunks: 4, visibleChunks: 2, variants: { tree_far: { total: 50, visible: 45, triangles: 90 } }, contentSignature: 456, occlusion: { ready: true, building: false, revision: 1, centreDistance: 0.5, pendingBatches: 0 } },
    reflection: { passes: 1, triangles: 10, drawCalls: 1 },
    camera: { x: 1, y: 2, z: 3, yaw: 0.1, pitch: -0.1, agl: 1.7, fov: 57, mode: "walk" },
  };
}

test("capture stats comparison ignores timing/allocation but catches content signature changes", () => {
  const fresh = captureStatsFixture();
  const same = captureStatsFixture();
  same.stableFrames = 41; // readiness polling timing may legitimately differ after the threshold
  same.grass.builds = 12;
  same.grass.updates = 30;
  same.grass.slots = 7;
  same.grass.pooled = 3;
  same.farveg.occlusion.revision = 8;
  assert.equal(compareCaptureStats(fresh, same).equal, true);

  const resident = captureStatsFixture();
  resident.textureBytes = 2048;
  const resource = compareCaptureStats(fresh, resident);
  assert.equal(resource.equal, true);
  assert.equal(resource.warnings.length, 1);
  assert.equal(resource.warnings[0].path, "textureBytes");

  const changed = captureStatsFixture();
  changed.farveg.contentSignature = 457;
  const mismatch = compareCaptureStats(fresh, changed);
  assert.equal(mismatch.equal, false);
  assert.ok(mismatch.errors.some((d: { path: string }) => d.path === "farveg.contentSignature"));
  assert.equal(mismatch.signatures.farveg.match, false);

  const missing = captureStatsFixture() as ReturnType<typeof captureStatsFixture> & { assets: unknown };
  missing.assets = null;
  assert.ok(compareCaptureStats(fresh, missing).errors.some((d: { path: string }) => d.path === "assets"));
});

function bookmarkEntryFixture(id: string, signature = 123) {
  const stats = captureStatsFixture();
  stats.assets.contentSignature = signature;
  stats.farveg.contentSignature = signature + 10000;
  return { id, url: `http://127.0.0.1:5198/?hud=0&freeze=1&cam=${id},1,2,0,0&quality=high`, image: `${id}.png`, stats };
}

test("capture anomaly detection catches missing content and suspicious repeated signatures", () => {
  const index = {
    valid: true, renderer: "WebGPU", errors: [], reuse: { fallbacks: [] },
    bookmarks: [bookmarkEntryFixture("G1", 123), bookmarkEntryFixture("G2", 456)],
  };
  assert.deepEqual(detectRunAnomalies(index), []);

  const missing = bookmarkEntryFixture("G1");
  missing.stats.assets = null as never;
  assert.ok(detectRunAnomalies({ ...index, bookmarks: [missing] }).some((a: { code: string }) => a.code === "assets-missing"));

  const disabled = bookmarkEntryFixture("G1");
  disabled.url += "&noassets=1";
  disabled.stats.assets = null as never;
  assert.equal(detectRunAnomalies({ ...index, bookmarks: [disabled] }).some((a: { code: string }) => a.code === "assets-missing"), false);

  const repeated = {
    ...index,
    bookmarks: [bookmarkEntryFixture("G1", 999), bookmarkEntryFixture("G2", 999)],
  };
  assert.ok(detectRunAnomalies(repeated).some((a: { code: string, severity: string }) => a.code === "duplicate-assets-signature" && a.severity === "warning"));

  const empty = bookmarkEntryFixture("G1");
  empty.stats.triangles = 0;
  assert.ok(detectRunAnomalies({ ...index, bookmarks: [empty] }).some((a: { code: string }) => a.code === "empty-render"));
});

test("reuse comparison combines query, pixel and stats evidence", () => {
  const a = bookmarkEntryFixture("G1"), b = bookmarkEntryFixture("G1");
  const exactPixel = { comparable: true, exactEqual: true, differentPixels: 0, maxChannelDelta: 0, pixels: 100, bbox: null };
  const pass = evaluateReuseComparison({ id: "G1", freshEntry: a, reuseEntry: b, pixel: exactPixel, thresholds: { maxDifferentPixels: 0, maxChannelDelta: 0 } });
  assert.equal(pass.verdict, "pass");
  assert.equal(pass.errors.length, 0);

  const noisyPixel = { ...exactPixel, exactEqual: false, differentPixels: 2, maxChannelDelta: 8, bbox: { x: 1, y: 2, width: 1, height: 1 } };
  const fail = evaluateReuseComparison({ id: "G1", freshEntry: a, reuseEntry: b, pixel: noisyPixel, thresholds: { maxDifferentPixels: 1, maxChannelDelta: 4 } });
  assert.equal(fail.verdict, "fail");
  assert.ok(fail.errors.some((item: { code: string }) => item.code === "pixel-count-exceeded"));
  assert.ok(fail.errors.some((item: { code: string }) => item.code === "pixel-delta-exceeded"));

  b.url += "&noreflection=1";
  const queryMismatch = evaluateReuseComparison({ id: "G1", freshEntry: a, reuseEntry: b, pixel: exactPixel, thresholds: { maxDifferentPixels: 0, maxChannelDelta: 0 } });
  assert.ok(queryMismatch.errors.some((item: { code: string }) => item.code === "query-mismatch"));
});

test("ablation planner preserves repeated placement keys and rejects ineffective harness keys", () => {
  const base = queryFromInput("reflscatter=1&qaPlacement=tree_a,1,2,0,1&qaPlacement=fern_a,3,4,0,1");
  const patched = applyQueryPatch(base, {
    id: "more",
    set: { reflscatter: 0 },
    add: { qaPlacement: "tree_b,5,6,0,1" },
  });
  assert.equal(patched.reflscatter, "0");
  assert.deepEqual(patched.qaPlacement, ["tree_a,1,2,0,1", "fern_a,3,4,0,1", "tree_b,5,6,0,1"]);
  assert.throws(() => applyQueryPatch(base, { id: "bad", set: { cascades: ["1", "2"] } }), /repeated key cascades/);
  assert.throws(() => applyQueryPatch(base, { id: "bad", add: { cascades: "2" } }), /add is only valid for repeatable keys/);
  assert.throws(() => applyQueryPatch(base, { id: "bad", set: { quality: "low" } }), /owned by the capture harness/);

  const plan = planAblation({
    quality: "high",
    baseExtra: "qaPlacement=tree_a,1,2,0,1&qaPlacement=fern_a,3,4,0,1",
    variants: [
      { id: "baseline" },
      { id: "probe", add: { qaPlacement: "tree_b,5,6,0,1" } },
      { id: "noreflection", set: { noreflection: 1 } },
    ],
  });
  assert.equal(plan.baselineId, "baseline");
  assert.equal(plan.variants.length, 3);
  assert.equal(new URLSearchParams(plan.variants[1].extraString).getAll("qaPlacement").length, 3);
  assert.notEqual(plan.variants[0].canonicalKey, plan.variants[1].canonicalKey);
  assert.notEqual(plan.variants[0].canonicalKey, plan.variants[2].canonicalKey);
  assert.throws(() => planAblation({ variants: [{ id: "baseline" }, { id: "same-again" }] }), /same effective capture query/);
  assert.throws(() => planAblation({ baseExtra: "cascades=1&cascades=2", variants: [{ id: "baseline" }, { id: "x", set: { noreflection: 1 } }] }), /repeated key cascades/);

  const argv = captureArgvForVariant(plan.variants[1], "matrixrun", { only: "G1,G5", timeout: 90 });
  const extraAt = argv.indexOf("--extra") + 1;
  assert.ok(argv.includes("--reuse"));
  assert.ok(argv.includes("matrixrun-probe"));
  assert.equal(new URLSearchParams(argv[extraAt]).getAll("qaPlacement").length, 3);
});

test("loadtime module import scanner ignores strings/comments/import.meta and resolves Vite paths", () => {
  const source = `
    import "./side.js";
    import {
      alpha,
      beta
    } from "/src/alpha.ts?v=1";
    export * from "/node_modules/.vite/deps/chunk-ABC.js";
    const fake = "import 'fake.js'";
    const dynamic = import( './dyn.js' );
    import.meta.hot?.accept("not-a-module");
    // import 'commented.js'
    /* import './block-comment.js' */
    export const label = "export from \\"not-a-module-either.js\\"";
  `;
  assert.deepEqual(extractImportSpecifiers(source), [
    "./side.js",
    "/src/alpha.ts?v=1",
    "/node_modules/.vite/deps/chunk-ABC.js",
    "./dyn.js",
  ]);
  assert.equal(resolveModuleSpecifier("./side.js", "/src/main.ts"), "/src/side.js");
  assert.equal(resolveModuleSpecifier("../shared.ts", "/src/deep/module.ts"), "/src/shared.ts");
  assert.equal(resolveModuleSpecifier("/node_modules/.vite/deps/three.js?v=abc", "/src/main.ts"), "/node_modules/.vite/deps/three.js");
  assert.equal(resolveModuleSpecifier("three", "/src/main.ts"), null, "bare specifiers in untransformed source are not Vite URLs");
});

test("loadtime resource analysis classifies Vite, world, asset and texture traffic", () => {
  const origin = "http://127.0.0.1:5197";
  const raw = [
    { name: `${origin}/src/main.ts`, initiatorType: "script", startTime: 10, duration: 40, responseEnd: 50, transferSize: 1000, encodedBodySize: 900, decodedBodySize: 4000 },
    { name: `${origin}/node_modules/.vite/deps/three_webgpu.js?v=1`, initiatorType: "script", startTime: 55, duration: 240, responseEnd: 295, transferSize: 2000, encodedBodySize: 1800, decodedBodySize: 9000 },
    { name: `${origin}/slice.json`, initiatorType: "fetch", startTime: 70, duration: 30, responseEnd: 100, transferSize: 300, encodedBodySize: 250, decodedBodySize: 1000 },
    { name: `${origin}/terrain/0_0.r16`, initiatorType: "fetch", startTime: 100, duration: 500, responseEnd: 600, transferSize: 5000, encodedBodySize: 5000, decodedBodySize: 5000 },
    { name: `${origin}/assets/tree.glb`, initiatorType: "fetch", startTime: 100, duration: 600, responseEnd: 700, transferSize: 8000, encodedBodySize: 8000, decodedBodySize: 8000 },
    { name: `${origin}/ground/macro.webp`, initiatorType: "img", startTime: 20, duration: 300, responseEnd: 320, transferSize: 4000, encodedBodySize: 4000, decodedBodySize: 4000 },
  ];
  const entries = raw.map((entry) => normaliseResourceEntry(entry, origin));
  assert.deepEqual(entries.map((entry) => entry.class), ["vite-module", "vite-module", "world-data", "terrain-tile", "asset-glb", "texture"]);
  const analysis = analyseResources(entries, origin);
  assert.equal(analysis.count, 6);
  assert.equal(analysis.viteModules.count, 2);
  assert.equal(analysis.viteModules.lastEndMs, 295);
  assert.equal(analysis.byClass["terrain-tile"].count, 1);
  assert.equal(analysis.byClass["asset-glb"].lastEndMs, 700);
  assert.equal(analysis.lastEndMs, 700);
  assert.equal(analysis.latestByEnd[0].path, "/assets/tree.glb");
  assert.equal(analysis.slowestByDuration[0].path, "/assets/tree.glb");
});

test("loadtime temporal resource chain exposes serial waterfalls without claiming causality", () => {
  const origin = "http://127.0.0.1:5197";
  const timed = [
    ["/slice.json", 0, 100],
    ["/terrain/0_0.r16", 110, 300],
    ["/terrain/0_1.r16", 110, 290],
    ["/assets/tree.glb", 310, 700],
    ["/farveg/farveg.json", 705, 900],
    ["/late-not-in-milestone.glb", 901, 1200],
  ].map(([path, startTime, endTime]) => normaliseResourceEntry({
    name: `${origin}${path}`, initiatorType: "fetch", startTime, duration: endTime - startTime, responseEnd: endTime, transferSize: 1,
  }, origin));
  const chain = temporalResourceCriticalPath(timed, 900);
  assert.equal(chain.endMs, 900);
  assert.deepEqual(chain.chain.map((entry: { path: string }) => entry.path), ["/slice.json", "/terrain/0_0.r16", "/assets/tree.glb", "/farveg/farveg.json"]);
  assert.equal(chain.busyMs, 875);
  assert.match(chain.note, /not causal proof/);
  const empty = temporalResourceCriticalPath(timed, 50);
  assert.equal(empty.chain.length, 0);
});

test("loadtime Vite critical path follows the latest-ending static dependency branch", () => {
  const origin = "http://127.0.0.1:5197";
  const timed = [
    ["/src/main.ts", 0, 100],
    ["/src/fast.ts", 100, 250],
    ["/src/fast-child.ts", 250, 410],
    ["/src/slow.ts", 100, 700],
  ].map(([path, startTime, endTime]) => normaliseResourceEntry({
    name: `${origin}${path}`, initiatorType: "script", startTime, duration: endTime - startTime, responseEnd: endTime, transferSize: 1,
  }, origin));
  const graph = {
    entryKey: "/src/main.ts",
    truncated: false,
    nodes: [
      { key: "/src/main.ts", imports: ["/src/fast.ts", "/src/slow.ts"], error: null },
      { key: "/src/fast.ts", imports: ["/src/fast-child.ts"], error: null },
      { key: "/src/fast-child.ts", imports: [], error: null },
      { key: "/src/slow.ts", imports: [], error: null },
    ],
  };
  const analysis = analyseModuleGraph(graph, timed);
  assert.equal(analysis.criticalEndMs, 700);
  assert.deepEqual(analysis.criticalPath.map((node: { key: string }) => node.key), ["/src/main.ts", "/src/slow.ts"]);
  assert.equal(analysis.nodeCount, 4);
  assert.equal(analysis.unobservedNodeCount, 0);
});

test("loadtime long-task/CDP analysis separates main-thread work from unexplained waiting", () => {
  const longTasks = [
    { startTime: 10, duration: 100, name: "longtask" },
    { startTime: 200, duration: 40, name: "longtask" },
    { startTime: 500, duration: 100, name: "longtask" },
  ];
  const to550 = summariseLongTasks(longTasks, 550);
  assert.equal(to550.count, 3);
  assert.equal(to550.totalMs, 190, "the crossing task is clipped at the milestone");
  assert.equal(to550.maxMs, 100);
  const from100 = summariseLongTasks(longTasks, 550, 100);
  assert.equal(from100.totalMs, 100, "interval clipping includes the tail of the first task");

  const before = { TaskDuration: 1, ScriptDuration: 0.2, LayoutDuration: 0.1, RecalcStyleDuration: 0.05 };
  const after = { TaskDuration: 3.5, ScriptDuration: 1.1, LayoutDuration: 0.3, RecalcStyleDuration: 0.2 };
  assert.deepEqual(diffCdpMetrics(before, after), { taskMs: 2500, scriptMs: 900, layoutMs: 200, recalcStyleMs: 150, otherTaskMs: 1250 });
  const windowAnalysis = analyseMainThreadWindow({ beforeMetrics: before, afterMetrics: after, longTasks, milestonePageMs: 550, wallMs: 4000 });
  assert.equal(windowAnalysis.longTasks.totalMs, 190);
  assert.equal(windowAnalysis.cdp.taskMs, 2500);
  assert.equal(windowAnalysis.waitingOrNonMainThreadMs, 1500);
});

test("loadtime clock decomposition and aggregate summary are machine-comparable", () => {
  assert.equal(inferMainModuleStartMs(1300, 800), 500);
  const decomposition = decomposeVisibleTime({
    timeOriginAfterGotoStartMs: 12,
    inferredMainModuleStartMs: 500,
    visibleTotalMs: 800,
    statusHiddenWallMs: 1315,
  });
  assert.deepEqual(decomposition, {
    navigationToGotoMs: 12,
    preMainModuleMs: 500,
    inMainModuleVisibleTotalMs: 800,
    reconstructedMs: 1312,
    residualMs: 3,
  });
  const summary = summariseLoadRuns([
    { ok: true, wallMs: { statusHidden: 1000, ready: 2000, serverStartToStatusHidden: 1500, serverStartToReady: 2500 }, internalLoad: { visibleTotalMs: 700 }, pageMs: { inferredMainModuleStart: 250 }, mainThread: { toStatusHidden: { longTasks: { totalMs: 300 } } } },
    { ok: true, wallMs: { statusHidden: 1200, ready: 2400, serverStartToStatusHidden: 1700, serverStartToReady: 2900 }, internalLoad: { visibleTotalMs: 900 }, pageMs: { inferredMainModuleStart: 260 }, mainThread: { toStatusHidden: { longTasks: { totalMs: 400 } } } },
    { ok: false, wallMs: {}, internalLoad: {}, pageMs: {}, mainThread: {} },
  ]);
  assert.equal(summary.runs, 3);
  assert.equal(summary.successful, 2);
  assert.equal(summary.externalStatusHiddenMs.median, 1100);
  assert.equal(summary.internalVisibleTotalMs.median, 800);
  assert.equal(summary.preMainModuleMs.max, 260);
  assert.equal(summary.longTaskToVisibleMs.min, 300);
});

test("loadtime harness structurally measures milestones concurrently instead of awaiting page load", () => {
  const source = readFileSync(new URL("../../../tools/qa/loadtime.mjs", import.meta.url), "utf8");
  assert.match(source, /waitUntil:\s*"commit"/, "navigation returns control at commit rather than after the load event");
  assert.match(source, /hiddenObservationPromise[\s\S]*readyObservationPromise[\s\S]*Promise\.all/, "status.hidden and ready waiters are armed concurrently");
  assert.match(source, /performance\.timeOrigin/, "browser timestamps are aligned to external wall clock");
  assert.match(source, /statusHiddenSetAt/, "the injected probe hooks the synchronous hidden property setter");
  assert.match(source, /statusHiddenNextFrameAt/, "the probe keeps the later frame/visibility proxy separate");
  assert.match(source, /LOADTIME_SCHEMA/, "machine-readable schema marker is emitted");
});

test("bookmarks: 13 Spiegelsee views inside primary slice plus 3 Statue Valley views inside zones, references, sequences and routes", () => {
  const doc = JSON.parse(readFileSync(new URL("../../../world/bookmarks.json", import.meta.url), "utf8"));
  const slice = JSON.parse(readFileSync(new URL("../../../world/slice.json", import.meta.url), "utf8"));
  const b = slice.bounds;
  const allBounds = [b, ...(slice.zones ?? []).map((z: { bounds: typeof b }) => z.bounds)];
  assert.equal(doc.version, 1);
  assert.deepEqual(doc.bookmarks.map((m: { id: string }) => m.id), ["G1", "G2", "G3", "G4", "G5", "G6", "G7", "F1", "F2", "F3", "F4", "H1", "H2", "DG1", "DG2", "DG3"]);
  for (const m of doc.bookmarks) {
    if (m.id.startsWith("DG")) {
      assert.ok(allBounds.some((zb) => m.x >= zb.minX && m.x <= zb.maxX && m.z >= zb.minZ && m.z <= zb.maxZ), m.id);
      assert.ok(["walk", "fly"].includes(m.mode) && m.agl > 0 && Math.abs(m.pitch) <= 1.42 && m.fov >= 50 && m.fov <= 57, m.id);
    } else {
      assert.ok(m.x >= b.minX && m.x <= b.maxX && m.z >= b.minZ && m.z <= b.maxZ, m.id);
      assert.ok(["walk", "fly"].includes(m.mode) && m.agl > 0 && Math.abs(m.pitch) <= 1.42 && m.fov === 57, m.id);
    }
    assert.ok(Array.isArray(m.references) && m.focus.length > 10, m.id);
    for (const r of m.references) assert.ok(existsSync(new URL(`../../../${r}`, import.meta.url)), r);
  }
  const views = new Map(doc.bookmarks.map((m: { id: string }) => [m.id, m]));
  assert.ok(views.get("G2").pitch >= 0.10 && views.get("G2").pitch <= 0.18);
  const g4 = views.get("G4");
  assert.ok(Math.hypot(g4.x - 240, g4.z - 1520) >= 5.5 && Math.hypot(g4.x - 240, g4.z - 1520) <= 7);
  assert.deepEqual(doc.sequences.map((s: { id: string }) => s.id), ["walk", "fly"]);
  assert.deepEqual(doc.routes.map((s: { id: string }) => s.id), ["ground", "flight"]);
  for (const s of [...doc.sequences, ...doc.routes]) {
    const ts = s.keys.map((k: { t: number }) => k.t);
    assert.ok(ts.every((t: number, i: number) => i === 0 || t > ts[i - 1]), s.id);
    for (const k of s.keys) assert.ok(k.x >= b.minX && k.x <= b.maxX && k.z >= b.minZ && k.z <= b.maxZ && k.agl > 0, s.id);
  }
  for (const s of doc.sequences) assert.equal(s.keys.at(-1).t, s.seconds);
  for (const r of doc.routes) assert.ok(r.seconds >= 30 && r.seconds <= 45 && r.speed > 0, r.id);
});
