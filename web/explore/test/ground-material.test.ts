import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { DoubleSide } from "three/webgpu";
import { selectWater, type Hydrology } from "../src/hydrology.ts";
import { surfaceData } from "../src/surface-data.ts";

const hooks = registerHooks({
  load(url, context, nextLoad) {
    if (!url.endsWith(".json?raw")) return nextLoad(url, context);
    const raw = readFileSync(new URL(url.replace(/\?raw$/, "")), "utf8");
    return { format: "module", shortCircuit: true, source: `export default ${JSON.stringify(raw)};` };
  },
});
const {
  evaluateDistantCliffCalm,
  evaluateEdgeBreak,
  evaluateFarRockMask,
  evaluateMacroGroundBlend,
  evaluatePathEdgeWarp,
  evaluateShoreEdgeHeightWarp,
  evaluateShoreLandWetDarken,
  evaluateSlopeTanApprox,
  evaluateWallStrataWarp,
  PATH_INFLUENCE_M,
  terrainMaterial,
  terrainReflectionMaterial,
  waitForGroundTextures,
} = await import("../src/ground-material.ts");
const { waitForWaterTextures, waterMaterial } = await import("../src/water.ts");
hooks.deregister();

test("ground and water preloading resolve cleanly in Node without browser DOM/fetch", async () => {
  await Promise.all([waitForGroundTextures(50), waitForWaterTextures(50)]);
  const terrainMat = terrainMaterial();
  assert.ok(terrainMat.colorNode);
  assert.ok(terrainMat.normalNode);
  assert.ok(terrainMat.roughnessNode);
  terrainMat.dispose();
  const reflMat = terrainReflectionMaterial();
  assert.ok(reflMat.colorNode);
  reflMat.dispose();
});

test("Phase 2 terrain(surface) and transparent Beer-Lambert water material construct cleanly", async () => {
  const bounds = { minX: 0, minZ: 0, maxX: 16, maxZ: 16 };
  const slice = {
    bounds,
    centre: { x: 8, z: 8 },
    paths: [{ width: 3, polyline: [[0, 8], [16, 8]] as [number, number][] }],
    spawn: { fly: { x: 8, z: 8, yaw: 0 }, walk: { x: 8, z: 8, yaw: 0 } },
  };
  const hydrology: Hydrology = {
    lakes: [{ name: "Lake", water_y: 10, outline: [[2, 2], [14, 2], [14, 14], [2, 14]] }],
    rivers: [],
  };
  const region = selectWater(hydrology, bounds);
  const terrain = { preloadHeights: async () => {}, fullHeightAt: () => 8 };
  const surface = await surfaceData(region, slice, terrain as never);

  const ground = terrainMaterial(surface);
  assert.ok(ground.colorNode);
  assert.ok(ground.normalNode);
  assert.ok(ground.roughnessNode);
  ground.dispose();

  const water = waterMaterial(surface);
  assert.equal(water.transparent, true);
  assert.equal(water.depthWrite, false);
  assert.equal(water.side, DoubleSide);
  assert.ok(water.maskNode);
  assert.ok(water.opacityNode);
  assert.ok(water.normalNode);
  assert.ok(water.colorNode);
  assert.ok(water.emissiveNode);
  water.dispose();
  surface.map.dispose();
});

test("Phase 6 distant rock exposure is slope/height-led and macro weights only modulate it", () => {
  const slopeDeg = (degrees: number) => 1 - Math.cos(degrees * Math.PI / 180);

  for (const macroHint of [0, 0.5, 1]) {
    assert.equal(evaluateFarRockMask(220, slopeDeg(8), macroHint), 0);
    assert.equal(evaluateFarRockMask(220, slopeDeg(30), macroHint), 0);
  }

  const low45MacroLow = evaluateFarRockMask(220, slopeDeg(45), 0);
  const low45MacroHigh = evaluateFarRockMask(220, slopeDeg(45), 1);
  assert.ok(low45MacroHigh > low45MacroLow);
  assert.ok(low45MacroHigh - low45MacroLow <= 0.30);
  assert.ok(evaluateFarRockMask(220, slopeDeg(40), 0.5) < 0.12);
  assert.ok(evaluateFarRockMask(220, slopeDeg(45), 0.5) > 0.55);
  assert.ok(evaluateFarRockMask(220, slopeDeg(50), 0.5) > 0.95);

  assert.equal(evaluateFarRockMask(240, slopeDeg(20), 0.5), 0);
  assert.ok(evaluateFarRockMask(390, slopeDeg(20), 0.5) > 0.24);
  const highCap = evaluateFarRockMask(460, slopeDeg(8), 0.5);
  assert.ok(highCap > 0.35);
  assert.ok(highCap < 0.75);
  assert.ok(evaluateFarRockMask(415, slopeDeg(8), 0.5, 1) > evaluateFarRockMask(415, slopeDeg(8), 0.5, 0));
});

test("Phase 6 strata warp follows signed terrain relief and stays bounded relative to tile scale", () => {
  assert.equal(evaluateWallStrataWarp(64, 1, 0, 0, 0.5), 0);
  assert.ok(evaluateWallStrataWarp(64, 1, 2, 0, 0.5) > 0);
  assert.ok(evaluateWallStrataWarp(64, 1, -2, 0, 0.5) < 0);

  const steepNeutral = evaluateWallStrataWarp(64, 1, 0, 0.3, 0.5);
  assert.ok(Math.abs(steepNeutral - 2.304) < 1e-9);
  const foldedHigh = evaluateWallStrataWarp(64, 1, 0, 0.3, 1);
  assert.ok(Math.abs((foldedHigh - steepNeutral) - 5.12) < 1e-9);

  const maxMacroWarp = Math.abs(evaluateWallStrataWarp(64, 1, 3.5, 1, 1));
  const maxFineWarp = Math.abs(evaluateWallStrataWarp(9.5, 0.45, 3.5, 1, 1));
  assert.ok(maxMacroWarp < 16.0);
  assert.ok(maxFineWarp < 2.25);
});

test("Phase 6 distant stripe calming leaves G7/F4 untouched and reaches full strength only in far views", () => {
  assert.equal(evaluateDistantCliffCalm(80), 0);
  assert.equal(evaluateDistantCliffCalm(220), 0);
  const mid = evaluateDistantCliffCalm(600);
  assert.ok(mid > 0.25);
  assert.ok(mid < 0.75);
  assert.equal(evaluateDistantCliffCalm(950), 1);
  assert.equal(evaluateDistantCliffCalm(1400), 1);
});

test("Phase 6 macro ground colour stays out of close views and carries distant lowland vegetation", () => {
  assert.equal(evaluateMacroGroundBlend(80, 220), 0);
  assert.equal(evaluateMacroGroundBlend(260, 220), 0);
  const mid = evaluateMacroGroundBlend(700, 220);
  assert.ok(mid > 0.18);
  assert.ok(mid < 0.55);
  assert.equal(evaluateMacroGroundBlend(1050, 220), 0.68);
  assert.ok(evaluateMacroGroundBlend(1250, 420) > evaluateMacroGroundBlend(1250, 220));
  assert.ok(evaluateMacroGroundBlend(2400, 700) <= 0.9);
});

test("path segment culling pad covers the full shoulder reach plus edge jitter", () => {
  const shoulderReachM = 3.0; // pathShoulder = smoothstep(3.0, -0.25, noisyPathDist)
  const jitterM = 0.5 * 0.70 + 0.5 * 0.52; // |pathJitter| max
  const edgeWarpM = 0.45; // organic edge warp budget
  assert.ok(PATH_INFLUENCE_M > shoulderReachM + jitterM + edgeWarpM);
});

test("organic shore/path edge break shifts thresholds by bounded horizontal metres", () => {
  let maxBreak = 0;
  for (const n of [0, 0.15, 0.5, 0.85, 1]) for (const g of [0, 0.5, 1]) for (const r of [0, 0.5, 1]) {
    maxBreak = Math.max(maxBreak, Math.abs(evaluateEdgeBreak(n, g, r)));
  }
  assert.equal(maxBreak, 1);
  assert.equal(evaluateEdgeBreak(0.5, 0.5, 0.5), 0);
  assert.ok(Math.abs(evaluateEdgeBreak(0.75, 0.6, 0.7)) > 0.4); // typical noise visibly moves the edge
  for (const [dx, dz] of [[0.1, 0], [0.1, 0.1], [0.05, 0.2], [0.3, 0.12]]) {
    const tan = evaluateSlopeTanApprox(dx, dz);
    assert.ok(Math.abs(tan / Math.hypot(dx, dz) - 1) < 0.05);
  }

  for (const tan of [0.005, 0.05, 0.2, 0.35, 0.8, 3]) {
    for (const e of [-1, -0.4, 0.4, 1]) {
      const dh = evaluateShoreEdgeHeightWarp(e, tan);
      assert.ok(Math.abs(dh / tan) <= 1.2 + 1e-9, `horizontal shift ${dh / tan} m at tan ${tan}`);
      assert.ok(Math.abs(dh) <= 0.42 + 1e-9);
    }
  }

  // Path: no shift across narrow trail centres (1.8 m trail => -0.9 m), full +-0.45 m at and beyond the edge.
  assert.equal(evaluatePathEdgeWarp(1, -0.9), 0);
  assert.equal(evaluatePathEdgeWarp(-1, 0.4), -0.45);
  for (let d = -1.5; d <= 1.5; d += 0.01) {
    for (const e of [-1, 1]) {
      const next = d + 0.01;
      assert.ok(next + evaluatePathEdgeWarp(e, next) >= d + evaluatePathEdgeWarp(e, d) - 1e-9, "warped path distance stays monotonic");
    }
  }
});

test("land-side shore darkening is subtle, bounded and never spreads over flat dry beaches", () => {
  for (const tan of [0.01, 0.1, 0.35]) {
    for (const e of [-1, 0, 1]) {
      for (let h = -1; h <= 2; h += 0.01) {
        const d = evaluateShoreLandWetDarken(h, tan, 0.5, e);
        assert.ok(d >= 0 && d <= 0.1 + 1e-12);
      }
    }
  }
  assert.ok(evaluateShoreLandWetDarken(0.02, 0.15, 0.5) > 0.08);
  assert.equal(evaluateShoreLandWetDarken(-0.5, 0.15, 0.5), 0); // underwater keeps its own Beer-Lambert darkening
  // Darkening ends within ~3.2 m (+1.2 m edge break) horizontally on any slope
  for (const tan of [0.05, 0.15, 0.3]) assert.equal(evaluateShoreLandWetDarken(tan * 4.4 + 1e-6, tan, 1, -1), 0);
  assert.equal(evaluateShoreLandWetDarken(0.147, 0.02, 1, -1), 0); // gate_white_a dry sand
  assert.equal(evaluateShoreLandWetDarken(0.05, 0.2, 0.5, 0, 0), 0); // inland water guard
});
