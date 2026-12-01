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
  evaluateFarScreeFan,
  evaluateGreenCapMask,
  evaluateMacroGroundBlend,
  evaluateMeadowMosaic,
  evaluateMeadowReliefGradient,
  evaluateMeadowReliefHeight,
  evaluateMeadowTintFade,
  evaluateMountainTint,
  evaluateNearCliffMask,
  evaluateNearScreeComposition,
  MEADOW_MOSAIC_TINTS,
  evaluatePathEdgeWarp,
  evaluateRockProjectionWeights,
  evaluateShoreEdgeHeightWarp,
  evaluateShoreLandWetDarken,
  evaluateShoreSubmergedEarthShare,
  evaluateShoreSubmergedSandShare,
  evaluateShoreSubmergedWetness,
  evaluateSlopeTanApprox,
  SHORE_SUBMERGED_SEDIMENT,
  SHORE_SUBMERGED_WET_FADE,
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

test("Phase 6 distant rock exposure is strictly slope-led: white chalk cliffs on steep faces, lush green caps on high plateaus", () => {
  const slopeDeg = (degrees: number) => 1 - Math.cos(degrees * Math.PI / 180);

  for (const macroHint of [0, 0.5, 1]) {
    assert.equal(evaluateFarRockMask(220, slopeDeg(8), macroHint), 0);
    assert.equal(evaluateFarRockMask(220, slopeDeg(30), macroHint), 0);
  }

  // Flat/gentle plateau tops stay 100% green caps even at 550..700 m tableland heights (ref_17/20/22).
  for (const h of [350, 460, 580, 700]) {
    assert.equal(evaluateFarRockMask(h, slopeDeg(8), 0.5), 0, `flat plateau at ${h}m stays green`);
    assert.equal(evaluateFarRockMask(h, slopeDeg(16), 0.5), 0, `tableland cap at ${h}m stays green`);
    assert.equal(evaluateFarRockMask(h, slopeDeg(24), 0.5), 0, `gentle shoulder at ${h}m stays green`);
    assert.ok(evaluateGreenCapMask(h, slopeDeg(10), 0) > 0.9, `green cap boost active at ${h}m`);
  }
  assert.equal(evaluateGreenCapMask(210, slopeDeg(8), 0), 0, "lowland meadows untouched by plateau cap boost");
  assert.equal(evaluateGreenCapMask(500, slopeDeg(50), 1), 0, "sheer cliff walls get zero green cap boost");

  // Steep escarpment walls expose white chalk cleanly; macro hints only modulate onset.
  const low38MacroLow = evaluateFarRockMask(220, slopeDeg(38), 0);
  const low38MacroHigh = evaluateFarRockMask(220, slopeDeg(38), 1);
  assert.ok(low38MacroHigh > low38MacroLow);
  assert.ok(low38MacroHigh - low38MacroLow <= 0.20);
  assert.ok(evaluateFarRockMask(220, slopeDeg(38), 0.5) > 0.35);
  assert.ok(evaluateFarRockMask(220, slopeDeg(45), 0.5) > 0.95);
  assert.ok(evaluateFarRockMask(220, slopeDeg(50), 0.5) > 0.99);

  // High mountain escarpments & MFD gullies soften onset to ~27..36 deg while protecting <25 deg caps.
  assert.equal(evaluateFarRockMask(240, slopeDeg(32), 0.5), 0);
  assert.ok(evaluateFarRockMask(500, slopeDeg(33), 0.5) > 0.55);
  assert.ok(evaluateFarRockMask(500, slopeDeg(38), 0.5) > 0.95);
  assert.ok(evaluateFarRockMask(420, slopeDeg(32), 0.5, 1) > evaluateFarRockMask(420, slopeDeg(32), 0.5, 0));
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

test("dark wet shore sediment fades under the first half metre of water instead of painting the shallow bed", () => {
  assert.equal(evaluateShoreSubmergedWetness(0.2), 1, "trockenes Ufer oberhalb der Wasserlinie unverändert");
  assert.equal(evaluateShoreSubmergedWetness(0), 1, "Meniskus bleibt voll nass");
  assert.equal(evaluateShoreSubmergedWetness(-SHORE_SUBMERGED_WET_FADE.fullUntilDepthM), 1);
  assert.equal(evaluateShoreSubmergedWetness(-SHORE_SUBMERGED_WET_FADE.floorAfterDepthM), SHORE_SUBMERGED_WET_FADE.floor);
  assert.equal(evaluateShoreSubmergedWetness(-2), SHORE_SUBMERGED_WET_FADE.floor);
  const mid = evaluateShoreSubmergedWetness(-0.30);
  assert.ok(mid > SHORE_SUBMERGED_WET_FADE.floor && mid < 1, `weicher Übergang: ${mid}`);
  assert.ok(evaluateShoreSubmergedWetness(-0.45) < evaluateShoreSubmergedWetness(-0.15), "monoton mit Wassertiefe");
  assert.equal(evaluateShoreSubmergedSandShare(-0.30) + mid, 1, "die erste Flachwasserstufe bleibt helles Sediment");
  assert.ok(Math.abs(evaluateShoreSubmergedSandShare(-2) - (1 - SHORE_SUBMERGED_WET_FADE.floor) * SHORE_SUBMERGED_SEDIMENT.sandFloor) < 1e-9);
  assert.ok(evaluateShoreSubmergedSandShare(-1.2) < evaluateShoreSubmergedSandShare(-0.5) * 0.45, "helles Sediment bleibt auf die Flachwasser-Schelfkante begrenzt");
  assert.ok(evaluateShoreSubmergedEarthShare(-0.25) < 0.05, "kein dunkler Erdboden direkt unter dem Meniskus");
  assert.ok(evaluateShoreSubmergedEarthShare(-2) > 0.65, "tieferer Seeboden geht in organisches Sediment über");
  assert.ok(Math.abs(evaluateShoreSubmergedWetness(-2) + evaluateShoreSubmergedSandShare(-2) + evaluateShoreSubmergedEarthShare(-2) - 1) < 1e-9, "Sedimentanteile bleiben partitioniert");
  assert.ok(SHORE_SUBMERGED_WET_FADE.floor > 0 && SHORE_SUBMERGED_WET_FADE.floor < 0.3, "kein harter Binärübergang am tiefen Ende");
});

test("slope-aware rock projection keeps fall-line texel stretch bounded with only two projections", () => {
  const rad = (deg: number) => deg * Math.PI / 180;
  const facing = (slopeDeg: number, azimuthDeg: number) => {
    const h = Math.sin(rad(slopeDeg));
    return [h * Math.cos(rad(azimuthDeg)), Math.cos(rad(slopeDeg)), h * Math.sin(rad(azimuthDeg))] as const;
  };
  for (const az of [0, 20, 45, 70, 90, 135]) {
    for (let slope = 2; slope <= 90; slope += 2) {
      for (const noise of [0, 0.5, 1]) {
        const [nx, ny, nz] = facing(slope, az);
        const w = evaluateRockProjectionWeights(nx, ny, nz, noise, noise);
        assert.ok(Math.abs(w.x + w.y + w.z - 1) < 1e-9);
        assert.ok([w.x, w.y, w.z].filter((v) => v > 1e-9).length <= 2);
        // Fall-line stretch: walls see the slope at sin(slope), the top projection at cos(slope).
        const stretch = w.y / Math.cos(rad(slope)) + (w.x + w.z) / Math.max(Math.sin(rad(slope)), 1e-3);
        if (slope >= 4) assert.ok(stretch < 1.5, `stretch ${stretch} at ${slope} deg / az ${az}`);
      }
    }
  }
  const [mx, my, mz] = facing(25, 0);
  assert.equal(evaluateRockProjectionWeights(mx, my, mz).y, 1);
  assert.ok(1 / Math.sin(rad(25)) > 2.3); // old wall-only projection on the same F3/F4 cap slope
  const [vx, vy, vz] = facing(85, 0);
  assert.equal(evaluateRockProjectionWeights(vx, vy, vz).y, 0);
  assert.ok(evaluateRockProjectionWeights(vx, vy, vz).x > 0.99);
  // Near cliffs (< 120 m) keep the exact old X/Z wall blend: no top share, no slot switch.
  for (const slope of [20, 45, 70]) {
    const [nx, ny, nz] = facing(slope, 30);
    assert.equal(evaluateRockProjectionWeights(nx, ny, nz, 0.5, 0.5, 100).y, 0);
  }
});

test("rock projection weights stay continuous across biplanar slot swaps", () => {
  // Two-sample (biplanar) blends have one unavoidable pinch where X, Z and top weigh 1/3 each:
  // a diagonal spur exactly at the projection-transition slope. Everywhere else weights are continuous.
  const bad: [number, number][] = [];
  let samples = 0;
  for (let az = 0; az <= 90; az += 0.5) {
    for (let slope = 30; slope <= 65; slope += 0.25) {
      const n = (s: number, a: number) => {
        const h = Math.sin(s * Math.PI / 180);
        return evaluateRockProjectionWeights(h * Math.cos(a * Math.PI / 180), Math.cos(s * Math.PI / 180), h * Math.sin(a * Math.PI / 180));
      };
      const a = n(slope, az);
      for (const b of [n(slope + 0.25, az), n(slope, az + 0.5)]) {
        samples++;
        if (Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y), Math.abs(a.z - b.z)) > 0.2) bad.push([slope, az]);
      }
    }
  }
  assert.ok(bad.length / samples < 0.004, `${bad.length} jumps`);
  for (const [slope, az] of bad) assert.ok(Math.abs(az - 45) < 6 && slope > 44 && slope < 54, `jump at ${slope}/${az}`);
});

test("meadow mosaic splits open meadow into exclusive, crisp ground families with a neutral band", () => {
  const counts = { dry: 0, lush: 0, moss: 0, flower: 0, soil: 0, base: 0 };
  let n = 0;
  for (let a = 0.15; a <= 0.85; a += 0.02) {
    for (let b = 0.15; b <= 0.85; b += 0.02) {
      for (const [m18, sm] of [[0.3, 0.4], [0.5, 0.5], [0.7, 0.6], [0.85, 0.8]]) {
        const f = evaluateMeadowMosaic(a, b, m18, sm);
        const sum = f.dry + f.lush + f.moss + f.flower + f.soil;
        assert.ok(sum <= 1 + 1e-9, `families overlap at ${a},${b}`);
        for (const v of Object.values(f)) assert.ok(v >= 0 && v <= 1);
        const top = (Object.entries(f) as [keyof typeof counts, number][]).find(([, v]) => v > 0.5)?.[0] ?? "base";
        counts[top]++;
        n++;
      }
    }
  }
  // Every family is present, base grass keeps a real share; no family swallows the meadow.
  for (const [k, c] of Object.entries(counts)) {
    assert.ok(c / n > 0.01, `${k} missing`);
    assert.ok(c / n < 0.5, `${k} dominates`);
  }
  // Crisp: across the hi threshold the dry family goes 0 -> 1 within one 0.055 noise step (~4 m).
  assert.ok(evaluateMeadowMosaic(0.575, 0.7, 0.5, 0.5).dry < 0.01);
  assert.ok(evaluateMeadowMosaic(0.64, 0.7, 0.5, 0.5).dry > 0.99);
  // Moisture (hollow/north/damp) tilts high-B patches from dry/moss towards flower/lush, never creates new area.
  const dryFlat = evaluateMeadowMosaic(0.7, 0.53, 0.5, 0.5, 0);
  const dryHollow = evaluateMeadowMosaic(0.7, 0.53, 0.5, 0.5, 1);
  assert.ok(dryHollow.dry < dryFlat.dry);
  assert.ok(Math.abs(dryHollow.dry + dryHollow.flower - dryFlat.dry - dryFlat.flower) < 1e-9);
  assert.ok(evaluateMeadowMosaic(0.3, 0.53, 0.5, 0.5, 1).lush > evaluateMeadowMosaic(0.3, 0.53, 0.5, 0.5, 0).lush);
});

test("meadow mosaic tints are distinct hue/value families and stay out of close and far views", () => {
  const grass = [0.143, 0.158, 0.059]; // linear grass_green-ish olive
  const hue = (c: readonly number[]) => {
    const [r, g, b] = c; const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
    const h = mx === r ? ((g - b) / d) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
    return (h * 60 + 360) % 360;
  };
  const tinted = Object.fromEntries(Object.entries(MEADOW_MOSAIC_TINTS).map(([k, t]) => [k, grass.map((v, i) => v * t[i])]));
  const luma = (c: number[]) => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
  assert.ok(luma(tinted.lush) < luma(grass) * 0.88, "clover-dark lush is clearly darker");
  assert.ok(hue(tinted.lush) > hue(grass) + 2, "lush is cooler/greener");
  assert.ok(hue(tinted.dry) < hue(grass) - 2, "dry is warmer/straw");
  assert.ok(luma(tinted.moss) < luma(grass) && hue(tinted.moss) < hue(tinted.lush));
  for (const t of Object.values(MEADOW_MOSAIC_TINTS)) for (const v of t) assert.ok(v > 0.6 && v < 1.15, "no garish multipliers");
  assert.equal(evaluateMeadowTintFade(10), 0);
  assert.equal(evaluateMeadowTintFade(60), 1);
  assert.equal(evaluateMeadowTintFade(400), 1);
  assert.equal(evaluateMeadowTintFade(950), 0);
});

test("midfield meadow relief is an analytic, bounded 14-37 m undulation that stays out of close and far views", () => {
  let maxSlope = 0, sumX = 0, sumZ = 0;
  for (let x = -200; x <= 200; x += 3.7) {
    for (let z = -200; z <= 200; z += 4.1) {
      const m55 = 0.5 + 0.3 * Math.sin(x * 0.01), mos = 0.5 + 0.3 * Math.cos(z * 0.012);
      const [gx, gz] = evaluateMeadowReliefGradient(x, z, m55, mos, 100);
      maxSlope = Math.max(maxSlope, Math.hypot(gx, gz));
      sumX += gx * gx; sumZ += gz * gz;
    }
  }
  assert.ok(maxSlope < 0.35, `max tilt ${maxSlope}`);
  assert.ok(maxSlope > 0.12, "visible light/dark rhythm");
  assert.ok(Math.min(sumX, sumZ) / Math.max(sumX, sumZ) > 0.35, "no single-axis corduroy");
  // Gradient is the true derivative of the mirrored height (consistent shading for fixed phase noise).
  const e = 0.01;
  for (const [x, z] of [[3, 7], [41, -12], [-88, 130]]) {
    const [gx, gz] = evaluateMeadowReliefGradient(x, z, 0.4, 0.6, 100);
    const fx = (evaluateMeadowReliefHeight(x + e, z, 0.4, 0.6) - evaluateMeadowReliefHeight(x - e, z, 0.4, 0.6)) / (2 * e);
    const fz = (evaluateMeadowReliefHeight(x, z + e, 0.4, 0.6) - evaluateMeadowReliefHeight(x, z - e, 0.4, 0.6)) / (2 * e);
    assert.ok(Math.abs(gx - fx) < 1e-5 && Math.abs(gz - fz) < 1e-5);
  }
  for (const d of [0, 8, 12]) assert.deepEqual(evaluateMeadowReliefGradient(5, 9, 0.5, 0.5, d).map(Math.abs), [0, 0]);
  assert.deepEqual(evaluateMeadowReliefGradient(5, 9, 0.5, 0.5, 600).map(Math.abs), [0, 0]);
  // The finest octave is gone by 220 m: beyond that only the 23/37 m waves remain.
  const far = evaluateMeadowReliefGradient(5, 9, 0.5, 0.5, 250);
  assert.ok(Number.isFinite(far[0]) && Math.hypot(...far) < 0.35);
});

test("distant mountain tint is identity up close and gives bright neutral chalk sun faces, cool slate shadows, ridges and gullies", () => {
  const base = { aspect: 0, macroAo: 0.72, rock: 1 };
  for (const d of [0, 60, 180]) {
    for (const aspect of [-0.5, 0.5]) for (const macroAo of [0.3, 0.95]) {
      assert.deepEqual(evaluateMountainTint({ aspect, macroAo, rock: 1, distanceM: d, lichen: 1, ochre: 1 }), [1, 1, 1]);
    }
  }
  const sun = evaluateMountainTint({ ...base, aspect: 0.5, distanceM: 1500 });
  const shade = evaluateMountainTint({ ...base, aspect: -0.5, distanceM: 1500 });
  assert.ok(sun[0] >= sun[2] && sun[0] / sun[2] < 1.08, "sun-facing chalk stays crisp neutral-ivory without yellow sand cast");
  assert.ok(shade[2] > shade[1] && shade[1] > shade[0], "shaded chalk cliff pulls cool sky-slate blue");
  const ridge = evaluateMountainTint({ ...base, macroAo: 0.95, distanceM: 1500 });
  const gully = evaluateMountainTint({ ...base, macroAo: 0.40, distanceM: 1500 });
  const lum = (c: number[]) => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
  const mid = evaluateMountainTint({ ...base, distanceM: 1500 });
  assert.ok(lum(ridge) > lum(mid) * 1.04 && lum(gully) < lum(mid) * 0.9);
  assert.ok(gully[2] > gully[0], "gullies shade cool slate instead of muddy warm brown");
  // Vegetated far slopes only get a reduced aspect share, no ridge highlight or rock weathering.
  const veg = evaluateMountainTint({ aspect: 0.5, macroAo: 0.95, rock: 0, distanceM: 1500, lichen: 1, ochre: 1 });
  assert.ok(Math.abs(veg[0] - 1) < Math.abs(sun[0] - 1) * 0.5);
  for (const c of [sun, shade, ridge, gully, veg]) for (const v of c) assert.ok(v > 0.6 && v < 1.25);
});

test("far scree fans sit at moderate-slope rock feet, never on flat lowland or on the cliff itself", () => {
  assert.ok(evaluateFarScreeFan(0.12, 0.05, 0.5, 0.5, 1) > 0.3);
  assert.equal(evaluateFarScreeFan(0.02, 0.0, 0.5, 0.5, 1), 0, "flat ground");
  assert.equal(evaluateFarScreeFan(0.12, 0.05, 0.02, 0.5, 1), 0, "no rock nearby");
  assert.equal(evaluateFarScreeFan(0.30, 0.9, 0.8, 0.5, 1), 0, "the exposed cliff keeps its rock material");
  assert.equal(evaluateFarScreeFan(0.32, 0.02, 0.8, 0.5, 1), 0, "upper slope cutoff also protects aliased curtain faces");
  assert.equal(evaluateFarScreeFan(0.12, 0.05, 0.5, 0.5, 0), 0, "near views keep the authored screeBand");
  assert.ok(evaluateFarScreeFan(0.12, 0.05, 0.5, 0.40, 1) > evaluateFarScreeFan(0.12, 0.05, 0.5, 0.85, 1), "gully-led");
  for (let s = 0; s <= 0.5; s += 0.05) assert.ok(evaluateFarScreeFan(s, 0, 1, 0.3, 1) <= 0.38 + 1e-12);
});

test("near cliff noise cannot create chalk downhill of the geological cliff slope", () => {
  assert.equal(evaluateNearCliffMask(0.20, 1, 1, 1), 0, "F4 fan slope stays scree even with maximum positive breakup");
  assert.ok(evaluateNearCliffMask(0.25, 1, 1, 1) > evaluateNearCliffMask(0.25, 0.5, 0.5, 0.5), "positive breakup still roughens true cliff interiors");
  assert.ok(evaluateNearCliffMask(0.25, 0, 0, 0) < evaluateNearCliffMask(0.25, 0.5, 0.5, 0.5), "negative breakup erodes cliff edges");
  assert.ok(evaluateNearCliffMask(0.29, 0.5, 0.5, 0.5) > 0.5, "genuinely steep terrain remains chalk");
});

test("near scree composition keeps close detail but resolves midfield fans into darker soil matrix", () => {
  const near = evaluateNearScreeComposition(30), far = evaluateNearScreeComposition(160);
  assert.ok(Math.abs(near.vegetationLoss - 0.55) < 1e-6 && Math.abs(near.gravel - 0.42) < 1e-6);
  assert.ok(far.gravel < 0.25 && far.soil < near.soil && far.vegetationLoss < near.vegetationLoss);
  assert.ok(far.detailFade > 0.99);
});

test("scree and near-cliff QA isolation switches are narrow and do not affect authored assets", () => {
  const source = readFileSync(new URL("../src/ground-material.ts", import.meta.url), "utf8");
  assert.match(source, /nofarscree/);
  assert.match(source, /nonearscree/);
  assert.match(source, /nonearcliff/);
  assert.match(source, /const farScree = farScreeEnabled \? farScreeBase : float\(0\)/);
  assert.match(source, /const screeBand = nearScreeEnabled \? screeBandBase : float\(0\)/);
  assert.match(source, /debugDetail === "geology"/);
});
