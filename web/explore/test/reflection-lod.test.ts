import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { worldFiles } from "../scripts/world-content.mjs";
import { decodeTile, tileKey, type TerrainManifest } from "../src/heightfield.ts";
import { REFLECTION_LOD, buildTerrainMesh, reflectionErrors, reflectionLOD, reflectionTileLOD, reflectsTile } from "../src/terrain-mesh.ts";

test("reflection LOD refines only where the coarse error exceeds the angular budget", () => {
  const { tolerance, view, lod1Radius } = REFLECTION_LOD;
  const limit = (d: number) => tolerance * (d + view);
  assert.equal(reflectionLOD([0, 0.5, 1, 2], 0), 3, "smooth tile stays LOD3");
  assert.equal(reflectionLOD([0, 1, 2, limit(0) + 1], 0), 2);
  assert.equal(reflectionLOD([0, 1, limit(0) + 1, limit(0) + 2], 0), 1);
  assert.equal(reflectionLOD([0, 1, limit(1500) + 1, limit(1500) + 2], 1500), 2, "LOD1 only near the lake");
  assert.ok(1500 > lod1Radius);
  assert.equal(reflectionLOD([0, limit(0) + 1, 99, 99], 0), 3, "cliffs no LOD can fix stay coarse");
  assert.equal(reflectionLOD([0, 1, 5, 9], 4000), 3, "same relief far away stays coarse");
});

test("reflection errors only count terrain above water and vanish on planes", () => {
  const m = { version: 1 as const, tilesX: 1, tilesZ: 1, tileSize: 512, samples: 257, originX: 0, originZ: 0, minHeight: 0, maxHeight: 1 };
  const n = m.samples;
  const plane = Float32Array.from({ length: n * n }, (_, i) => 200 + (i % n) * 0.3 + Math.floor(i / n) * 0.1);
  assert.ok(reflectionErrors(m, plane, 178).every((e) => e < 1e-3));
  const bump = Float32Array.from({ length: n * n }, (_, i) => (i % n) % 16 === 2 ? 190 : 170);
  const below = Float32Array.from(bump, (h) => h - 30);
  assert.ok(reflectionErrors(m, bump, 178)[3] > 10);
  assert.deepEqual(reflectionErrors(m, below, 178), [0, 0, 0, 0]);
});

test("real slice reflection tiles stay within the triangle budget and refine the lake surroundings", () => {
  const files = worldFiles();
  const m = JSON.parse(readFileSync(files.get("terrain/manifest.json")!, "utf8")) as TerrainManifest;
  const triangles = (lod: number) => buildTerrainMesh(m, { x: 0, z: 0 }, new Float32Array(m.samples ** 2), lod).index!.count / 3;
  const cost = [0, 1, 2, 3].map(triangles);
  let before = 0, after = 0;
  const lods = new Map<string, number>();
  for (let z = 0; z < m.tilesZ; z++) for (let x = 0; x < m.tilesX; x++) {
    const bytes = readFileSync(files.get(`terrain/${tileKey({ x, z })}.r16`)!);
    const data = decodeTile(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer, m);
    if (!reflectsTile(m, { x, z }, data)) continue;
    const lod = reflectionTileLOD(m, { x, z }, data);
    lods.set(tileKey({ x, z }), lod);
    before += cost[3];
    after += cost[lod];
  }
  const count = (lod: number) => [...lods.values()].filter((l) => l === lod).length;
  console.log(`reflection tiles ${lods.size}: LOD1 ${count(1)}, LOD2 ${count(2)}, LOD3 ${count(3)}; triangles ${before} -> ${after} (+${after - before})`);
  assert.ok(after - before <= 150_000, `added ${after - before} reflection triangles`);
  assert.ok(count(1) > 0 && count(1) <= 12);
  for (const key of ["9_10", "10_10", "10_12"]) assert.equal(lods.get(key), 1, `${key} beside the lake`);
  for (const key of ["9_15", "10_15"]) assert.equal(lods.get(key), 2, `${key} mountain backdrop`);
  assert.ok((lods.get("11_12") ?? 3) <= 2, "11_12 refined near eastern canyon rim");
  assert.equal(lods.get("9_11"), 3, "flat lake tile");
  for (const key of ["4_10", "11_11"]) assert.equal(lods.get(key), 3, `${key} steep escarpment cliffs no reflection LOD can fix`);
});
