import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";
import { Mesh, MeshBasicMaterial } from "three/webgpu";
import { REFLECTION_LAYER } from "../src/quality.ts";
import { TerrainStream } from "../src/terrain-stream.ts";

test("tiles use the redirected manifest directory, throttle requests, and dispose on eviction", async (t) => {
  const requested: string[] = [];
  const manifestUrl = new URL("https://terrain.test/manifest.json");
  const material = new MeshBasicMaterial();
  const m = {
    version: 1, tilesX: 16, tilesZ: 8, tileSize: 512, samples: 17,
    originX: 0, originZ: 0, minHeight: 10, maxHeight: 20,
  };
  t.mock.method(globalThis, "fetch", async (url: URL) => {
    if (url.href === manifestUrl.href) {
      const response = Response.json(m);
      Object.defineProperty(response, "url", { value: "https://cdn.terrain.test/world/v1/manifest.json" });
      return response;
    }
    requested.push(url.href);
    return new Response(new ArrayBuffer(m.samples ** 2 * 2));
  });
  const terrain = await TerrainStream.open(manifestUrl, material);
  terrain.update(200, 200, performance.now());
  assert.equal(requested.length, 12);
  assert.ok(terrain.stats.pending > 0);
  assert.equal(requested[0], "https://cdn.terrain.test/world/v1/0_0.r16");
  await setImmediate();
  terrain.update(200, 200, performance.now());
  assert.equal(terrain.heightAt(200, 200), 10);
  const mesh = terrain.group.children[0];
  assert.ok(mesh instanceof Mesh);
  let meshDisposed = false, geometryDisposed = false;
  mesh.addEventListener("dispose", () => { meshDisposed = true; });
  mesh.geometry.addEventListener("dispose", () => { geometryDisposed = true; });
  terrain.update(8000, 200, performance.now());
  assert.ok(!terrain.group.children.includes(mesh));
  assert.ok(meshDisposed && geometryDisposed);
  terrain.dispose();
  material.dispose();
});

test("slice tiles preload at full resolution, are prioritised and leave backdrop coarse", async (t) => {
  const m = { version: 1 as const, tilesX: 8, tilesZ: 8, tileSize: 512, samples: 257, originX: 0, originZ: 0, minHeight: 0, maxHeight: 65535 };
  const requested: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: URL) => {
    requested.push(url.pathname);
    const data = new Uint16Array(m.samples ** 2);
    data[1 * m.samples + 1] = 100;
    return new Response(data.buffer);
  });
  const material = new MeshBasicMaterial();
  const terrain = new TerrainStream(m, new URL("https://terrain.test/manifest.json"), material);
  await terrain.preloadSlice({ minX: 512, minZ: 512, maxX: 600, maxZ: 600 });
  assert.deepEqual(requested, ["/1_1.r16"]);
  assert.equal(terrain.fullHeightAt(514, 514), 100);
  terrain.update(0, 0, 0);
  assert.equal(terrain.heightAt(514, 514), 0);
  assert.equal(terrain.fullHeightAt(514, 514), 100);
  const sliceMesh = terrain.group.children[0] as Mesh;
  assert.equal(sliceMesh.position.x, 512);
  assert.equal(sliceMesh.geometry.attributes.position.count, 129 ** 2 + 8, "flat shared edges reduce the LOD0 zipper to corner vertices");
  await setImmediate();
  terrain.update(0, 0, 1);
  const backdrop = terrain.group.children.find((mesh) => mesh.position.x === 0 && mesh.position.z === 0) as Mesh;
  assert.equal(backdrop.geometry.userData.rtin, true, "coarse backdrop defaults to RTIN");
  assert.ok(backdrop.geometry.name.endsWith("LOD3"));
  terrain.dispose(); material.dispose();
});

test("high-relief backdrop tiles build one step finer and reliefrefine=off keeps uniform LOD3", async (t) => {
  const m = { version: 1 as const, tilesX: 8, tilesZ: 8, tileSize: 512, samples: 257, originX: 0, originZ: 0, minHeight: 0, maxHeight: 1000 };
  t.mock.method(globalThis, "fetch", async (url: URL) => {
    const data = new Uint16Array(m.samples ** 2);
    if (url.pathname.endsWith("/0_0.r16")) {
      for (let z = 0; z < m.samples; z++) for (let x = 128; x < m.samples; x++) data[z * m.samples + x] = 8000;
    }
    return new Response(data.buffer);
  });

  const buildFirstBackdrop = async (reliefRefine?: boolean) => {
    const material = new MeshBasicMaterial();
    const terrain = new TerrainStream(m, new URL("https://terrain.test/manifest.json"), material, { reliefRefine, terrainMesh: "grid" });
    await terrain.preloadSlice({ minX: 1024, minZ: 1024, maxX: 1100, maxZ: 1100 });
    terrain.update(0, 0, 0);
    await setImmediate();
    for (let i = 1; i <= 3; i++) terrain.update(0, 0, i);
    const mesh = terrain.group.children.find((child) => child.position.x === 0 && child.position.z === 0) as Mesh | undefined;
    assert.ok(mesh, "nahe Kulissenkachel 0_0 wurde gebaut");
    const count = mesh.geometry.attributes.position.count;
    terrain.dispose(); material.dispose();
    return count;
  };

  assert.equal(await buildFirstBackdrop(), 33 ** 2 + 24, "hohes Relief wird LOD2 statt LOD3");
  assert.equal(await buildFirstBackdrop(false), 17 ** 2 + 24, "diagnostisch abgeschaltet bleibt die alte LOD3-Kulisse");
});

test("extreme residual relief uses the bounded second refinement step to LOD1", async (t) => {
  const m = { version: 1 as const, tilesX: 8, tilesZ: 8, tileSize: 512, samples: 257, originX: 0, originZ: 0, minHeight: 0, maxHeight: 1000 };
  t.mock.method(globalThis, "fetch", async (url: URL) => {
    const data = new Uint16Array(m.samples ** 2);
    if (url.pathname.endsWith("/0_0.r16")) {
      for (let z = 0; z < m.samples; z++) for (let x = 128; x < m.samples; x++) data[z * m.samples + x] = 10000;
    }
    return new Response(data.buffer);
  });
  const material = new MeshBasicMaterial();
  const terrain = new TerrainStream(m, new URL("https://terrain.test/manifest.json"), material, { terrainMesh: "grid" });
  await terrain.preloadSlice({ minX: 1024, minZ: 1024, maxX: 1100, maxZ: 1100 });
  terrain.update(0, 0, 0);
  await setImmediate();
  for (let i = 1; i <= 3; i++) terrain.update(0, 0, i);
  const mesh = terrain.group.children.find((child) => child.position.x === 0 && child.position.z === 0) as Mesh | undefined;
  assert.equal(mesh?.geometry.attributes.position.count, 65 ** 2 + 24, "extremer LOD2-Restfehler wird LOD1");
  terrain.dispose(); material.dispose();
});

test("stream readiness includes unfinished LOD refinement and clears after all geometry is built", async (t) => {
  const m = { version: 1 as const, tilesX: 2, tilesZ: 2, tileSize: 512, samples: 17, originX: 0, originZ: 0, minHeight: 0, maxHeight: 10 };
  t.mock.method(globalThis, "fetch", async () => new Response(new ArrayBuffer(m.samples ** 2 * 2)));
  const material = new MeshBasicMaterial(), terrain = new TerrainStream(m, new URL("https://terrain.test/manifest.json"), material);
  assert.equal(terrain.stats.pending, 0);
  terrain.update(10, 10, 0);
  assert.ok(terrain.stats.pending > 0);
  await setImmediate();
  for (let i = 0; i < 8; i++) terrain.update(10, 10, i + 1);
  assert.equal(terrain.stats.pending, 0);
  assert.equal(terrain.stats.lods.reduce((a, b) => a + b, 0), terrain.stats.total);
  terrain.dispose(); material.dispose();
});


test("RTIN LOD and reflection meshes share cached geometry and dispose it once", async (t) => {
  const m = { version: 1 as const, tilesX: 4, tilesZ: 1, tileSize: 512, samples: 65, originX: 0, originZ: 0, minHeight: 0, maxHeight: 100 };
  t.mock.method(globalThis, "fetch", async () => new Response(new Uint16Array(m.samples ** 2).fill(13107).buffer));
  const material = new MeshBasicMaterial();
  const reflectionMaterial = new MeshBasicMaterial();
  const terrain = new TerrainStream(m, new URL("https://terrain.test/manifest.json"), material, { reflectionMaterial });
  await terrain.preloadHeights({ minX: 0, minZ: 0, maxX: 10, maxZ: 10 });
  const directTile = () => terrain.group.children.find((child) => child.position.x === 0 && child.position.z === 0 && child.castShadow) as Mesh | undefined;

  terrain.update(1600, 256, 0);
  const mesh = directTile();
  assert.ok(mesh, "pinned tile is active");
  const depth = terrain.group.children.find((child) => child instanceof Mesh && child.position.equals(mesh.position) && !child.material.colorWrite) as Mesh | undefined;
  assert.ok(depth && depth.renderOrder < mesh.renderOrder && !depth.castShadow);
  assert.equal(depth.geometry, mesh.geometry);
  assert.equal(depth.layers.isEnabled(REFLECTION_LAYER), false);
  assert.ok(mesh.geometry.name.endsWith("LOD1"), `initial geometry ${mesh.geometry.name}`);
  assert.ok(terrain.rtinPrewarmStats.pending > 0, "RTIN prewarm work is queued");
  await terrain.prewarmRtin();
  assert.equal(terrain.rtinPrewarmStats.pending, 0, "explicit drain empties the prewarm queue");
  const lod1 = mesh.geometry;
  let lod1Disposals = 0;
  const disposeLod1 = lod1.dispose.bind(lod1);
  lod1.dispose = () => { lod1Disposals++; disposeLod1(); };

  terrain.update(2600, 256, 1);
  assert.ok(mesh.geometry.name.endsWith("LOD2"), `switched geometry ${mesh.geometry.name}`);
  assert.notEqual(mesh.geometry, lod1);
  assert.equal(depth.geometry, mesh.geometry, "prepass tracks the direct LOD, not the mirror LOD");
  terrain.update(1600, 256, 2);
  assert.equal(mesh.geometry, lod1, "LOD1 switch reuses the cached object");
  assert.equal(lod1Disposals, 0, "cached LOD1 is not disposed during swaps");

  const reflection = terrain.group.children.find((child) => child.position.x === 0 && child.position.z === 0 && child.layers.isEnabled(REFLECTION_LAYER)) as Mesh | undefined;
  assert.ok(reflection, "reflection mesh exists");
  assert.equal(reflection.material, reflectionMaterial, "reflection proxy keeps its permanent lightweight material");
  assert.equal(mesh.material, material, "direct terrain keeps the main material");
  terrain.update(3600, 256, 3);
  assert.ok(mesh.geometry.name.endsWith("LOD3"), `far geometry ${mesh.geometry.name}`);
  assert.equal(mesh.geometry, reflection.geometry, "same-LOD direct and reflection RTIN meshes share one geometry object");
  let sharedDisposals = 0;
  const disposeShared = reflection.geometry.dispose.bind(reflection.geometry);
  reflection.geometry.dispose = () => { sharedDisposals++; disposeShared(); };
  terrain.dispose();
  assert.equal(lod1Disposals, 1, "cached direct geometry is disposed exactly once on removal");
  assert.equal(sharedDisposals, 1, "shared reflection geometry is disposed exactly once on removal");
  material.dispose();
  reflectionMaterial.dispose();
});

test("RTIN prewarm queue drains through indexed compaction without losing work", async (t) => {
  const m = { version: 1 as const, tilesX: 24, tilesZ: 1, tileSize: 64, samples: 17, originX: 0, originZ: 0, minHeight: 0, maxHeight: 10 };
  t.mock.method(globalThis, "fetch", async () => new Response(new ArrayBuffer(m.samples ** 2 * 2)));
  const material = new MeshBasicMaterial(), terrain = new TerrainStream(m, new URL("https://terrain.test/manifest.json"), material);
  await terrain.preloadHeights({ minX: 0, minZ: 0, maxX: m.tilesX * m.tileSize - 1, maxZ: m.tileSize - 1 });
  terrain.update(768, 32, 0);
  assert.ok(terrain.rtinPrewarmStats.pending >= 64, `enough queued builds to compact: ${terrain.rtinPrewarmStats.pending}`);
  await terrain.prewarmRtin();
  assert.equal(terrain.rtinPrewarmStats.pending, 0);
  assert.ok(terrain.rtinPrewarmStats.builds > 0, "valid queued builds were retained while stale entries were skipped");
  terrain.dispose(); material.dispose();
});

test("resetStreamingState forgets terrain LOD hysteresis for order-independent captures", async (t) => {
  const m = { version: 1 as const, tilesX: 8, tilesZ: 1, tileSize: 256, samples: 17, originX: 0, originZ: 0, minHeight: 0, maxHeight: 10 };
  t.mock.method(globalThis, "fetch", async () => new Response(new ArrayBuffer(m.samples ** 2 * 2)));
  const material = new MeshBasicMaterial(), terrain = new TerrainStream(m, new URL("https://terrain.test/manifest.json"), material);
  const settle = async (x: number, start: number) => {
    for (let i = 0; i < 32; i++) {
      terrain.update(x, 10, start + i);
      await setImmediate();
    }
    assert.equal(terrain.stats.pending, 0);
  };
  const tile4 = () => {
    const mesh = terrain.group.children.find((child) => child.position.x === 1024) as Mesh | undefined;
    assert.ok(mesh, "Kachel 4 ist aktiv");
    return mesh.geometry.attributes.position.count;
  };

  await settle(10, 0);
  const coarse = tile4();
  await settle(350, 100);
  assert.equal(tile4(), coarse, "674 m bleibt innerhalb der 90-m-Hysterese bei LOD1");
  terrain.resetStreamingState();
  await settle(350, 200);
  assert.ok(tile4() > coarse, "kalte Neubewertung wählt bei 674 m wieder das feinere LOD0");
  terrain.dispose(); material.dispose();
});

test("slice preload surfaces missing tiles", async (t) => {
  t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 404 }));
  const material = new MeshBasicMaterial();
  const terrain = new TerrainStream({ version: 1, tilesX: 1, tilesZ: 1, tileSize: 512, samples: 17, originX: 0, originZ: 0, minHeight: 0, maxHeight: 10 }, new URL("https://terrain.test/manifest.json"), material);
  await assert.rejects(terrain.preloadSlice({ minX: 0, minZ: 0, maxX: 10, maxZ: 10 }), /HTTP 404/);
  terrain.dispose(); material.dispose();
});

test("render and full-resolution ground share unmodified exported heights", async (t) => {
  const m = { version: 1 as const, tilesX: 3, tilesZ: 1, tileSize: 128, samples: 65, originX: 0, originZ: 0, minHeight: 0, maxHeight: 100 };
  t.mock.method(globalThis, "fetch", async () => new Response(new Uint16Array(m.samples ** 2).fill(13107).buffer));
  const material = new MeshBasicMaterial(), terrain = new TerrainStream(m, new URL("https://terrain.test/manifest.json"), material);
  const bounds = { minX: 0, minZ: 0, maxX: 384, maxZ: 128 };
  await terrain.preloadSlice(bounds);
  assert.equal(terrain.fullHeightAt(128, 64), 20);
  terrain.update(128, 64, 0);
  terrain.update(128, 64, 1);
  assert.ok(Math.abs(terrain.heightAt(128, 64)! - terrain.fullHeightAt(128, 64)!) < 0.00001);
  terrain.dispose(); material.dispose();
});

test("maxHeightInRect finds pinned full-resolution maxima and refuses incomplete coverage", async (t) => {
  const m = { version: 1 as const, tilesX: 2, tilesZ: 1, tileSize: 128, samples: 65, originX: 0, originZ: 0, minHeight: 0, maxHeight: 100 };
  t.mock.method(globalThis, "fetch", async () => {
    const data = new Uint16Array(m.samples ** 2);
    data[32 * m.samples + 16] = 20000;
    data[32 * m.samples + 40] = 60000;
    return new Response(data.buffer);
  });
  const material = new MeshBasicMaterial(), terrain = new TerrainStream(m, new URL("https://terrain.test/manifest.json"), material);
  await terrain.preloadSlice({ minX: 0, minZ: 0, maxX: 100, maxZ: 100 });
  const low = terrain.maxHeightInRect(0, 0, 40, 64)!;
  const high = terrain.maxHeightInRect(0, 0, 120, 64)!;
  assert.ok(low > 30 && low < 31, `nur der erste Gipfel liegt im engen Rechteck: ${low}`);
  assert.ok(high > 91 && high < 92, `das weitere Rechteck enthält den höheren Gipfel: ${high}`);
  assert.equal(terrain.maxHeightInRect(0, 0, 200, 64), undefined, "fehlende Nachbarkachel ist nicht konservativ genug");
  terrain.dispose(); material.dispose();
});

test("preloadSlice supports extra zone bounds and streams them at close LOD", async (t) => {
  const m = { version: 1 as const, tilesX: 4, tilesZ: 1, tileSize: 512, samples: 65, originX: 0, originZ: 0, minHeight: 0, maxHeight: 100 };
  const requested: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: URL) => {
    requested.push(url.pathname);
    return new Response(new Uint16Array(m.samples ** 2).buffer);
  });
  const material = new MeshBasicMaterial(), terrain = new TerrainStream(m, new URL("https://terrain.test/manifest.json"), material);
  await terrain.preloadSlice({ minX: 0, minZ: 0, maxX: 200, maxZ: 200 }, [{ minX: 1536, minZ: 0, maxX: 1800, maxZ: 200 }]);
  assert.deepEqual(requested.sort(), ["/0_0.r16", "/3_0.r16"]);
  terrain.update(1600, 100, 0);
  const zoneTile = terrain.group.children.find((child) => child.position.x === 1536 && child.castShadow) as Mesh | undefined;
  assert.ok(zoneTile, "extra zone tile is active");
  assert.ok(zoneTile.geometry.name.endsWith("LOD0"), `extra zone tile near camera uses LOD0, got ${zoneTile.geometry.name}`);
  terrain.dispose(); material.dispose();
});

test("exploreAllTerrain upgrades out-of-slice tiles directly under the player to LOD0 while keeping distant backdrop LOD3", async (t) => {
  const m = { version: 1 as const, tilesX: 4, tilesZ: 1, tileSize: 512, samples: 65, originX: 0, originZ: 0, minHeight: 0, maxHeight: 100 };
  t.mock.method(globalThis, "fetch", async () => new Response(new Uint16Array(m.samples ** 2).buffer));
  const material = new MeshBasicMaterial();
  const terrain = new TerrainStream(m, new URL("https://terrain.test/manifest.json"), material, { exploreAllTerrain: true });
  await terrain.preloadSlice({ minX: 0, minZ: 0, maxX: 200, maxZ: 200 });
  terrain.update(1800, 256, 0);
  await setImmediate();
  for (let i = 1; i <= 5; i++) terrain.update(1800, 256, i);
  const underPlayer = terrain.group.children.find((child) => child.position.x === 1536 && child.castShadow) as Mesh | undefined;
  const neighbor = terrain.group.children.find((child) => child.position.x === 1024 && child.castShadow) as Mesh | undefined;
  assert.ok(underPlayer?.geometry.name.endsWith("LOD0"), `expected LOD0 under player, got ${underPlayer?.geometry.name}`);
  assert.ok(neighbor?.geometry.name.endsWith("LOD1"), `expected LOD1 on close neighbor, got ${neighbor?.geometry.name}`);
  terrain.dispose(); material.dispose();
});
