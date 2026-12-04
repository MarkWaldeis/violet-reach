import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { BufferGeometry } from "three/webgpu";
import { decodeTile, parseManifest, type TerrainManifest } from "../src/heightfield.ts";
import { buildTerrainMesh } from "../src/terrain-mesh.ts";
import { buildRtinTerrainMesh, rtinErrors, TERRAIN_RTIN_TOLERANCE_M } from "../src/terrain-rtin.ts";

const m: TerrainManifest = {
  version: 1, tilesX: 16, tilesZ: 16, tileSize: 512, samples: 257,
  originX: -4096, originZ: -4096, minHeight: -100, maxHeight: 900,
};
const n = m.samples, max = n - 1;

function xzAreaAndDegenerates(geometry: BufferGeometry) {
  const positions = geometry.getAttribute("position"), index = geometry.getIndex()!;
  let area = 0, degenerate = 0;
  for (let i = 0; i < index.count; i += 3) {
    const a = index.getX(i), b = index.getX(i + 1), c = index.getX(i + 2);
    const twice = (positions.getZ(b) - positions.getZ(a)) * (positions.getX(c) - positions.getX(a)) -
      (positions.getX(b) - positions.getX(a)) * (positions.getZ(c) - positions.getZ(a));
    if (twice <= 0) degenerate++;
    area += twice / 2;
  }
  return { area, degenerate };
}

function maxFullResError(geometry: BufferGeometry, heights: Float32Array) {
  const positions = geometry.getAttribute("position"), index = geometry.getIndex()!;
  const sampleStep = m.tileSize / max;
  let error = 0;
  for (let ti = 0; ti < index.count; ti += 3) {
    const pts = [index.getX(ti), index.getX(ti + 1), index.getX(ti + 2)].map((id) => [
      positions.getX(id) / sampleStep,
      positions.getZ(id) / sampleStep,
      positions.getY(id),
    ]);
    const [a, b, c] = pts;
    const denominator = (b[1] - c[1]) * (a[0] - c[0]) + (c[0] - b[0]) * (a[1] - c[1]);
    const minX = Math.max(0, Math.floor(Math.min(a[0], b[0], c[0])));
    const maxX = Math.min(max, Math.ceil(Math.max(a[0], b[0], c[0])));
    const minZ = Math.max(0, Math.floor(Math.min(a[1], b[1], c[1])));
    const maxZ = Math.min(max, Math.ceil(Math.max(a[1], b[1], c[1])));
    for (let z = minZ; z <= maxZ; z++) for (let x = minX; x <= maxX; x++) {
      const u = ((b[1] - c[1]) * (x - c[0]) + (c[0] - b[0]) * (z - c[1])) / denominator;
      const v = ((c[1] - a[1]) * (x - c[0]) + (a[0] - c[0]) * (z - c[1])) / denominator;
      if (u < -1e-7 || v < -1e-7 || u + v > 1 + 1e-7) continue;
      const rendered = u * a[2] + v * b[2] + (1 - u - v) * c[2];
      error = Math.max(error, Math.abs(rendered - heights[z * n + x]));
    }
  }
  return error;
}

function boundarySamples(geometry: BufferGeometry, edge: "x0" | "x1") {
  const positions = geometry.getAttribute("position"), index = geometry.getIndex()!, result = new Set<number>();
  const x = edge === "x0" ? 0 : m.tileSize;
  for (let i = 0; i < index.count; i++) {
    const vertex = index.getX(i);
    if (positions.getX(vertex) === x) result.add(positions.getZ(vertex) / (m.tileSize / max));
  }
  return [...result].sort((a, b) => a - b);
}

function interiorOpenEdgeCount(geometry: BufferGeometry) {
  const positions = geometry.getAttribute("position"), index = geometry.getIndex()!;
  const counts = new Map<string, { count: number; a: number; b: number }>();
  for (let i = 0; i < index.count; i += 3) {
    const tri = [index.getX(i), index.getX(i + 1), index.getX(i + 2)];
    for (let e = 0; e < 3; e++) {
      const a = tri[e], b = tri[(e + 1) % 3];
      const key = a < b ? `${a}_${b}` : `${b}_${a}`;
      const entry = counts.get(key) ?? { count: 0, a, b };
      entry.count++;
      counts.set(key, entry);
    }
  }
  let open = 0;
  for (const { count, a, b } of counts.values()) {
    if (count !== 1) continue;
    const ax = positions.getX(a), az = positions.getZ(a), bx = positions.getX(b), bz = positions.getZ(b);
    const onVerticalBorder = ax === bx && (ax === 0 || ax === m.tileSize);
    const onHorizontalBorder = az === bz && (az === 0 || az === m.tileSize);
    if (!onVerticalBorder && !onHorizontalBorder) open++;
  }
  return open;
}

function curvedCliffHeights() {
  const cliff = new Float32Array(n * n);
  for (let z = 0; z < n; z++) for (let x = 0; x < n; x++) {
    const line = 128 + Math.round(30 * Math.sin(z / max * Math.PI * 2));
    cliff[z * n + x] = x > line ? 400 : 0;
  }
  return cliff;
}

function boundaryPoints(geometry: BufferGeometry, edge: "x0" | "x1") {
  const positions = geometry.getAttribute("position"), index = geometry.getIndex()!;
  const x = edge === "x0" ? 0 : m.tileSize;
  const points = new Map<number, number>();
  for (let i = 0; i < index.count; i++) {
    const vertex = index.getX(i);
    if (positions.getX(vertex) === x) points.set(positions.getZ(vertex), positions.getY(vertex));
  }
  return [...points].map(([z, y]) => ({ z, y })).sort((a, b) => a.z - b.z);
}

function maxDeviationFromPolyline(source: { z: number; y: number }[], target: { z: number; y: number }[]) {
  let maxDeviation = 0, segmentIndex = 0;
  for (const point of source) {
    while (segmentIndex + 1 < target.length - 1 && target[segmentIndex + 1].z < point.z) segmentIndex++;
    const a = target[segmentIndex], b = target[segmentIndex + 1];
    const t = b.z === a.z ? 0 : (point.z - a.z) / (b.z - a.z);
    if (t < -1e-6 || t > 1 + 1e-6) return Infinity;
    maxDeviation = Math.max(maxDeviation, Math.abs(point.y - (a.y + (b.y - a.y) * Math.max(0, Math.min(1, t)))));
  }
  return maxDeviation;
}

function realRuntimeTile(root: URL, key: string) {
  const manifest = parseManifest(JSON.parse(readFileSync(new URL("world/terrain/runtime/manifest.json", root), "utf8")));
  const bytes = readFileSync(new URL(`world/terrain/runtime/${key}.r16`, root));
  const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  return { manifest, heights: decodeTile(buffer, manifest) };
}

test("flat RTIN tiles collapse to two full-area triangles", () => {
  const flat = new Float32Array(n * n);
  const mesh = buildRtinTerrainMesh(m, { x: 0, z: 0 }, flat, TERRAIN_RTIN_TOLERANCE_M[3], rtinErrors(flat, n));
  assert.equal(mesh.getIndex()!.count / 3, 2);
  const { area, degenerate } = xzAreaAndDegenerates(mesh);
  assert.equal(degenerate, 0);
  assert.equal(area, m.tileSize ** 2);
  assert.equal(mesh.userData.rtin, true);
  assert.equal(mesh.userData.tileSize, m.tileSize);
  mesh.dispose();
});

test("curved 400 m cliff is refined below every LOD tolerance at full-res samples", () => {
  const cliff = new Float32Array(n * n);
  for (let z = 0; z < n; z++) for (let x = 0; x < n; x++) {
    const line = 128 + Math.round(30 * Math.sin(z / max * Math.PI * 2));
    cliff[z * n + x] = x > line ? 400 : 0;
  }
  const errors = rtinErrors(cliff, n);
  for (let lod = 1; lod <= 3; lod++) {
    const tolerance = TERRAIN_RTIN_TOLERANCE_M[lod];
    const mesh = buildRtinTerrainMesh(m, { x: 0, z: 0 }, cliff, tolerance, errors);
    const measured = maxFullResError(mesh, cliff);
    assert.ok(measured <= tolerance + 1e-6, `LOD${lod}: ${measured} m <= ${tolerance} m`);
    mesh.dispose();
  }
});

test("neighbouring RTIN tiles derive identical shared-edge vertex sets across tolerances", () => {
  const edge = (z: number) => z <= 128 ? z * 0.1 : (max - z) * 0.1;
  const left = new Float32Array(n * n), right = new Float32Array(n * n);
  for (let z = 0; z < n; z++) for (let x = 0; x < n; x++) {
    left[z * n + x] = edge(z) + 0.03 * (max - x);
    right[z * n + x] = edge(z) + 0.02 * x + 0.01 * z;
  }
  const a = buildRtinTerrainMesh(m, { x: 0, z: 0 }, left, TERRAIN_RTIN_TOLERANCE_M[1], rtinErrors(left, n));
  const b = buildRtinTerrainMesh(m, { x: 1, z: 0 }, right, TERRAIN_RTIN_TOLERANCE_M[3], rtinErrors(right, n));
  assert.deepEqual(boundarySamples(a, "x1"), boundarySamples(b, "x0"));
  assert.deepEqual(boundarySamples(a, "x1"), [0, 128, 256]);
  a.dispose(); b.dispose();
});

test("LOD0 grid zipper uses the same shared edge vertices as an RTIN neighbour", () => {
  const edge = (z: number) => z <= 128 ? z * 0.1 : (max - z) * 0.1;
  const left = new Float32Array(n * n), right = new Float32Array(n * n);
  for (let z = 0; z < n; z++) for (let x = 0; x < n; x++) {
    left[z * n + x] = edge(z) + 0.03 * (max - x);
    right[z * n + x] = edge(z) + 0.02 * x;
  }
  const grid = buildTerrainMesh(m, { x: 0, z: 0 }, left, 0);
  const rtin = buildRtinTerrainMesh(m, { x: 1, z: 0 }, right, TERRAIN_RTIN_TOLERANCE_M[3], rtinErrors(right, n));
  assert.deepEqual(boundarySamples(grid, "x1"), boundarySamples(rtin, "x0"));
  grid.dispose(); rtin.dispose();
});

test("RTIN positions and indices are byte-deterministic for identical input", () => {
  const heights = Float32Array.from({ length: n * n }, (_, i) => Math.sin(i * 0.013) * 20 + Math.cos(i * 0.004) * 8);
  const errors = rtinErrors(heights, n);
  const a = buildRtinTerrainMesh(m, { x: 1, z: 4 }, heights, TERRAIN_RTIN_TOLERANCE_M[2], errors);
  const b = buildRtinTerrainMesh(m, { x: 1, z: 4 }, heights, TERRAIN_RTIN_TOLERANCE_M[2], errors);
  const bytes = (array: ArrayLike<number>) => {
    const typed = array as Float32Array | Uint32Array;
    return Buffer.from(typed.buffer, typed.byteOffset, typed.byteLength);
  };
  assert.ok(bytes(a.getAttribute("position").array).equals(bytes(b.getAttribute("position").array)));
  assert.ok(bytes(a.getIndex()!.array).equals(bytes(b.getIndex()!.array)));
  a.dispose(); b.dispose();
});

test("RTIN golden attribute bytes stay identical when shared vertices are written once", () => {
  const small: TerrainManifest = { version: 1, tilesX: 2, tilesZ: 2, tileSize: 256, samples: 65, originX: 0, originZ: 0, minHeight: -20, maxHeight: 80 };
  const sn = small.samples;
  const heights = Float32Array.from({ length: sn * sn }, (_, i) => {
    const x = i % sn, z = Math.floor(i / sn);
    return Math.sin(x * 0.37) * 4 + Math.cos(z * 0.29) * 3 + ((x * 17 + z * 31) % 13) * 0.125;
  });
  const errors = rtinErrors(heights, sn);
  const hash = (array: ArrayLike<number>) => {
    const typed = array as Float32Array | Uint32Array;
    return createHash("sha256").update(Buffer.from(typed.buffer, typed.byteOffset, typed.byteLength)).digest("hex");
  };
  const expected = new Map([
    [1, { vertices: 3056, triangles: 5886, position: "1095a87b298f4aa93c5122a9cb3fd94b02356ca5518f507e6c7e7a5574b88cad", normal: "6fcdd69fd146913a57209200487e8dd3fdd810f926cf136aa573c407d2bb983b", index: "bcebf98d7d6205d3dde6d23b98170d08454fd0d4efb44e4ffa01e5173b8a2b65" }],
    [2, { vertices: 657, triangles: 1088, position: "9c5a68fa04ccf78002268dda08cc7493e00d37cba54be5694a1b6d2f23dccf65", normal: "5babac10b2ee7be254d6a7e455f2abe4fa0ff286c37cc54a330e948d9ba50d7b", index: "d9c298bbd526a429bc2c89cb519d5947a9f1d087af9bc8ee49ef631ade53e6c9" }],
    [3, { vertices: 530, triangles: 834, position: "d3709571fc297020571068ec2903e4fe4d874de64bac8bca35c18967a9c21b09", normal: "0a68a09f65187c4a16c602af2f4947e392b8bdee78b39b2ebe90f70e02f4b492", index: "9ecd81550eb6859773c787da369ee9c3ae8d4dd5c6f6c27024ac0802c3de6786" }],
  ]);
  for (const [lod, golden] of expected) {
    const mesh = buildRtinTerrainMesh(small, { x: 1, z: 1 }, heights, TERRAIN_RTIN_TOLERANCE_M[lod], errors, lod);
    assert.equal(mesh.getAttribute("position").count, golden.vertices, `LOD${lod} vertex count`);
    assert.equal(mesh.getIndex()!.count / 3, golden.triangles, `LOD${lod} triangle count`);
    assert.equal(hash(mesh.getAttribute("position").array), golden.position, `LOD${lod} positions`);
    assert.equal(hash(mesh.getAttribute("normal").array), golden.normal, `LOD${lod} normals`);
    assert.equal(hash(mesh.getIndex()!.array), golden.index, `LOD${lod} indices`);
    mesh.dispose();
  }
});

test("worst legacy LOD3 tile keeps full area and has no degenerate RTIN triangles", () => {
  const root = new URL("../../../", import.meta.url);
  const manifest = parseManifest(JSON.parse(readFileSync(new URL("world/terrain/runtime/manifest.json", root), "utf8")));
  const bytes = readFileSync(new URL("world/terrain/runtime/1_4.r16", root));
  const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  const heights = decodeTile(buffer, manifest);
  const mesh = buildRtinTerrainMesh(manifest, { x: 1, z: 4 }, heights, TERRAIN_RTIN_TOLERANCE_M[3], rtinErrors(heights, manifest.samples));
  const { area, degenerate } = xzAreaAndDegenerates(mesh);
  assert.equal(degenerate, 0);
  assert.ok(Math.abs(area - manifest.tileSize ** 2) < 0.01, `area ${area}`);
  mesh.dispose();
});


test("RTIN interiors have no T-junction open edges", () => {
  const cliff = curvedCliffHeights(), errors = rtinErrors(cliff, n);
  for (let lod = 1; lod <= 3; lod++) {
    const mesh = buildRtinTerrainMesh(m, { x: 0, z: 0 }, cliff, TERRAIN_RTIN_TOLERANCE_M[lod], errors, lod);
    assert.equal(interiorOpenEdgeCount(mesh), 0, `synthetic cliff LOD${lod}`);
    mesh.dispose();
  }
  const root = new URL("../../../", import.meta.url);
  const { manifest, heights } = realRuntimeTile(root, "1_4");
  const real = buildRtinTerrainMesh(manifest, { x: 1, z: 4 }, heights, TERRAIN_RTIN_TOLERANCE_M[3], rtinErrors(heights, manifest.samples), 3);
  assert.equal(interiorOpenEdgeCount(real), 0, "real tile 1_4 LOD3");
  real.dispose();
});

test("real RTIN neighbours share one geometric boundary polyline across tolerances", () => {
  const root = new URL("../../../", import.meta.url);
  const aTile = realRuntimeTile(root, "3_3");
  const bTile = realRuntimeTile(root, "4_3");
  const a = buildRtinTerrainMesh(aTile.manifest, { x: 3, z: 3 }, aTile.heights, TERRAIN_RTIN_TOLERANCE_M[2], rtinErrors(aTile.heights, aTile.manifest.samples), 2);
  const b = buildRtinTerrainMesh(bTile.manifest, { x: 4, z: 3 }, bTile.heights, TERRAIN_RTIN_TOLERANCE_M[3], rtinErrors(bTile.heights, bTile.manifest.samples), 3);
  const aPoints = boundaryPoints(a, "x1"), bPoints = boundaryPoints(b, "x0");
  assert.ok(maxDeviationFromPolyline(aPoints, bPoints) < 1e-4, `A on B: ${maxDeviationFromPolyline(aPoints, bPoints)} m`);
  assert.ok(maxDeviationFromPolyline(bPoints, aPoints) < 1e-4, `B on A: ${maxDeviationFromPolyline(bPoints, aPoints)} m`);
  a.dispose(); b.dispose();
});
