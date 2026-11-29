import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { Color, DoubleSide, FrontSide, MeshStandardMaterial } from "three/webgpu";
import { FARVEG_UNDERSTORY_SCALE, TerrainHorizon, cloneFarCanopyMaterial, farvegPriorityVisible, farvegShapeScale, parseFarvegPayload, resolveFarvegOptions } from "../src/far-vegetation.ts";

const validInstance = {
  x: 10.5, y: 200.25, z: -30.5, variant: "tree_oak_a", scale: 1.1, yaw: 0.25, priority: 0.8, embed: 1.2,
};

function payload(instances = [validInstance]) {
  return { format: "violet-reach-farveg-json", version: 1, instance_count: instances.length, instances };
}

test("far vegetation payload validates format, ordering, finite fields and variants", () => {
  const parsed = parseFarvegPayload(payload());
  assert.equal(parsed.instances.length, 1);
  assert.equal(parsed.instances[0].variant, "tree_oak_a");
  assert.throws(() => parseFarvegPayload(null), /Objekt/);
  assert.throws(() => parseFarvegPayload({ ...payload(), format: "wrong" }), /format/);
  assert.throws(() => parseFarvegPayload({ ...payload(), version: 2 }), /version/);
  assert.throws(() => parseFarvegPayload({ ...payload(), instance_count: 2 }), /instance_count/);
  for (const patch of [
    { x: NaN }, { y: Infinity }, { z: "0" }, { scale: 0 }, { yaw: NaN }, { priority: 1.1 }, { embed: -0.1 }, { variant: "tree_unknown" },
  ]) assert.throws(() => parseFarvegPayload(payload([{ ...validInstance, ...patch }])), /Instanz 0/);
  assert.throws(() => parseFarvegPayload(payload([
    { ...validInstance, priority: 0.2 }, { ...validInstance, priority: 0.8 },
  ])), /absteigend/);
});

test("far vegetation quality distances and validation are conservative", () => {
  assert.deepEqual(resolveFarvegOptions(1), {
    maxDistance: 3800,
    trunkDistance: 1400,
    distantPriorityCut: 0.2,
    cellSize: 256,
    tintVariation: 0.08,
    canopyBrightness: 0.72,
    canopyEmissionScale: 0.45,
    occlusion: true,
  });
  assert.equal(resolveFarvegOptions(0.5).maxDistance, 1900);
  assert.equal(resolveFarvegOptions(1.25).maxDistance, 4750);
  assert.equal(resolveFarvegOptions(1, { maxDistance: 2200 }).maxDistance, 2200);
  for (const scale of [0, -1, NaN, Infinity]) assert.throws(() => resolveFarvegOptions(scale), /Invalid far vegetation/);
  for (const options of [
    { maxDistance: 0 }, { maxDistance: NaN }, { trunkDistance: 0 }, { distantPriorityCut: -0.1 }, { distantPriorityCut: 1.1 }, { tintVariation: 1.1 }, { canopyBrightness: 0.2 }, { canopyEmissionScale: 1.1 }, { cellSize: 0 },
  ]) assert.throws(() => resolveFarvegOptions(1, options), /Invalid far vegetation/);
  assert.throws(() => resolveFarvegOptions(1, { maxDistance: 1000, trunkDistance: 1001 }), /Invalid far vegetation/);
});


test("far tree shape scale is deterministic, bounded and anisotropic", () => {
  const a = farvegShapeScale(12.5, -40.25);
  assert.deepEqual(a, farvegShapeScale(12.5, -40.25));
  assert.notDeepEqual(a, farvegShapeScale(13.5, -40.25));
  assert.ok(Math.abs(a[0] - a[2]) + Math.abs(a[0] - a[1]) > 1e-6, "Kanäle sind nicht uniform gekoppelt");
  for (let i = 0; i < 200; i++) {
    const v = farvegShapeScale(i * 3.17, i * -7.91);
    assert.ok(v[0] >= 0.94 && v[0] <= 1.06, `x bleibt begrenzt: ${v[0]}`);
    assert.ok(v[1] >= 0.95 && v[1] <= 1.05, `y bleibt begrenzt: ${v[1]}`);
    assert.ok(v[2] >= 0.94 && v[2] <= 1.06, `z bleibt begrenzt: ${v[2]}`);
  }
  assert.throws(() => farvegShapeScale(NaN, 0), /shape input/);
});

test("far priority thinning is distance-ramped, deterministic and disabled by default", () => {
  assert.equal(farvegPriorityVisible(0, 5000, 3800, 0), true);
  assert.equal(farvegPriorityVisible(0, 2000, 3800, 0.4), true);
  assert.equal(farvegPriorityVisible(0, 2090, 3800, 0.4), true);
  const halfway = 3800 * 0.55 + 0.5 * 3800 * 0.45;
  assert.equal(farvegPriorityVisible(0.19, halfway, 3800, 0.4), false);
  assert.equal(farvegPriorityVisible(0.21, halfway, 3800, 0.4), true);
  assert.equal(farvegPriorityVisible(0.39, 3800, 3800, 0.4), false);
  assert.equal(farvegPriorityVisible(0.4, 3800, 3800, 0.4), true);
  for (const args of [[NaN, 1, 1, 0], [0, NaN, 1, 0], [0, 1, 0, 0], [0, 1, 1, NaN]]) {
    assert.throws(() => farvegPriorityVisible(...args), /Invalid far vegetation/);
  }
});

test("far canopy clone reduces emission without mutating the shared asset material", () => {
  const source = new MeshStandardMaterial({ emissive: new Color(0.22, 0.22, 0.22), emissiveIntensity: 1 });
  source.side = DoubleSide;
  const clone = cloneFarCanopyMaterial(source, 0.45) as MeshStandardMaterial;
  assert.notEqual(clone, source);
  assert.equal(source.emissiveIntensity, 1);
  assert.equal(clone.emissiveIntensity, 0.45);
  assert.equal(clone.emissive.r, source.emissive.r);
  assert.equal(clone.side, FrontSide, "distant simplified canopy shells are front-side rasterized to halve alpha fill cost");
  assert.equal(source.side, DoubleSide, "shared source material remains unchanged");
  assert.throws(() => cloneFarCanopyMaterial(source, 1.1), /emission/);
});

test("terrain horizon occludes only crowns certainly behind a ridge and never with missing terrain", () => {
  // Ridge 60 m high at x in [900, 1000] east of the camera; flat 0 elsewhere. Camera at y = 2.
  const ridge = (x: number, z: number) => (x >= 900 && x <= 1000 && Math.abs(z) < 400 ? 60 : 0);
  const horizon = new TerrainHorizon({ maxDistance: 3800 });
  assert.equal(horizon.occluded(2000, 10, 0), false, "no horizon yet: nothing is culled");
  horizon.start(0, 2, 0);
  let done = false;
  for (let i = 0; i < 1000 && !done; i++) done = horizon.step(ridge, 16, 5);
  assert.ok(done && horizon.ready && !horizon.building);
  assert.equal(horizon.builtAt, 5);
  // Behind the ridge, low crown: tangent (12-2)/2000 far below ridge tangent 58/1000.
  assert.equal(horizon.occluded(2000, 12, 0), true);
  // Tall enough to clear the ridge line: (200-2)/2000 = 0.099 > 0.058.
  assert.equal(horizon.occluded(2000, 200, 0), false);
  // In front of the ridge, on the ridge (within safety) and close to the camera: never culled.
  assert.equal(horizon.occluded(800, 5, 0), false);
  assert.equal(horizon.occluded(930, 70, 0), false, "crown on top of the ridge");
  assert.equal(horizon.occluded(1010, 5, 0), true, "low point right behind the wall");
  assert.equal(horizon.occluded(-2000, 5, 0), false, "opposite direction has no ridge");
  assert.equal(horizon.occluded(2000, 12, 1500), false, "beside the finite ridge");
  // Missing terrain never occludes.
  const unknown = new TerrainHorizon({ maxDistance: 3800 });
  unknown.start(0, 2, 0);
  while (!unknown.step(() => undefined, 64)) { /* march */ }
  assert.equal(unknown.occluded(2000, 0, 0), false);
  assert.throws(() => new TerrainHorizon({ maxDistance: 5, nearStep: 12 }), /horizon/);
});

test("shipped far vegetation separates canopy and grove-edge understory by scale", () => {
  const payload = parseFarvegPayload(JSON.parse(readFileSync(new URL("../public/farveg/farveg.json", import.meta.url), "utf8")));
  const understory = payload.instances.filter((p) => p.scale < FARVEG_UNDERSTORY_SCALE);
  const canopy = payload.instances.filter((p) => p.scale >= FARVEG_UNDERSTORY_SCALE);
  assert.ok(canopy.every((p) => p.scale >= 0.95), "canopy crowns keep their full-size scale ranges");
  assert.ok(understory.every((p) => p.scale <= 0.62 + 1e-6 && (p.variant === "tree_oak_a" || p.variant === "tree_beech_a")));
  assert.ok(understory.every((p) => p.priority < 0.2), "understory fades first under the distant priority cut");
  assert.ok(canopy.length > 15000 && canopy.length < 25000, `canopy ${canopy.length}`);
  assert.ok(understory.length > 4000 && understory.length < 12000, `understory ${understory.length}`);
  assert.ok(payload.instance_count <= 32000);
});

test("slice grove fill payload validates and keeps the composition guards", async () => {
  const { parseSliceGrovesPayload } = await import("../src/far-vegetation.ts");
  const raw = JSON.parse(readFileSync(new URL("../public/farveg/groves.json", import.meta.url), "utf8"));
  const groves = parseSliceGrovesPayload(raw);
  const trees = groves.filter((p) => p.asset.startsWith("tree_"));
  const bushes = groves.filter((p) => p.asset === "bush_lush_a");
  assert.ok(trees.length >= 700 && trees.length <= 1400, `grove trees ${trees.length}`);
  assert.ok(bushes.length > 50 && bushes.length <= 600, `edge bushes ${bushes.length}`);
  const slice = JSON.parse(readFileSync(new URL("../../../world/slice.json", import.meta.url), "utf8"));
  const doc = JSON.parse(readFileSync(new URL("../../../world/bookmarks.json", import.meta.url), "utf8"));
  const route = doc.routes.find((r: { id: string }) => r.id === "ground").keys as Array<{ x: number; z: number }>;
  const segDist = (x: number, z: number) => {
    let best = Infinity;
    for (let i = 1; i < route.length; i++) {
      const a = route[i - 1], b = route[i], dx = b.x - a.x, dz = b.z - a.z;
      const t = Math.max(0, Math.min(1, ((x - a.x) * dx + (z - a.z) * dz) / (dx * dx + dz * dz || 1)));
      best = Math.min(best, Math.hypot(x - a.x - t * dx, z - a.z - t * dz));
    }
    return best;
  };
  for (const p of groves) {
    assert.ok(p.x > slice.bounds.minX && p.x < slice.bounds.maxX && p.z > slice.bounds.minZ && p.z < slice.bounds.maxZ);
    // trees keep the ground bench route at LOD2+ distance-ish; bushes may come a little closer
    assert.ok(segDist(p.x, p.z) >= (p.asset === "bush_lush_a" ? 33.9 : 41.9), `${p.asset} at ${p.x},${p.z} too close to the ground route`);
    for (const bm of doc.bookmarks.filter((b: { mode: string }) => b.mode === "walk")) {
      if (p.asset === "bush_lush_a") continue;
      const dx = p.x - bm.x, dz = p.z - bm.z, d = Math.hypot(dx, dz);
      const cos = (dx * -Math.sin(bm.yaw) + dz * -Math.cos(bm.yaw)) / Math.max(d, 1e-6);
      assert.ok(d >= 25.9, `${bm.id}: grove tree within ${d.toFixed(1)} m`);
      assert.ok(!(d < 94.9 && cos > Math.cos(50 * Math.PI / 180)), `${bm.id}: grove tree inside the foreground view wedge`);
    }
  }
  // F3 keeps the free rib-crown shore
  assert.ok(trees.every((p) => Math.hypot(p.x - 150, p.z - 1830) >= 69.9));
  assert.throws(() => parseSliceGrovesPayload({ ...raw, format: "x" }), /format/);
  assert.throws(() => parseSliceGrovesPayload({ ...raw, placement_count: 1 }), /placement_count/);
  assert.throws(() => parseSliceGrovesPayload({ ...raw, placement_count: 1, placements: [{ asset: "gate_white_a", x: 0, z: 0, yaw: 0, scale: 1 }] }), /Asset/);
  assert.throws(() => parseSliceGrovesPayload({ ...raw, placement_count: 1, placements: [{ asset: "tree_oak_a", x: 0, z: NaN, yaw: 0, scale: 1 }] }), /endlich/);
});
