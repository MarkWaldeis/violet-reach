import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { aerialLODDistances, assetRenderOptions, chunkVisible, instanceLOD, instanceLODDistanceFactor, instanceTint, lodDistances, spatialChunks, vegetationInstanceShape } from "../src/instance-lod.ts";
import { contactBand, contactBandCurve, contactBandHeight, contactBandMask, contactBaseFade, heroReflectionLOD, isReflectedHeroAsset, medianLocalEmbed, shadowProxyLOD, simplifiedReflectionLOD } from "../src/instance-assets.ts";

test("asset rendering overrides preserve defaults and validate finite distance, quality and shadow limits", () => {
  assert.deepEqual(assetRenderOptions(2), { maxDistance: 80, lodScale: 1, lodRatio: 3, aerialLODScale: 1, tintVariation: 0, shadowLODs: 2, maxLOD: Number.MAX_SAFE_INTEGER });
  assert.deepEqual(assetRenderOptions(2, { maxDistance: 100 }, { maxDistance: 30, lodScale: 0.5, shadowLODs: 1, maxLOD: 1 }), { maxDistance: 100, lodScale: 0.5, lodRatio: 3, aerialLODScale: 1, tintVariation: 0, shadowLODs: 1, maxLOD: 1 });
  for (const options of [{ maxDistance: 0 }, { maxDistance: Infinity }, { lodScale: -1 }, { lodScale: NaN }, { shadowLODs: 1.5 }, { shadowLODs: -1 }, { maxLOD: -1 }, { maxLOD: 1.5 }, { maxLOD: Infinity }]) {
    assert.throws(() => assetRenderOptions(2, {}, options), /Invalid asset/);
  }
  assert.throws(() => assetRenderOptions(0), /Invalid asset/);
  assert.equal(assetRenderOptions(2, { maxLOD: 0 }, { maxLOD: 1 }).maxLOD, 0);
  const a = assetRenderOptions(2, {}, { maxDistance: 60, lodScale: 0.5 });
  const full = lodDistances(2, 3, 900, 57, 60), reduced = lodDistances(2 * a.lodScale, 3, 900, 57, a.maxDistance);
  assert.equal(reduced[0], full[0] / 2);
  assert.equal(reduced[2], 60);
  for (const options of [{ lodRatio: 0.5 }, { lodRatio: NaN }, { tintVariation: -0.1 }, { tintVariation: 1.1 }, { tintVariation: Infinity }]) assert.throws(() => assetRenderOptions(2, {}, options), /Invalid asset/);
  assert.equal(assetRenderOptions(2, { lodRatio: 12, tintVariation: 0.1 }, { lodRatio: 8 }).lodRatio, 12);
  const wide = lodDistances(2, 3, 900, 57, 600, 12), regular = lodDistances(2, 3, 900, 57, 600);
  assert.equal(wide[0], regular[0]);
  assert.equal(wide[1], regular[1] * 4);
  assert.equal(wide[2], 600);
  assert.equal(assetRenderOptions(2, { aerialLODScale: 1.5 }, { aerialLODScale: 2 }).aerialLODScale, 1.5);
  for (const aerialLODScale of [0, -1, NaN, Infinity]) assert.throws(() => assetRenderOptions(2, {}, { aerialLODScale }), /Invalid asset/);
});

test("aerial canopy quality preserves close LOD, ground views and culling distance", () => {
  const d = [10, 100, 1000];
  assert.deepEqual(aerialLODDistances(d, 160), d);
  for (const height of [-5, 0, 40]) assert.deepEqual(aerialLODDistances(d, height, 2), d);
  assert.deepEqual(aerialLODDistances(d, 90, 2), [10, 150, 1000]);
  assert.deepEqual(aerialLODDistances(d, 160, 2), [10, 200, 1000]);
  assert.deepEqual(aerialLODDistances([10, 900, 1000], 160, 2), [10, 1000, 1000]);
  assert.deepEqual(aerialLODDistances(d, 160, 0.01), [10, 10, 1000]);
  assert.deepEqual(aerialLODDistances([], 160, 2), []);
  assert.deepEqual(aerialLODDistances([100], 160, 2), [100]);
  assert.deepEqual(d, [10, 100, 1000]);
  for (const [height, scale] of [[NaN, 2], [Infinity, 2], [160, NaN], [160, 0]]) assert.throws(() => aerialLODDistances(d, height, scale), /Invalid aerial/);
});

test("instance tint is reproducible, bounded and neutral by default", () => {
  assert.deepEqual(instanceTint(1, 2), [1, 1, 1]);
  assert.deepEqual(instanceTint(14, -27, 0.12), instanceTint(14, -27, 0.12));
  assert.notDeepEqual(instanceTint(14, -27, 0.12), instanceTint(15, -27, 0.12));
  for (let x = -20; x < 20; x++) assert.ok(instanceTint(x, x * 0.37, 0.1).every(c => c >= 0.865 && c <= 1.135));
  for (const v of [-1, 2, NaN]) assert.throws(() => instanceTint(0, 0, v), /Invalid instance tint/);
  assert.throws(() => instanceTint(Infinity, 0), /Invalid instance tint/);
});

test("vegetation instance shape is deterministic, bounded and hardscape-neutral", () => {
  assert.equal(vegetationInstanceShape("gate_white_a", 10, 20), null, "Hardscape bleibt formstabil");
  const a = vegetationInstanceShape("tree_oak_a", 12.5, -40.25)!;
  assert.deepEqual(a, vegetationInstanceShape("tree_oak_a", 12.5, -40.25));
  assert.notDeepEqual(a, vegetationInstanceShape("tree_oak_a", 12.6, -40.25));
  assert.equal(a.scale.length, 3);
  assert.ok(a.scale[0] >= 0.90 && a.scale[0] <= 1.10 && a.scale[2] >= 0.90 && a.scale[2] <= 1.10, `Baum xz im Rahmen: ${a.scale}`);
  assert.ok(a.scale[1] >= 0.94 && a.scale[1] <= 1.06, `Baumhöhe im Rahmen: ${a.scale[1]}`);
  assert.ok(Math.abs(a.pitch) <= 1.5 * Math.PI / 180 + 1e-9 && Math.abs(a.roll) <= 1.5 * Math.PI / 180 + 1e-9, "Baumneigung bleibt eine Mikro-Neigung");
  const reed = vegetationInstanceShape("reed_cluster_a", 2, 3)!;
  assert.ok(reed.scale[1] >= 0.86 && reed.scale[1] <= 1.14, "Schilf darf höhenvarianter sein");
  assert.ok(Math.abs(reed.roll) <= 6 * Math.PI / 180 + 1e-9, "Schilfneigung bleibt begrenzt");
});

test("object size, screen resolution, FOV and cutoff determine LOD distances", () => {
  const a = lodDistances(4, 3, 900, 60, 200);
  assert.ok(a[0] < a[1] && a[1] < a[2]);
  assert.equal(a[2], 200);
  assert.equal(lodDistances(8, 3, 900, 60, 200)[0], a[0] * 2);
  assert.equal(lodDistances(4, 3, 1800, 60, 200)[0], a[0] * 2);
  assert.ok(lodDistances(4, 3, 900, 90, 200)[0] < a[0]);
  assert.deepEqual(lodDistances(1, 1, 900, 60, 100), [100]);
  assert.deepEqual(lodDistances(1, 0, 900, 60), []);
});
test("instance LOD distance jitter is deterministic, bounded and position dependent", () => {
  const a = instanceLODDistanceFactor(12.5, -40.25);
  assert.equal(a, instanceLODDistanceFactor(12.5, -40.25));
  assert.notEqual(a, instanceLODDistanceFactor(12.6, -40.25));
  let low = Infinity, high = 0;
  for (let i = 0; i < 200; i++) {
    const v = instanceLODDistanceFactor(i * 3.17, i * -7.91);
    low = Math.min(low, v);
    high = Math.max(high, v);
    assert.ok(v >= 0.9 && v <= 1.1);
  }
  assert.ok(high - low > 0.14, `jitter spread too small: ${low}..${high}`);
});


test("hardscape contact base uses the real median embedding and a bounded two-sided band", () => {
  assert.equal(contactBaseFade("cliff_chalk_wall_a"), 3.8, "Klippen bekommen einen breiten Sockelauslauf");
  assert.equal(contactBaseFade("cliff_chalk_wall_c"), 3.8, "die Trellis-Cliff-Familie nutzt denselben breiten Sockelauslauf");
  assert.equal(contactBaseFade("boulder_chalk_b"), 0.42, "die Trellis-Chalk-Boulder-Familie bleibt beim kleinen Felsband");
  assert.equal(contactBaseFade("column_white_a"), 1.05, "Säulen bekommen einen architektonischen Sockel");
  assert.equal(contactBaseFade("ruin_arch_a"), 1.05, "Ruinenbögen werden wie tragende Architektur verankert");
  assert.equal(contactBaseFade("crystal_giant_b"), 0.75, "Riesenkristalle bleiben bei der bestehenden Kristall-Kontaktlänge");
  assert.equal(contactBaseFade("stump_roots_b"), 0.24, "vertikale Wurzelstümpfe erhalten nur eine sehr kurze Erdlinie");
  assert.equal(contactBaseFade("column_broken_b"), 1.05, "gebrochene Säulen behalten den architektonischen Sockel");
  assert.equal(contactBaseFade("capital_fallen_a"), 0.65, "gefallene Kapitelle bekommen eine kürzere Fragment-Erdlinie");
  assert.equal(contactBaseFade("lintel_fallen_a"), 0.65, "gefallene Architrave bekommen eine kürzere Fragment-Erdlinie");
  assert.equal(contactBaseFade("paving_broken_a"), 0.42, "Pflasterbruch bleibt beim kleinen Mineralband");
  assert.equal(contactBaseFade("ruin_blocks_d"), 0.42, "Ruinenblöcke bleiben beim kleinen Mineralband");
  assert.equal(contactBaseFade("log_fallen_a"), 0, "liegende Stämme bekommen kein horizontales Mineralband");
  assert.equal(contactBaseFade("trunk_broadleaf_a"), 0, "Baumstamm-Scaffolds bleiben vorerst vegetationsspezifisch unbehandelt");
  assert.equal(contactBaseFade("tree_oak_a"), 0, "Vegetation bleibt von Hardscape-Kontaktband ausgenommen");

  const embed = medianLocalEmbed([
    { y_offset: -2.2, scale: 2 },
    { y_offset: -1.1, scale: 1 },
    { y_offset: -0.75, scale: 1 },
  ]);
  assert.equal(embed, 1.1, "negative y_offsets werden in lokale Einbettung umgerechnet");
  assert.equal(medianLocalEmbed([{ scale: 1 }]), 0, "Scatter ohne y_offset sitzt auf der Terrainebene");

  assert.equal(contactBandMask(1.1, 1.1, 1.05), 1, "Maximum liegt auf der Kontaktebene");
  assert.equal(contactBandMask(2.15, 1.1, 1.05), 0, "Band endet oberhalb der Kontaktebene");
  assert.equal(contactBandMask(0, 1.1, 1.05), 0, "Band bleibt unterhalb begrenzt statt das ganze Fundament zu färben");
  const halfway = contactBandMask(1.1 + 0.525, 1.1, 1.05);
  assert.ok(halfway > 0.4 && halfway < 0.6, `oberer Auslauf bleibt weich: ${halfway}`);
});

test("contact band bakes a linear height so coarse LOD edges keep the per-fragment band", () => {
  const start = 1.1, fade = 1.05, { below } = contactBand(start, fade);
  assert.ok(Math.abs(below - 0.55) < 1e-9);
  assert.equal(contactBand(0, 0.42).below, 0.02 / 0.42, "scatter keeps only a thin band below the terrain plane");
  // A coarse LOD edge from 1 m below to 3 m above the contact plane: vertex masks are both 0,
  // while the interpolated linear height reproduces the full-resolution band everywhere on it.
  const y0 = start - 1, y1 = start + 3, h0 = contactBandHeight(y0, start, fade), h1 = contactBandHeight(y1, start, fade);
  assert.equal(contactBandMask(y0, start, fade) + contactBandMask(y1, start, fade), 0);
  for (let t = 0; t <= 1; t += 1 / 64) {
    const y = y0 + (y1 - y0) * t;
    assert.ok(Math.abs(contactBandCurve(h0 + (h1 - h0) * t, below) - contactBandMask(y, start, fade)) < 1e-9);
  }
  assert.equal(contactBandCurve(0, below), 1);
});

test("manual LOD selection has hysteresis at every boundary including culling", () => {
  const d = [20, 60, 200];
  assert.equal(instanceLOD(10, d), 0);
  assert.equal(instanceLOD(21, d), 1);
  assert.equal(instanceLOD(21, d, 0), 0);
  assert.equal(instanceLOD(23, d, 0), 1);
  assert.equal(instanceLOD(18, d, 1), 1);
  assert.equal(instanceLOD(17, d, 1), 0);
  assert.equal(instanceLOD(61, d, 1), 1);
  assert.equal(instanceLOD(68, d, 1), 2);
  assert.equal(instanceLOD(201, d), 3);
  assert.equal(instanceLOD(210, d, 2), 2);
  assert.equal(instanceLOD(225, d, 2), 3);
  assert.equal(instanceLOD(190, d, 3), 3);
  assert.equal(instanceLOD(175, d, 3), 2);
  assert.equal(instanceLOD(1000, d, 0), 3);
  assert.equal(instanceLOD(0, d, 3), 0);
  assert.equal(instanceLOD(0, []), 0);
});
test("chunk bounds include vertical relief, scale padding and negative cells", () => {
  const points = [{ x: -1, y: 0, z: 0 }, { x: 0, y: 100, z: 0 }, { x: 63, y: 0, z: 63 }, { x: 64, y: 0, z: 64 }];
  const chunks = spatialChunks(points, () => 10);
  assert.equal(chunks.length, 3);
  assert.equal(chunks.flatMap((c) => c.items).length, 4);
  for (const c of chunks) for (const p of c.items) assert.ok(Math.hypot(p.x - c.centre.x, p.y - c.centre.y, p.z - c.centre.z) + 10 <= c.radius + 1e-8);
  assert.deepEqual(spatialChunks([], () => 0), []);
});
test("chunk culling keeps intersecting spheres and rejects distance and all six frustum sides", () => {
  const planes = [
    { x: 1, y: 0, z: 0, constant: 10 }, { x: -1, y: 0, z: 0, constant: 10 },
    { x: 0, y: 1, z: 0, constant: 10 }, { x: 0, y: -1, z: 0, constant: 10 },
    { x: 0, y: 0, z: 1, constant: 10 }, { x: 0, y: 0, z: -1, constant: 10 },
  ];
  const camera = { x: 0, y: 0, z: 0 };
  const chunk = { centre: camera, radius: 2, items: [] };
  assert.ok(chunkVisible(chunk, camera, planes, 100));
  assert.ok(chunkVisible({ ...chunk, centre: { x: 12, y: 0, z: 0 } }, camera, planes, 10));
  for (const axis of ["x", "y", "z"]) for (const sign of [-1, 1]) {
    assert.equal(chunkVisible({ ...chunk, centre: { ...camera, [axis]: 13 * sign } }, camera, planes, 100), false);
  }
  assert.equal(chunkVisible({ ...chunk, centre: { x: 103, y: 0, z: 0 } }, camera, [], 100), false);
});

test("individual bounds reject offscreen instances in a visible chunk", () => {
  const camera = { x: 0, y: 0, z: 0 }, planes = [{ x: 0, y: 0, z: -1, constant: 0 }];
  const items = [{ x: 0, y: 0, z: -20 }, { x: 0, y: 0, z: 20 }];
  const [chunk] = spatialChunks(items, () => 2, 64).filter((c) => c.centre.z > 0);
  assert.ok(chunkVisible({ centre: camera, radius: 30 }, camera, planes, 100));
  assert.equal(chunkVisible({ centre: items[1], radius: 2 }, camera, planes, Infinity), false);
  assert.equal(chunkVisible({ centre: items[0], radius: 2 }, camera, planes, Infinity), true);
  assert.equal(chunkVisible({ centre: { x: 0, y: 0, z: 1 }, radius: 2 }, camera, planes, Infinity), true);
  assert.equal(chunkVisible(chunk, camera, [], Infinity), true);
});

test("canopy reflection proxy uses the first simplified LOD and respects LOD0-only caps", () => {
  assert.equal(simplifiedReflectionLOD([0, 1, 2, 3]), 1);
  assert.equal(simplifiedReflectionLOD([0, 2, 3]), 2);
  assert.equal(simplifiedReflectionLOD([0]), -1);
  assert.equal(simplifiedReflectionLOD([]), -1);
});

test("Trellis hardscape reflection heroes are exact opt-ins and never size-only guesses", () => {
  for (const id of ["cliff_chalk_wall_c", "ruin_arch_a", "crystal_giant_b"]) {
    assert.equal(isReflectedHeroAsset(id), true, `${id} may reflect when the mirror frustum makes it water-visible`);
  }
  for (const id of ["airship_white_violet_a", "boulder_chalk_b", "stump_roots_b", "trunk_broadleaf_a", "tree_oak_a"]) {
    assert.equal(isReflectedHeroAsset(id), false, `${id} must not become a hero reflection merely by size or family`);
  }
  assert.equal(heroReflectionLOD([0, 1, 2]), 2, "hero reflections use the first coarse LOD");
  assert.equal(heroReflectionLOD([0, 1, 3]), 3, "missing LOD2 falls forward to the available coarse level");
  assert.equal(heroReflectionLOD([0]), 0, "a LOD0-only hero still has its authored silhouette as fallback");
  assert.equal(heroReflectionLOD([]), -1);
});

test("high-poly shadow proxies stay conservative and use the coarsest available simplified LOD", () => {
  assert.equal(shadowProxyLOD([0, 1, 2], 30_000), 2);
  assert.equal(shadowProxyLOD([0, 1, 3], 30_000), 3);
  assert.equal(shadowProxyLOD([0, 1], 30_000), 1, "LOD1 is acceptable when higher levels are capped or absent");
  assert.equal(shadowProxyLOD([0, 1, 2], 4_999), -1, "cheap visible meshes cast their own shadows");
  assert.equal(shadowProxyLOD([0], 30_000), -1, "no simplified proxy is invented when only LOD0 exists");
});

test("coarse understory LODs drop bark sheets that spread over the whole foliage footprint", async () => {
  const { BufferAttribute, BufferGeometry, Matrix4 } = await import("three/webgpu");
  const { drawRangeFootprint, oversizedLowLodBark } = await import("../src/instance-assets.ts");
  const geometry = new BufferGeometry();
  geometry.setAttribute("position", new BufferAttribute(new Float32Array([-1, 0, -0.5, 1, 0, 0.5, 0, 1, 0, 3, 0, 3]), 3));
  geometry.setIndex([0, 1, 2, 0, 2, 3]);
  const first = drawRangeFootprint(geometry, 0, 3, new Matrix4());
  assert.deepEqual(first, { width: 2, depth: 1 });
  assert.deepEqual(drawRangeFootprint(geometry, 0, 6, new Matrix4().makeScale(2, 2, 2)), { width: 8, depth: 7 });
  assert.equal(drawRangeFootprint(geometry, 6, 3, new Matrix4()), null);
  // Exported bush_lush_a: LOD0 stems 1.07 x 1.02 m, LOD1 bark 2.93 x 3.02 m, LOD3 0.65 x 0.64 m.
  assert.equal(oversizedLowLodBark({ width: 1.07, depth: 1.02 }, { width: 2.93, depth: 3.02 }), true);
  assert.equal(oversizedLowLodBark({ width: 1.07, depth: 1.02 }, { width: 0.65, depth: 0.64 }), false);
  // fern_lush_a: 5 cm LOD0 root stub vs 1.2 x 1.9 m LOD1 bark sheet.
  assert.equal(oversizedLowLodBark({ width: 0.11, depth: 0.11 }, { width: 1.23, depth: 1.9 }), true);
  // tree_oak_a LOD1 bark is only 1.6x the LOD0 footprint and must stay.
  assert.equal(oversizedLowLodBark({ width: 6.46, depth: 7.35 }, { width: 7.71, depth: 9.82 }), false);
  assert.equal(oversizedLowLodBark(null, { width: 9, depth: 9 }), false);
});

test("canopy reflections use one coarsest-LOD proxy instead of re-rendering LOD1/LOD2 meshes", async () => {
  const { canopyReflectionLOD } = await import("../src/instance-assets.ts");
  assert.equal(canopyReflectionLOD([0, 1, 2, 3]), 3);
  assert.equal(canopyReflectionLOD([0, 1]), 1);
  assert.equal(canopyReflectionLOD([0, 3]), 3);
  assert.equal(canopyReflectionLOD([0]), -1);
  assert.equal(canopyReflectionLOD([]), -1);
  const source = readFileSync(new URL("../src/instance-assets.ts", import.meta.url), "utf8");
  assert.doesNotMatch(source, /mesh\.layers\.enable\(REFLECTION_LAYER\)/, "main canopy LOD meshes must not join the reflection layer");
});
