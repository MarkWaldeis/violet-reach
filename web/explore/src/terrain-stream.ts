import { Group, Material, Mesh, type BufferGeometry } from "three/webgpu";
import {
  chooseLOD, decodeTile, parseManifest, sampleTile, selectTiles, tileKey, worldTile,
  type HeightTile, type TerrainManifest, type TileCoords,
} from "./heightfield.ts";
import { buildTerrainMesh, heightLODError, lodStride, reflectionTileLOD, reflectsTile, reliefRefinedLOD, stitchedHeight, TERRAIN_RELIEF_REFINE } from "./terrain-mesh.ts";
import { buildRtinTerrainMesh, rtinErrors, TERRAIN_RTIN_TOLERANCE_M } from "./terrain-rtin.ts";
import { REFLECTION_LAYER } from "./quality.ts";
import { type Bounds } from "./slice.ts";

const FETCH_LIMIT = 12;
const ACTIVE_LIMIT = 180;
const BUILD_LIMIT = 2;
const RETRIES = 2;

export interface TerrainStreamOptions {
  /** Refine only high-relief LOD3 backdrop tiles one step; default true. `?reliefrefine=0` disables. */
  reliefRefine?: boolean;
  /** Adaptive RTIN coarse meshes by default; `?terrainmesh=grid` restores fixed-stride grids. */
  terrainMesh?: "rtin" | "grid";
  /** Permanent material for reflection-only terrain proxies; defaults to the main terrain material. */
  reflectionMaterial?: Material;
  /** Upgrade out-of-slice tiles right under/around the player to crisp close LODs for full-map flight and walking. */
  exploreAllTerrain?: boolean;
}

interface Tile {
  key: string;
  coords: TileCoords;
  wantedLOD: number;
  baseLOD?: number;
  distanceM?: number;
  reliefErrorM?: number;
  reliefTargetErrorM?: number;
  rtinErrors?: Float32Array;
  rtinGeometries?: Map<number, BufferGeometry>;
  lod?: number;
  reflected?: boolean;
  data?: HeightTile;
  mesh?: Mesh<BufferGeometry, Material>;
  reflectionMesh?: Mesh<BufferGeometry, Material>;
  pending?: AbortController;
  attempts: number;
  retryAt: number;
}

export class TerrainStream {
  readonly group = new Group();
  readonly manifest: TerrainManifest;
  #url: URL;
  #material: Material;
  #reflectionMaterial: Material;
  #active = new Map<string, Tile>();
  #inFlight = 0;
  #last = { x: Infinity, z: Infinity };
  #slice?: Bounds;
  #extraSlices: Bounds[] = [];
  #pinned = new Map<string, HeightTile>();
  /** QA-only one-shot flag: recompute the next wanted LODs without path-dependent hysteresis. */
  #coldLOD = false;
  #reliefRefine: boolean;
  #terrainMesh: "rtin" | "grid";
  #exploreAllTerrain: boolean;
  #tileKeys = new Map<number, Map<number, string>>();
  #rtinPrewarmQueue: { tile: Tile; lod: number; id: string }[] = [];
  #rtinPrewarmQueueStart = 0;
  #rtinPrewarmQueued = new Set<string>();
  #rtinPrewarmBuilds = 0;
  #rtinPrewarmMs = 0;

  constructor(manifest: TerrainManifest, url: URL, material: Material, options: TerrainStreamOptions = {}) {
    this.manifest = manifest;
    this.#url = url;
    this.#material = material;
    this.#reflectionMaterial = options.reflectionMaterial ?? material;
    this.#reliefRefine = options.reliefRefine ?? true;
    this.#terrainMesh = options.terrainMesh ?? "rtin";
    this.#exploreAllTerrain = options.exploreAllTerrain ?? false;
  }

  static async open(url: URL, material: Material, options: TerrainStreamOptions = {}) {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`Gelände-Manifest: HTTP ${response.status}`);
    return new TerrainStream(parseManifest(await response.json()), new URL(response.url || url.href), material, options);
  }

  #keyFor(x: number, z: number) {
    let column = this.#tileKeys.get(x);
    if (!column) {
      column = new Map();
      this.#tileKeys.set(x, column);
    }
    let key = column.get(z);
    if (key === undefined) {
      key = tileKey({ x, z });
      column.set(z, key);
    }
    return key;
  }

  async preloadSlice(bounds: Bounds, extraBounds: readonly Bounds[] = []) {
    this.#slice = bounds;
    this.#extraSlices = [...extraBounds];
    await this.preloadHeights(bounds);
    for (const extra of this.#extraSlices) {
      await this.preloadHeights(extra);
    }
  }

  async preloadHeights(bounds: Bounds, fetchLimit = FETCH_LIMIT) {
    const m = this.manifest;
    const from = worldTile(m, bounds.minX, bounds.minZ), to = worldTile(m, bounds.maxX, bounds.maxZ);
    const pending: TileCoords[] = [];
    for (let z = from.z; z <= to.z; z++) for (let x = from.x; x <= to.x; x++) pending.push({ x, z });
    await Promise.all(Array.from({ length: Math.min(fetchLimit, pending.length) }, async () => {
      for (let coords = pending.shift(); coords; coords = pending.shift()) {
        const key = this.#keyFor(coords.x, coords.z);
        if (this.#pinned.has(key)) continue;
        const response = await fetch(new URL(`${key}.r16`, this.#url));
        if (!response.ok) throw new Error(`Slice-Kachel ${key}: HTTP ${response.status}`);
        this.#pinned.set(key, decodeTile(await response.arrayBuffer(), m));
      }
    }));
  }

  fullHeightAt(x: number, z: number): number | undefined {
    const m = this.manifest;
    const coords = worldTile(m, x, z), key = this.#keyFor(coords.x, coords.z);
    const data = this.#pinned.get(key) ?? this.#active.get(key)?.data;
    if (!data) return undefined;
    return sampleTile(data, m.samples, 1, (x - m.originX) / m.tileSize - coords.x, (z - m.originZ) / m.tileSize - coords.z);
  }

  maxHeightInRect(minX: number, minZ: number, maxX: number, maxZ: number): number | undefined {
    const m = this.manifest;
    const from = worldTile(m, minX, minZ), to = worldTile(m, maxX, maxZ);
    let max = -Infinity, missing = false, found = false;
    for (let tz = from.z; tz <= to.z; tz++) for (let tx = from.x; tx <= to.x; tx++) {
      const key = this.#keyFor(tx, tz);
      const data = this.#pinned.get(key) ?? this.#active.get(key)?.data;
      if (!data) { missing = true; continue; }
      const x0 = m.originX + tx * m.tileSize, z0 = m.originZ + tz * m.tileSize;
      const n = m.samples, last = n - 1;
      const ix0 = Math.max(0, Math.floor((minX - x0) / m.tileSize * last) - 1);
      const ix1 = Math.min(last, Math.ceil((maxX - x0) / m.tileSize * last) + 1);
      const iz0 = Math.max(0, Math.floor((minZ - z0) / m.tileSize * last) - 1);
      const iz1 = Math.min(last, Math.ceil((maxZ - z0) / m.tileSize * last) + 1);
      if (ix1 < ix0 || iz1 < iz0) continue;
      found = true;
      for (let iz = iz0; iz <= iz1; iz++) {
        const row = iz * n;
        for (let ix = ix0; ix <= ix1; ix++) {
          const h = data[row + ix];
          if (h > max) max = h;
        }
      }
    }
    return missing || !found ? undefined : max;
  }

  get rtinPrewarmStats() {
    return { builds: this.#rtinPrewarmBuilds, milliseconds: this.#rtinPrewarmMs, pending: this.#rtinPrewarmQueue.length - this.#rtinPrewarmQueueStart };
  }

  /** Drain all queued adaptive-terrain geometry builds before interactive startup or QA captures. */
  async prewarmRtin() {
    while (this.#rtinPrewarmQueue.length - this.#rtinPrewarmQueueStart > 0) {
      if (this.#buildNextRtinPrewarm()) await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
  }

  /** Forget path-dependent LOD hysteresis; the next update chooses LODs as if the tiles were first seen. */
  resetStreamingState() {
    this.#coldLOD = true;
    this.#last = { x: Infinity, z: Infinity };
  }

  update(x: number, z: number, now: number) {
    const updateStartedAt = performance.now();
    if (Math.hypot(x - this.#last.x, z - this.#last.z) >= Math.min(24, this.manifest.tileSize / 2)) {
      this.#last = { x, z };
      const coldLOD = this.#coldLOD;
      this.#coldLOD = false;
      const wanted = new Map<string, Tile>();
      const candidates = selectTiles(this.manifest, x, z, this.#slice ? 8000 : undefined);
      for (const key of this.#pinned.keys()) {
        if (!candidates.some((t) => this.#keyFor(t.coords.x, t.coords.z) === key)) {
          const [tx, tz] = key.split("_").map(Number);
          candidates.push({ coords: { x: tx, z: tz }, distance: Math.hypot(tx * this.manifest.tileSize + this.manifest.originX - x, tz * this.manifest.tileSize + this.manifest.originZ - z) });
        }
      }
      candidates.sort((a, b) => Number(this.#pinned.has(this.#keyFor(b.coords.x, b.coords.z))) - Number(this.#pinned.has(this.#keyFor(a.coords.x, a.coords.z))) || a.distance - b.distance);
      for (const { coords, distance } of candidates.slice(0, this.#slice ? 256 : ACTIVE_LIMIT)) {
        const key = this.#keyFor(coords.x, coords.z);
        const tile = this.#active.get(key) ?? { key, coords, attempts: 0, retryAt: 0, wantedLOD: 0, data: this.#pinned.get(key) };
        const inSlice = this.#tileIntersectsSlice(coords);
        const chosenLOD = chooseLOD(distance, coldLOD ? undefined : tile.lod);
        tile.distanceM = distance;
        if (this.#slice && !inSlice) {
          if (this.#pinned.has(key)) {
            tile.baseLOD = Math.max(1, chosenLOD);
          } else if (this.#exploreAllTerrain && distance === 0) {
            tile.baseLOD = 0;
          } else if (this.#exploreAllTerrain && distance < 350) {
            tile.baseLOD = Math.max(1, chosenLOD);
          } else {
            tile.baseLOD = 3;
          }
        } else {
          tile.baseLOD = chosenLOD;
        }
        tile.wantedLOD = this.#withReliefRefine(tile, coldLOD ? undefined : tile.lod);
        if (tile.data) this.#scheduleRtinPrewarm(tile);
        wanted.set(key, tile);
      }
      for (const [key, tile] of this.#active) {
        if (!wanted.has(key)) this.#remove(tile);
      }
      this.#active = wanted;
    }

    let built = 0;
    for (const tile of this.#active.values()) {
      if (tile.data) {
        if (tile.lod !== tile.wantedLOD && built < BUILD_LIMIT && (built === 0 || performance.now() - updateStartedAt < 4)) {
          this.#build(tile);
          built++;
        }
      } else if (!tile.pending && this.#inFlight < FETCH_LIMIT && tile.attempts <= RETRIES && tile.retryAt <= now) {
        void this.#load(tile);
      }
    }
    if (built === 0) this.#buildNextRtinPrewarm();
  }

  heightAt(x: number, z: number): number | undefined {
    const m = this.manifest;
    const coords = worldTile(m, x, z);
    const tile = this.#active.get(this.#keyFor(coords.x, coords.z));
    if (!tile?.data || tile.lod === undefined) return undefined;
    const u = (x - m.originX) / m.tileSize - coords.x, v = (z - m.originZ) / m.tileSize - coords.z;
    if (tile.mesh) {
      if (tile.mesh.geometry.userData.rtin) return sampleTile(tile.data, m.samples, 1, u, v);
      const edge = stitchedHeight(tile.mesh.geometry, u * m.tileSize, v * m.tileSize);
      if (edge !== undefined) return edge;
    }
    return sampleTile(tile.data, m.samples, lodStride(m, tile.lod), u, v);
  }

  failedAt(x: number, z: number) {
    const coords = worldTile(this.manifest, x, z);
    const tile = this.#active.get(this.#keyFor(coords.x, coords.z));
    return !!tile && !tile.data && !tile.pending && tile.attempts > RETRIES;
  }

  get stats() {
    const lods = [0, 0, 0, 0];
    let failed = 0, pending = 0;
    for (const tile of this.#active.values()) {
      if (tile.lod !== undefined) lods[tile.lod]++;
      if (tile.pending || tile.lod !== tile.wantedLOD) pending++;
      if (tile.attempts > RETRIES && !tile.data && !tile.pending) failed++;
    }
    return { lods, total: this.#active.size, failed, pending };
  }

  dispose() {
    for (const tile of this.#active.values()) this.#remove(tile);
    this.#active.clear();
    this.#pinned.clear();
    this.#rtinPrewarmQueue.length = 0;
    this.#rtinPrewarmQueueStart = 0;
    this.#rtinPrewarmQueued.clear();
    this.#tileKeys.clear();
    this.#last = { x: Infinity, z: Infinity };
  }

  #withReliefRefine(tile: Tile, currentLOD = tile.lod) {
    const baseLOD = tile.baseLOD ?? tile.wantedLOD;
    if (this.#terrainMesh === "rtin" || !this.#reliefRefine || !tile.data || baseLOD !== TERRAIN_RELIEF_REFINE.errorLOD) return baseLOD;
    tile.reliefErrorM ??= heightLODError(this.manifest, tile.data, TERRAIN_RELIEF_REFINE.errorLOD);
    if (tile.reliefErrorM >= TERRAIN_RELIEF_REFINE.minErrorM) {
      tile.reliefTargetErrorM ??= heightLODError(this.manifest, tile.data, TERRAIN_RELIEF_REFINE.targetLOD);
    }
    return reliefRefinedLOD(
      baseLOD,
      tile.reliefErrorM,
      tile.distanceM ?? Infinity,
      currentLOD,
      TERRAIN_RELIEF_REFINE,
      tile.reliefTargetErrorM ?? 0,
    );
  }

  #remove(tile: Tile) {
    tile.pending?.abort();
    const cached = new Set<BufferGeometry>(tile.rtinGeometries?.values() ?? []);
    if (tile.mesh) {
      this.group.remove(tile.mesh);
      tile.mesh.dispose();
      if (!cached.has(tile.mesh.geometry)) tile.mesh.geometry.dispose();
    }
    if (tile.reflectionMesh) {
      this.group.remove(tile.reflectionMesh);
      if (!cached.has(tile.reflectionMesh.geometry)) tile.reflectionMesh.geometry.dispose();
    }
    for (const geometry of cached) geometry.dispose();
    tile.rtinGeometries?.clear();
  }

  #tileIntersectsSlice(coords: TileCoords) {
    if (!this.#slice) return false;
    const m = this.manifest;
    const tx0 = coords.x * m.tileSize + m.originX;
    const tx1 = (coords.x + 1) * m.tileSize + m.originX;
    const tz0 = coords.z * m.tileSize + m.originZ;
    const tz1 = (coords.z + 1) * m.tileSize + m.originZ;
    const hits = (b: Bounds) => tx0 < b.maxX && tx1 > b.minX && tz0 < b.maxZ && tz1 > b.minZ;
    return hits(this.#slice) || this.#extraSlices.some(hits);
  }

  #canPrewarmRtin(tile: Tile) {
    if (this.#terrainMesh !== "rtin") return false;
    if (!this.#slice) return true;
    return this.#pinned.has(tile.key) || this.#tileIntersectsSlice(tile.coords);
  }

  #scheduleRtinPrewarm(tile: Tile) {
    if (!tile.data || !this.#canPrewarmRtin(tile)) return;
    for (let lod = 1; lod <= 3; lod++) {
      if (tile.rtinGeometries?.has(lod)) continue;
      const id = `${tile.key}:${lod}`;
      if (this.#rtinPrewarmQueued.has(id)) continue;
      this.#rtinPrewarmQueued.add(id);
      this.#rtinPrewarmQueue.push({ tile, lod, id });
    }
  }

  #compactRtinPrewarmQueue() {
    const start = this.#rtinPrewarmQueueStart;
    if (!start) return;
    const queue = this.#rtinPrewarmQueue;
    if (start === queue.length) {
      queue.length = 0;
      this.#rtinPrewarmQueueStart = 0;
      return;
    }
    if (start >= 64 && start * 2 >= queue.length) {
      queue.copyWithin(0, start);
      queue.length -= start;
      this.#rtinPrewarmQueueStart = 0;
    }
  }

  #buildNextRtinPrewarm() {
    while (this.#rtinPrewarmQueueStart < this.#rtinPrewarmQueue.length) {
      const { tile, lod, id } = this.#rtinPrewarmQueue[this.#rtinPrewarmQueueStart++];
      this.#rtinPrewarmQueued.delete(id);
      if (this.#active.get(tile.key) !== tile || !tile.data || tile.rtinGeometries?.has(lod) || !this.#canPrewarmRtin(tile)) continue;
      const started = performance.now();
      this.#rtinGeometry(tile, lod);
      this.#rtinPrewarmMs += performance.now() - started;
      this.#rtinPrewarmBuilds++;
      this.#compactRtinPrewarmQueue();
      return true;
    }
    this.#compactRtinPrewarmQueue();
    return false;
  }

  #rtinGeometry(tile: Tile, lod: number) {
    const cache = tile.rtinGeometries ??= new Map();
    let geometry = cache.get(lod);
    if (!geometry) {
      tile.rtinErrors ??= rtinErrors(tile.data!, this.manifest.samples);
      geometry = buildRtinTerrainMesh(this.manifest, tile.coords, tile.data!, TERRAIN_RTIN_TOLERANCE_M[lod], tile.rtinErrors, lod);
      cache.set(lod, geometry);
    }
    return geometry;
  }

  #isCachedRtinGeometry(tile: Tile, geometry: BufferGeometry) {
    for (const cached of tile.rtinGeometries?.values() ?? []) if (cached === geometry) return true;
    return false;
  }

  #build(tile: Tile) {
    const m = this.manifest;
    // Tiles usually finish loading after the coarse streaming tick that created them. Re-evaluate
    // relief refinement here so the first QA frame already uses the data-dependent LOD instead of
    // waiting for the camera to cross the 24 m streaming-update threshold.
    tile.wantedLOD = this.#withReliefRefine(tile);
    const rtin = this.#terrainMesh === "rtin" && tile.wantedLOD >= 1;
    const geometry = rtin
      ? this.#rtinGeometry(tile, tile.wantedLOD)
      : buildTerrainMesh(m, tile.coords, tile.data!, tile.wantedLOD);
    if (tile.mesh) {
      const oldGeometry = tile.mesh.geometry;
      tile.mesh.geometry = geometry;
      if (!this.#isCachedRtinGeometry(tile, oldGeometry)) oldGeometry.dispose();
      this.#scheduleRtinPrewarm(tile);
    } else {
      tile.reflected = !this.#slice || reflectsTile(m, tile.coords, tile.data!);
      tile.mesh = new Mesh(geometry, this.#material);
      tile.mesh.receiveShadow = tile.mesh.castShadow = true;
      tile.mesh.position.set(m.originX + tile.coords.x * m.tileSize, 0, m.originZ + tile.coords.z * m.tileSize);
      this.group.add(tile.mesh);
      if (tile.reflected) {
        const reflectionLOD = this.#slice ? reflectionTileLOD(m, tile.coords, tile.data!) : 3;
        const reflectionRtin = this.#terrainMesh === "rtin";
        const reflectionGeometry = reflectionRtin
          ? this.#rtinGeometry(tile, reflectionLOD)
          : buildTerrainMesh(m, tile.coords, tile.data!, reflectionLOD);
        tile.reflectionMesh = new Mesh(reflectionGeometry, this.#reflectionMaterial);
        tile.reflectionMesh.castShadow = tile.reflectionMesh.receiveShadow = false;
        tile.reflectionMesh.layers.set(REFLECTION_LAYER);
        tile.reflectionMesh.position.copy(tile.mesh.position);
        this.group.add(tile.reflectionMesh);
      }
    }
    tile.lod = tile.wantedLOD;
  }

  async #load(tile: Tile) {
    const controller = new AbortController();
    tile.pending = controller;
    this.#inFlight++;
    tile.attempts++;
    try {
      const response = await fetch(new URL(`${tile.key}.r16`, this.#url), { signal: controller.signal });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const buffer = await response.arrayBuffer();
      if (!controller.signal.aborted) {
        tile.data = decodeTile(buffer, this.manifest);
        this.#scheduleRtinPrewarm(tile);
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        tile.retryAt = performance.now() + 1500 * tile.attempts;
        if (tile.attempts > RETRIES) console.warn(`Geländekachel ${tile.key}:`, error);
      }
    } finally {
      tile.pending = undefined;
      this.#inFlight--;
    }
  }
}
