import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { pathMask, placementWaterAt, polygonDistance, segmentSample, selectWater, waterSample, waterSampler, waterRowSampler, type Hydrology } from "../src/hydrology.ts";
import { smoothWaterHeightSamples, surfaceData } from "../src/surface-data.ts";
import type { Slice } from "../src/slice.ts";
import { buildWaterGeometry } from "../src/water-geometry.ts";

const bounds = { minX: 0, minZ: 0, maxX: 8, maxZ: 8 };
const outline: [number, number][] = [[0, 0], [8, 0], [8, 8], [0, 8]];
const lake = { name: "Spiegelsee", water_y: 10, outline };
const region = { lakes: [lake], segments: [{ a: [0, 12, 12, 4], b: [8, 12, 10, 6] }], bounds };

test("lake distance is signed and the visible outline is inset, rivers interpolate width and water height", () => {
  assert.equal(polygonDistance(4, 4, outline), -4);
  assert.equal(polygonDistance(-1, 4, outline), 1);
  assert.deepEqual(waterSample(region, 4, 4), { distance: -1, height: 10, lakeDistance: -4 });
  assert.ok(waterSample(region, 1, 4).distance > 0);
  assert.deepEqual(waterSample(region, 4, 12), { distance: -2.5, height: 11, lakeDistance: 4 });
  assert.deepEqual(segmentSample(2, 2, [1, 1], [1, 1]), { distance: Math.sqrt(2), t: 0 });
});

test("water selection retains the whole Spiegelsee and inflows crossing the region, but excludes distant lakes", () => {
  const hydrology: Hydrology = { lakes: [lake, { name: "Far", water_y: 0, outline: outline.map(([x, z]) => [x + 2000, z]) }], rivers: [
    { name: "Crossing", polyline: [[-200, 4, 15, 4], [200, 4, 10, 5]] },
    { name: "Distant", polyline: [[2000, 0, 15, 4], [2100, 0, 10, 4]] },
  ] };
  const selected = selectWater(hydrology, bounds);
  assert.equal(selected.lakes.length, 1);
  assert.equal(selected.segments.length, 1);
  assert.equal(selectWater(hydrology, { minX: 1000, minZ: 1000, maxX: 1010, maxZ: 1010 }).lakes[0], lake);
  assert.deepEqual(selectWater({ lakes: [], rivers: [] }, bounds).segments, []);
  assert.equal(waterSample({ ...region, lakes: [], segments: [] }, 0, 0).distance, Infinity);
});

test("placement water broadphase preserves exact segment interpolation and concave lake distances", () => {
  const hydrology: Hydrology = { lakes: [lake, { name: "Concave", water_y: 30, outline: [[20, 0], [28, 0], [28, 8], [24, 3], [20, 8]] }], rivers: [
    { name: "Wide", polyline: [[-10, 12, 21, 1], [8, 12, 11, 20], [30, 12, 9, 3]] },
    { name: "Point", polyline: [[15, 0, 20, 2], [15, 0, 20, 2]] },
  ] };
  const sample = placementWaterAt(hydrology);
  const segments = hydrology.rivers.flatMap(r => r.polyline.slice(1).map((b, i) => ({ a: r.polyline[i], b })));
  for (let x = -30; x < 50; x += 1.3) for (let z = -20; z < 40; z += 1.7) assert.equal(sample(x, z), waterSample({ lakes: hydrology.lakes, segments }, x, z).height);
  assert.equal(placementWaterAt({ lakes: [], rivers: [] })(0, 0), 0);
});

test("bounded water sampling can reuse caller scratch without changing the sample", () => {
  const bounded = waterSampler(region);
  const scratch = { distance: 0, height: 0, lakeDistance: 0 };
  const result = bounded(4, 12, scratch);
  assert.equal(result, scratch);
  assert.deepEqual(result, waterSample(region, 4, 12));
  bounded(-3, 20, scratch);
  assert.deepEqual(scratch, waterSample(region, -3, 20));
});

test("bounding-box water sampling exactly matches brute force across lakes and rivers", () => {
  const hydrologyRegion = {
    lakes: [
      { name: "A", water_y: 10, outline: [[0, 0], [18, 0], [18, 12], [8, 5], [0, 12]] as [number, number][] },
      { name: "B", water_y: 22, outline: [[35, -10], [52, -8], [50, 8], [38, 4]] as [number, number][] },
    ],
    segments: [
      { a: [-20, 4, 15, 3], b: [4, 4, 14, 9] },
      { a: [4, 4, 14, 9], b: [42, -4, 12, 5] },
      { a: [60, 20, 9, 12], b: [70, 25, 8, 4] },
    ],
  };
  const bounded = waterSampler(hydrologyRegion);
  for (let x = -30; x <= 80; x += 1.37) for (let z = -25; z <= 35; z += 1.61) {
    assert.deepEqual(bounded(x, z), waterSample(hydrologyRegion, x, z), `${x},${z}`);
  }
});

test("row water sampling exactly matches brute force on a dense synthetic grid", () => {
  const hydrologyRegion = {
    lakes: [
      { name: "A", water_y: 10, outline: [[0, 0], [18, 0], [18, 12], [8, 5], [0, 12]] as [number, number][] },
      { name: "B", water_y: 22, outline: [[35, -10], [52, -8], [50, 8], [38, 4]] as [number, number][] },
    ],
    segments: [
      { a: [-20, 4, 15, 3], b: [4, 4, 14, 9] },
      { a: [4, 4, 14, 9], b: [42, -4, 12, 5] },
      { a: [4, 4, 14, 9], b: [18, 20, 11, 5] },
      { a: [60, 20, 9, 12], b: [70, 25, 8, 4] },
    ],
  };
  const sampler = waterRowSampler(hydrologyRegion);
  for (let z = -25; z <= 35; z += 0.83) {
    const row = sampler.row(z);
    for (let x = -30; x <= 80; x += 0.79) assert.deepStrictEqual(row(x), waterSample(hydrologyRegion, x, z), `${x},${z}`);
  }
});

test("row water sampling exactly matches brute force on the production surface grid", () => {
  const hydrology = JSON.parse(readFileSync(new URL("../../../world/hydrology.json", import.meta.url), "utf8")) as Hydrology;
  const slice = JSON.parse(readFileSync(new URL("../../../world/slice.json", import.meta.url), "utf8")) as Slice;
  const production = selectWater(hydrology, slice.bounds);
  const b = production.bounds;
  const width = Math.ceil((b.maxX - b.minX) / 4) + 1, height = Math.ceil((b.maxZ - b.minZ) / 4) + 1;
  const sampler = waterRowSampler(production);
  for (let j = 0; j < height; j++) {
    const z = b.minZ + j / (height - 1) * (b.maxZ - b.minZ);
    const row = sampler.row(z);
    for (let i = 0; i < width; i++) {
      const x = b.minX + i / (width - 1) * (b.maxX - b.minX);
      assert.deepStrictEqual(row(x), waterSample(production, x, z), `${x},${z}`);
    }
  }
});

test("paths have a full-width centre and soft edges, and omitted/empty paths paint nothing", () => {
  const paths = [{ width: 2, polyline: [[0, 0], [8, 0]] as [number, number][] }];
  assert.equal(pathMask(paths, 4, 0), 1);
  assert.ok(pathMask(paths, 4, 1.2) > 0 && pathMask(paths, 4, 1.2) < 1);
  assert.equal(pathMask(paths, 4, 4), 0);
  assert.equal(pathMask([], 0, 0), 0);
  assert.equal(pathMask(undefined, 0, 0), 0);
});

test("lake triangles and variable-width river ribbons have valid indices, water levels and flow directions", () => {
  const geometry = buildWaterGeometry(region);
  const p = geometry.getAttribute("position"), flow = geometry.getAttribute("flow");
  assert.equal(p.count, 8);
  assert.equal(geometry.index!.count, 12);
  assert.ok(geometry.index!.array.every((i) => i < p.count));
  assert.ok(Math.abs(p.getY(0) - 10.03) < 0.00001);
  assert.ok(Math.abs(p.getY(4) - 12.03) < 0.00001);
  assert.ok(Math.abs(p.getY(6) - 10.03) < 0.00001);
  assert.equal(p.getZ(5) - p.getZ(4), 4);
  assert.equal(p.getZ(7) - p.getZ(6), 6);
  assert.equal(flow.getX(4), 1); assert.equal(flow.getY(4), 0);
  assert.equal(geometry.getAttribute("lake").getX(0), 1);
  assert.equal(geometry.getAttribute("lake").getX(4), 0);
  geometry.dispose();
  const joint = [8, 12, 10, 6];
  const joined = buildWaterGeometry({ ...region, lakes: [], segments: [{ a: [0, 12, 12, 4], b: joint }, { a: joint, b: [8, 20, 8, 4] }] });
  const q = joined.getAttribute("position");
  for (let i = 0; i < 2; i++) for (let axis = 0; axis < 3; axis++) assert.equal(q.array[(2 + i) * 3 + axis], q.array[(4 + i) * 3 + axis]);
  joined.dispose();
  const empty = buildWaterGeometry({ ...region, lakes: [], segments: [{ a: [0, 0, 0, 1], b: [0, 0, 0, 2] }] });
  assert.equal(empty.getAttribute("position").count, 0);
  empty.dispose();
});

test("surface atlas encodes full-resolution ground, water plane, both shore distances, and rejects missing heights", async () => {
  const slice = { bounds, centre: { x: 4, z: 4 }, spawn: { fly: { x: 0, z: 0, yaw: 0 }, walk: { x: 0, z: 0, yaw: 0 } } };
  const terrain = { preloadHeights: async () => {}, fullHeightAt: (x: number) => x };
  const surface = await surfaceData(region, slice, terrain as never);
  const data = surface.map.image.data;
  assert.deepEqual(Array.from(data.slice(16, 20)), [4, 10, -1, -4]);
  surface.map.dispose();
  await assert.rejects(surfaceData(region, slice, { ...terrain, fullHeightAt: () => undefined } as never), /Höhenkachel fehlt/);
});

test("water-only surface height smoothing removes encode steps but leaves dry banks and linear slopes intact", () => {
  const width = 7, height = 5;
  const heights = new Float32Array(width * height);
  const water = new Float64Array(width * height).fill(10);
  for (let z = 0; z < height; z++) for (let x = 0; x < width; x++) {
    // Quantised version of a gentle shallow plane: repeated 2.5 cm encode treads.
    heights[z * width + x] = x < 2 ? 9.80 : x < 4 ? 9.825 : x < 5 ? 9.85 : 9.875;
  }
  const smoothed = smoothWaterHeightSamples(heights, water, width, height);
  const mid = 2 * width;
  const rawSteps = [2, 3, 4, 5].map((x) => heights[mid + x] - heights[mid + x - 1]);
  const smoothSteps = [2, 3, 4, 5].map((x) => smoothed[mid + x] - smoothed[mid + x - 1]);
  assert.ok(Math.max(...smoothSteps) < Math.max(...rawSteps), `Treppenstufe abgemildert: ${smoothSteps} vs ${rawSteps}`);
  assert.ok(Math.min(...smoothSteps) >= 0, "kein Überschwingen/keine Inversion");
  assert.ok(smoothed[mid + 3] > heights[mid + 3], "untere Seite einer Stufe wird angehoben");
  assert.ok(smoothed[mid + 5] < heights[mid + 5], "obere Seite einer Stufe wird abgesenkt");

  const linear = new Float32Array(width * height);
  for (let z = 0; z < height; z++) for (let x = 0; x < width; x++) linear[z * width + x] = 8 + x * 0.01;
  const linearOut = smoothWaterHeightSamples(linear, water, width, height);
  for (let z = 1; z < height - 1; z++) for (let x = 1; x < width - 1; x++) {
    assert.ok(Math.abs(linearOut[z * width + x] - linear[z * width + x]) < 1e-7, "lineare Uferböschung bleibt invariant");
  }

  water.fill(0); // terrain at ~9.8m is far above a 0m plane => dry bank must not be blurred
  const dry = smoothWaterHeightSamples(heights, water, width, height);
  assert.deepEqual(Array.from(dry), Array.from(heights));
});
