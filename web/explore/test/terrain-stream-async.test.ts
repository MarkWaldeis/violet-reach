import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";
import { Mesh, MeshBasicMaterial } from "three/webgpu";
import type { TerrainArrays, TerrainBuildRequest, TerrainMeshBuilder } from "../src/terrain-arrays.ts";
import { buildTerrainArrays } from "../src/terrain-mesh-core.ts";
import { buildRtinTerrainArrays, rtinErrors, TERRAIN_RTIN_TOLERANCE_M } from "../src/terrain-rtin-core.ts";
import { TerrainStream } from "../src/terrain-stream.ts";

const manifest = { version: 1 as const, tilesX: 1, tilesZ: 1, tileSize: 512, samples: 17, originX: 0, originZ: 0, minHeight: 0, maxHeight: 100 };

class DeferredBuilder implements TerrainMeshBuilder {
  requests: TerrainBuildRequest[] = [];
  forgotten: string[] = [];
  prioritized: { id: number; priority: number }[] = [];
  #pending = new Map<number, (arrays: TerrainArrays) => void>();

  build(request: TerrainBuildRequest) {
    this.requests.push(request);
    return new Promise<TerrainArrays>((resolve) => this.#pending.set(request.id, resolve));
  }

  forget(tileKey: string) {
    this.forgotten.push(tileKey);
  }

  prioritize(id: number, priority: number) {
    this.prioritized.push({ id, priority });
    const request = this.requests.find((candidate) => candidate.id === id);
    if (request) request.priority = Math.max(request.priority ?? 0, priority);
  }

  arraysFor(request: TerrainBuildRequest) {
    return request.kind === "grid"
      ? buildTerrainArrays(request.manifest, request.coords, request.heights, request.lod)
      : buildRtinTerrainArrays(request.manifest, request.coords, request.heights, TERRAIN_RTIN_TOLERANCE_M[request.lod], rtinErrors(request.heights, request.manifest.samples), request.lod);
  }

  resolve(id: number) {
    const request = this.requests.find((candidate) => candidate.id === id);
    const resolve = this.#pending.get(id);
    assert.ok(request && resolve, `pending request ${id}`);
    this.#pending.delete(id);
    resolve(this.arraysFor(request));
  }

  resolveWhere(kind: "grid" | "rtin", lod: number) {
    const request = this.requests.find((candidate) => candidate.kind === kind && candidate.lod === lod && this.#pending.has(candidate.id));
    assert.ok(request, `${kind} LOD${lod} request`);
    this.resolve(request.id);
  }

  get pendingCount() {
    return this.#pending.size;
  }
}

async function openStream(builder: DeferredBuilder) {
  const material = new MeshBasicMaterial();
  const terrain = new TerrainStream(manifest, new URL("https://terrain.test/manifest.json"), material, { meshBuilder: builder });
  return { material, terrain };
}

function mockFlatTerrain(t: Parameters<Parameters<typeof test>[1]>[0]) {
  t.mock.method(globalThis, "fetch", async () => new Response(new Uint16Array(manifest.samples ** 2).buffer));
}

async function loadAndUpdate(terrain: TerrainStream, x: number) {
  terrain.update(x, 0, 0);
  await setImmediate();
  terrain.update(x, 0, 1);
}

test("async builds keep the tile pending and add its mesh only when arrays arrive", async (t) => {
  mockFlatTerrain(t);
  const builder = new DeferredBuilder();
  const { material, terrain } = await openStream(builder);
  await loadAndUpdate(terrain, 0);

  assert.equal(builder.requests.length, 1);
  assert.equal(builder.requests[0].kind, "grid");
  assert.equal(builder.requests[0].lod, 0);
  assert.equal(terrain.group.children.length, 0, "keine synchrone LOD0-Hauptthread-Blockade");
  assert.ok(terrain.stats.pending > 0);

  builder.resolve(builder.requests[0].id);
  await setImmediate();
  assert.equal(terrain.group.children.length, 0, "Ergebnis wird gebündelt im Streaming-Update eingesetzt");
  terrain.update(0, 0, 2);

  const mesh = terrain.group.children.find((child) => child instanceof Mesh && child.layers.mask !== 0);
  assert.ok(mesh instanceof Mesh);
  assert.equal(mesh.geometry.userData.rtin, undefined);
  assert.equal(terrain.stats.pending, 1, "die passende Reflexionsgeometrie ist noch als aktiver visueller Build offen");
  builder.resolveWhere("rtin", 3);
  await setImmediate();
  terrain.update(0, 0, 3);
  assert.equal(terrain.stats.pending, 0);
  assert.equal(terrain.heightAt(20, 20), 0);
  terrain.dispose();
  material.dispose();
});

test("old geometry stays attached until an async LOD switch resolves, then is disposed after the swap", async (t) => {
  mockFlatTerrain(t);
  const builder = new DeferredBuilder();
  const { material, terrain } = await openStream(builder);
  await loadAndUpdate(terrain, 0);
  builder.resolveWhere("grid", 0);
  await setImmediate();
  terrain.update(0, 0, 2);
  const mesh = terrain.group.children.find((child) => child.position.x === 0 && child.position.z === 0) as Mesh;
  const depth = terrain.group.children.find((child) => child instanceof Mesh && !child.material.colorWrite) as Mesh;
  assert.ok(depth.visible);
  assert.equal(depth.geometry, mesh.geometry);
  const oldGeometry = mesh.geometry;
  let disposed = false;
  oldGeometry.addEventListener("dispose", () => { disposed = true; });

  terrain.update(3000, 0, 3);
  const rtinRequest = builder.requests.find((request) => request.kind === "rtin" && request.lod === 3);
  assert.ok(rtinRequest, "ferner LOD3-Wechsel läuft asynchron");
  assert.equal(mesh.geometry, oldGeometry, "alte Geometrie bleibt während des Worker-Builds sichtbar");
  assert.equal(disposed, false);
  assert.ok(terrain.stats.pending > 0);

  builder.resolve(rtinRequest.id);
  await setImmediate();
  assert.equal(mesh.geometry, oldGeometry, "Auflösung allein tauscht nicht mitten im Frame");
  terrain.update(3000, 0, 4);
  assert.notEqual(mesh.geometry, oldGeometry);
  assert.equal(depth.geometry, mesh.geometry, "depth cannot hold a disposed grid after an asynchronous swap");
  assert.equal(depth.visible, false, "distant terrain does not pay for an extra draw");
  assert.equal(mesh.geometry.userData.rtin, true);
  assert.equal(disposed, true, "ungecachte Grid-Geometrie wird nach dem Swap entsorgt");
  assert.equal(terrain.stats.pending, 0);
  terrain.dispose();
  material.dispose();
});

test("stale async results are cached but not swapped after the wanted LOD changes", async (t) => {
  mockFlatTerrain(t);
  const builder = new DeferredBuilder();
  const { material, terrain } = await openStream(builder);
  await loadAndUpdate(terrain, 3000);
  assert.ok(builder.requests.some((request) => request.kind === "rtin" && request.lod === 3));

  terrain.update(0, 0, 2);
  assert.ok(builder.requests.some((request) => request.kind === "grid" && request.lod === 0));
  builder.resolveWhere("rtin", 3);
  await setImmediate();
  terrain.update(0, 0, 3);
  assert.equal(terrain.group.children.filter((child) => child.position.x === 0 && child.position.z === 0).length, 0, "veraltetes RTIN-Ergebnis erzeugt kein Mesh");

  builder.resolveWhere("grid", 0);
  await setImmediate();
  terrain.update(0, 0, 4);
  const mesh = terrain.group.children.find((child) => child.position.x === 0 && child.position.z === 0) as Mesh;
  assert.ok(mesh instanceof Mesh);
  assert.equal(mesh.geometry.userData.rtin, undefined, "aktuelles LOD0 gewinnt");
  terrain.dispose();
  material.dispose();
});

test("removed tiles forget worker RTIN state and discard late results", async (t) => {
  mockFlatTerrain(t);
  const builder = new DeferredBuilder();
  const { material, terrain } = await openStream(builder);
  await loadAndUpdate(terrain, 0);
  assert.equal(builder.requests.length, 1);

  terrain.update(10000, 0, 2);
  assert.deepEqual(builder.forgotten, ["0_0"]);
  builder.resolve(builder.requests[0].id);
  await setImmediate();
  terrain.update(10000, 0, 3);
  assert.equal(terrain.group.children.length, 0);
  assert.equal(terrain.stats.total, 0);
  terrain.dispose();
  material.dispose();
});


test("a tileless cheap coarse grid still builds synchronously while its reflection stays async", async (t) => {
  mockFlatTerrain(t);
  const builder = new DeferredBuilder();
  const material = new MeshBasicMaterial();
  const terrain = new TerrainStream(manifest, new URL("https://terrain.test/manifest.json"), material, { meshBuilder: builder, terrainMesh: "grid" });
  await loadAndUpdate(terrain, 3000);

  const mesh = terrain.group.children.find((child) => child.position.x === 0 && child.position.z === 0) as Mesh;
  assert.ok(mesh instanceof Mesh, "LOD3-Grid wird nicht durch die Worker-Roundtrip-Latenz verzögert");
  assert.equal(mesh.geometry.name.endsWith("LOD3"), true);
  assert.equal(builder.requests.length, 1, "nur die Reflexionsgeometrie geht in den Worker");
  assert.equal(builder.requests[0].kind, "grid");
  assert.equal(builder.requests[0].lod, 3);
  assert.equal(terrain.stats.pending, 1);
  builder.resolve(builder.requests[0].id);
  await setImmediate();
  terrain.update(3000, 0, 2);
  assert.equal(terrain.stats.pending, 0);
  terrain.dispose();
  material.dispose();
});


test("a direct need raises a queued prewarm request to direct priority", async (t) => {
  mockFlatTerrain(t);
  const builder = new DeferredBuilder();
  const { material, terrain } = await openStream(builder);
  await terrain.preloadSlice({ minX: 0, minZ: 0, maxX: 100, maxZ: 100 });
  terrain.update(0, 0, 0);
  builder.resolveWhere("grid", 0);
  await setImmediate();
  terrain.update(0, 0, 1);
  terrain.update(0, 0, 2);

  const prewarm = builder.requests.find((request) => request.kind === "rtin" && request.lod === 1);
  assert.ok(prewarm);
  assert.equal(prewarm.priority, 0);

  terrain.update(1700, 0, 3);
  assert.deepEqual(builder.prioritized, [{ id: prewarm.id, priority: 100 }]);
  assert.equal(prewarm.priority, 100);
  terrain.update(1700, 0, 4);
  assert.ok(builder.requests.some((request) => request.kind === "rtin" && request.lod === 3), "umgewidmete LOD1 zählt nicht mehr als reiner Prewarm-Backlog");

  builder.resolve(prewarm.id);
  await setImmediate();
  terrain.update(1700, 0, 5);
  const mesh = terrain.group.children.find((child) => child.position.x === 0 && child.position.z === 0) as Mesh;
  assert.equal(mesh.geometry.userData.rtin, true);
  assert.equal(mesh.geometry.name.endsWith("LOD1"), true);
  terrain.dispose();
  material.dispose();
});

test("automatic prewarm keeps at most two worker requests outstanding but explicit drain does not", async (t) => {
  mockFlatTerrain(t);
  const builder = new DeferredBuilder();
  const { material, terrain } = await openStream(builder);
  await terrain.preloadSlice({ minX: 0, minZ: 0, maxX: 100, maxZ: 100 });
  terrain.update(0, 0, 0);
  builder.resolveWhere("grid", 0);
  await setImmediate();
  terrain.update(0, 0, 1);
  terrain.update(0, 0, 2);
  terrain.update(0, 0, 3);

  let rtinRequests = builder.requests.filter((request) => request.kind === "rtin");
  assert.deepEqual(rtinRequests.map((request) => request.lod), [1, 2], "automatischer Prewarm ist auf zwei ausstehende Builds begrenzt");

  builder.resolveWhere("rtin", 1);
  await setImmediate();
  terrain.update(0, 0, 4);
  rtinRequests = builder.requests.filter((request) => request.kind === "rtin");
  assert.deepEqual(rtinRequests.map((request) => request.lod), [1, 2, 3], "nach einem Abschluss wird genau ein weiterer Prewarm nachgelegt");
  terrain.dispose();
  material.dispose();
});

test("RTIN prewarm uses the async builder and remains awaitable", async (t) => {
  mockFlatTerrain(t);
  const builder = new DeferredBuilder();
  const { material, terrain } = await openStream(builder);
  await terrain.preloadSlice({ minX: 0, minZ: 0, maxX: 100, maxZ: 100 });
  terrain.update(0, 0, 0);

  let settled = false;
  const prewarm = terrain.prewarmRtin().then(() => { settled = true; });
  await setImmediate();
  assert.equal(settled, false);
  for (const lod of [1, 2, 3]) assert.ok(builder.requests.some((request) => request.kind === "rtin" && request.lod === lod), `RTIN LOD${lod} angefragt`);

  for (const lod of [1, 2, 3]) builder.resolveWhere("rtin", lod);
  await prewarm;
  assert.equal(settled, true);
  assert.equal(builder.pendingCount, 1, "nur der sichtbare LOD0-Grid-Build ist noch offen");

  builder.resolveWhere("grid", 0);
  await setImmediate();
  terrain.update(0, 0, 1);
  assert.equal(terrain.stats.pending, 0);
  terrain.dispose();
  material.dispose();
});
