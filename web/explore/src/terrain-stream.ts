import { Group, Material, Mesh, MeshBasicNodeMaterial, type BufferGeometry } from "three/webgpu";
import {
  chooseLOD, decodeTile, parseManifest, sampleTile, selectTiles, tileKey, worldTile,
  type HeightTile, type TerrainManifest, type TileCoords,
} from "./heightfield.ts";
import { buildTerrainMesh, heightLODError, lodStride, reflectionTileLOD, reflectsTile, reliefRefinedLOD, stitchedHeight, TERRAIN_RELIEF_REFINE } from "./terrain-mesh.ts";
import { buildRtinTerrainMesh, rtinErrors, TERRAIN_RTIN_TOLERANCE_M } from "./terrain-rtin.ts";
import { REFLECTION_LAYER } from "./quality.ts";
import { geometryFromTerrainArrays } from "./terrain-geometry.ts";
import type { TerrainArrays, TerrainMeshBuilder } from "./terrain-arrays.ts";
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
  /** Optional worker-backed asynchronous mesh builder. Omitting it preserves the synchronous streaming path. */
  meshBuilder?: TerrainMeshBuilder;
}

type BuildKind = "grid" | "rtin";
type BuildPurpose = "direct" | "reflection" | "prewarm";

interface TileBuild {
  id: number;
  key: string;
  kind: BuildKind;
  lod: number;
  purpose: BuildPurpose;
  prewarmCounted: boolean;
  priority: number;
  promise: Promise<TerrainArrays>;
}

interface ReadySwap {
  tile: Tile;
  kind: BuildKind;
  lod: number;
  purpose: Exclude<BuildPurpose, "prewarm">;
  arrays: TerrainArrays;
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
  rtinArrays?: Map<number, TerrainArrays>;
  builds?: Map<string, TileBuild>;
  reflectionTargetLOD?: number;
  reflectionLOD?: number;
  lod?: number;
  reflected?: boolean;
  data?: HeightTile;
  mesh?: Mesh<BufferGeometry, Material>;
  depthMesh?: Mesh<BufferGeometry, Material>;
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
  #depthMaterial = new MeshBasicNodeMaterial({ colorWrite: false, fog: false });
  #reflectionMaterial: Material;
  #active = new Map<string, Tile>();
  #activeByIndex: (Tile | undefined)[];
  #inFlight = 0;
  #last = { x: Infinity, z: Infinity };
  #slice?: Bounds;
  #extraSlices: Bounds[] = [];
  #pinned = new Map<string, HeightTile>();
  #pinnedByIndex: (HeightTile | undefined)[];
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
  #prewarmBuildsOutstanding = 0;
  #meshBuilder?: TerrainMeshBuilder;
  #stats = { lods: [0, 0, 0, 0], total: 0, failed: 0, pending: 0 };
  #nextBuildId = 1;
  #readySwaps: ReadySwap[] = [];

  constructor(manifest: TerrainManifest, url: URL, material: Material, options: TerrainStreamOptions = {}) {
    this.manifest = manifest;
    this.#activeByIndex = new Array(manifest.tilesX * manifest.tilesZ).fill(undefined);
    this.#pinnedByIndex = new Array(manifest.tilesX * manifest.tilesZ).fill(undefined);
    this.#url = url;
    this.#material = material;
    this.#reflectionMaterial = options.reflectionMaterial ?? material;
    this.#reliefRefine = options.reliefRefine ?? true;
    this.#terrainMesh = options.terrainMesh ?? "rtin";
    this.#exploreAllTerrain = options.exploreAllTerrain ?? false;
    this.#meshBuilder = options.meshBuilder;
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
        const data = decodeTile(await response.arrayBuffer(), m);
        this.#pinned.set(key, data);
        this.#pinnedByIndex[coords.z * m.tilesX + coords.x] = data;
      }
    }));
  }

  fullHeightAt(x: number, z: number): number | undefined {
    const m = this.manifest;
    const tx = Math.min(m.tilesX - 1, Math.max(0, Math.floor((x - m.originX) / m.tileSize)));
    const tz = Math.min(m.tilesZ - 1, Math.max(0, Math.floor((z - m.originZ) / m.tileSize)));
    const index = tz * m.tilesX + tx;
    const data = this.#pinnedByIndex[index] ?? this.#activeByIndex[index]?.data;
    if (!data) return undefined;
    return sampleTile(data, m.samples, 1, (x - m.originX) / m.tileSize - tx, (z - m.originZ) / m.tileSize - tz);
  }

  maxHeightInRect(minX: number, minZ: number, maxX: number, maxZ: number): number | undefined {
    const m = this.manifest;
    const from = worldTile(m, minX, minZ), to = worldTile(m, maxX, maxZ);
    let max = -Infinity, missing = false, found = false;
    for (let tz = from.z; tz <= to.z; tz++) for (let tx = from.x; tx <= to.x; tx++) {
      const index = tz * m.tilesX + tx;
      const data = this.#pinnedByIndex[index] ?? this.#activeByIndex[index]?.data;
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
    if (!this.#meshBuilder) {
      while (this.#rtinPrewarmQueue.length - this.#rtinPrewarmQueueStart > 0) {
        if (this.#buildNextRtinPrewarm()) await new Promise<void>((resolve) => setTimeout(resolve, 0));
      }
      return;
    }
    for (;;) {
      while (this.#rtinPrewarmQueue.length - this.#rtinPrewarmQueueStart > 0) this.#buildNextRtinPrewarm(true);
      const builds: Promise<unknown>[] = [];
      for (const tile of this.#active.values()) {
        for (const build of tile.builds?.values() ?? []) {
          if (build.kind === "rtin") builds.push(build.promise.catch(() => undefined));
        }
      }
      if (!builds.length) break;
      await Promise.all(builds);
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
        if (tile.depthMesh) tile.depthMesh.visible = this.#needsDepth(tile);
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
      this.#activeByIndex.fill(undefined);
      for (const tile of wanted.values()) this.#activeByIndex[tile.coords.z * this.manifest.tilesX + tile.coords.x] = tile;
    }

    this.#applyReadySwaps(2);

    let built = 0;
    for (const tile of this.#active.values()) {
      if (tile.data) {
        if (tile.lod !== tile.wantedLOD && built < BUILD_LIMIT && (built === 0 || performance.now() - updateStartedAt < 4)) {
          if (this.#meshBuilder) {
            if (this.#useAsyncBuild(tile)) {
              if (this.#ensureDirectBuild(tile)) built++;
            } else {
              this.#build(tile);
              built++;
            }
          } else {
            this.#build(tile);
            built++;
          }
        }
        if (this.#meshBuilder && tile.mesh) this.#ensureReflectionBuild(tile);
      } else if (!tile.pending && this.#inFlight < FETCH_LIMIT && tile.attempts <= RETRIES && tile.retryAt <= now) {
        void this.#load(tile);
      }
    }
    if (built === 0) this.#buildNextRtinPrewarm();
  }

  heightAt(x: number, z: number): number | undefined {
    const m = this.manifest;
    const tx = Math.min(m.tilesX - 1, Math.max(0, Math.floor((x - m.originX) / m.tileSize)));
    const tz = Math.min(m.tilesZ - 1, Math.max(0, Math.floor((z - m.originZ) / m.tileSize)));
    const tile = this.#activeByIndex[tz * m.tilesX + tx];
    if (!tile?.data || tile.lod === undefined) return undefined;
    const u = (x - m.originX) / m.tileSize - tx, v = (z - m.originZ) / m.tileSize - tz;
    if (tile.mesh) {
      if (tile.mesh.geometry.userData.rtin) return sampleTile(tile.data, m.samples, 1, u, v);
      const edge = stitchedHeight(tile.mesh.geometry, u * m.tileSize, v * m.tileSize);
      if (edge !== undefined) return edge;
    }
    return sampleTile(tile.data, m.samples, lodStride(m, tile.lod), u, v);
  }

  failedAt(x: number, z: number) {
    const m = this.manifest;
    const tx = Math.min(m.tilesX - 1, Math.max(0, Math.floor((x - m.originX) / m.tileSize)));
    const tz = Math.min(m.tilesZ - 1, Math.max(0, Math.floor((z - m.originZ) / m.tileSize)));
    const tile = this.#activeByIndex[tz * m.tilesX + tx];
    return !!tile && !tile.data && !tile.pending && tile.attempts > RETRIES;
  }

  get stats() {
    const stats = this.#stats, lods = stats.lods;
    lods[0] = lods[1] = lods[2] = lods[3] = 0;
    let failed = 0, pending = 0;
    for (const tile of this.#active.values()) {
      if (tile.lod !== undefined) lods[tile.lod]++;
      const reflectionPending = !!(tile.mesh && tile.reflected && tile.reflectionLOD !== tile.reflectionTargetLOD);
      if (tile.pending || tile.lod !== tile.wantedLOD || reflectionPending) pending++;
      if (tile.attempts > RETRIES && !tile.data && !tile.pending) failed++;
    }
    stats.total = this.#active.size;
    stats.failed = failed;
    stats.pending = pending;
    return stats;
  }

  dispose() {
    for (const tile of this.#active.values()) this.#remove(tile);
    this.#active.clear();
    this.#activeByIndex.fill(undefined);
    this.#pinned.clear();
    this.#pinnedByIndex.fill(undefined);
    this.#rtinPrewarmQueue.length = 0;
    this.#rtinPrewarmQueueStart = 0;
    this.#rtinPrewarmQueued.clear();
    this.#tileKeys.clear();
    this.#depthMaterial.dispose();
    this.#last = { x: Infinity, z: Infinity };
  }

  #directKind(lod: number): BuildKind {
    return this.#terrainMesh === "rtin" && lod >= 1 ? "rtin" : "grid";
  }

  #reflectionKind(): BuildKind {
    return this.#terrainMesh === "rtin" ? "rtin" : "grid";
  }

  #buildKey(kind: BuildKind, lod: number) {
    return `${kind}:${lod}`;
  }

  #useAsyncBuild(tile: Tile) {
    if (!this.#meshBuilder || !tile.data) return false;
    // A coarse fixed grid is small enough that delaying an otherwise empty tile until a worker
    // round-trip would cost more visible time than the sub-millisecond main-thread build.
    return !(tile.mesh === undefined && this.#directKind(tile.wantedLOD) === "grid" && tile.wantedLOD >= 2);
  }

  #ensureDirectBuild(tile: Tile) {
    if (!tile.data || !this.#meshBuilder) return false;
    const lod = tile.wantedLOD, kind = this.#directKind(lod);
    if (kind === "rtin" && tile.rtinArrays?.has(lod)) {
      this.#enqueueSwap(tile, kind, lod, "direct", tile.rtinArrays.get(lod)!);
      return false;
    }
    const key = this.#buildKey(kind, lod);
    const priority = Math.max(100, 1000 - Math.floor(tile.distanceM ?? 0));
    const existed = tile.builds?.has(key);
    this.#requestArrays(tile, kind, lod, "direct", priority);
    return !existed;
  }

  #ensureReflectionBuild(tile: Tile) {
    if (!tile.data || !tile.mesh || !tile.reflected || !this.#meshBuilder) return false;
    tile.reflectionTargetLOD ??= this.#slice ? reflectionTileLOD(this.manifest, tile.coords, tile.data) : 3;
    const lod = tile.reflectionTargetLOD, kind = this.#reflectionKind();
    if (tile.reflectionLOD === lod) return false;
    if (kind === "rtin" && tile.rtinArrays?.has(lod)) {
      this.#enqueueSwap(tile, kind, lod, "reflection", tile.rtinArrays.get(lod)!);
      return false;
    }
    this.#requestArrays(tile, kind, lod, "reflection", 50);
    return true;
  }

  #requestArrays(tile: Tile, kind: BuildKind, lod: number, purpose: BuildPurpose, priority: number) {
    if (!tile.data || !this.#meshBuilder) return undefined;
    const key = this.#buildKey(kind, lod);
    const existing = tile.builds?.get(key);
    if (existing) {
      if (priority > existing.priority) {
        existing.priority = priority;
        this.#meshBuilder.prioritize?.(existing.id, priority);
      }
      if (existing.purpose === "prewarm" && purpose !== "prewarm") {
        this.#uncountPrewarmBuild(existing);
        existing.purpose = purpose;
      }
      return existing;
    }
    const id = this.#nextBuildId++;
    const promise = this.#meshBuilder.build({
      id,
      kind,
      manifest: this.manifest,
      coords: tile.coords,
      heights: tile.data,
      lod,
      tolerance: kind === "rtin" ? TERRAIN_RTIN_TOLERANCE_M[lod] : undefined,
      priority,
    });
    const build: TileBuild = { id, key, kind, lod, purpose, prewarmCounted: purpose === "prewarm", priority, promise };
    if (build.prewarmCounted) this.#prewarmBuildsOutstanding++;
    (tile.builds ??= new Map()).set(key, build);
    promise.then(
      (arrays) => this.#finishArrays(tile, build, arrays),
      (error) => {
        tile.builds?.delete(key);
        this.#uncountPrewarmBuild(build);
        if (this.#active.get(tile.key) === tile) console.warn(`Geländekachel ${tile.key} LOD${lod}:`, error);
      },
    );
    return build;
  }

  #finishArrays(tile: Tile, build: TileBuild, arrays: TerrainArrays) {
    tile.builds?.delete(build.key);
    this.#uncountPrewarmBuild(build);
    if (this.#active.get(tile.key) !== tile || !tile.data) return;
    if (build.kind === "rtin") (tile.rtinArrays ??= new Map()).set(build.lod, arrays);
    if (this.#directMatches(tile, build.kind, build.lod)) this.#enqueueSwap(tile, build.kind, build.lod, "direct", arrays);
    if (this.#reflectionMatches(tile, build.kind, build.lod)) this.#enqueueSwap(tile, build.kind, build.lod, "reflection", arrays);
  }

  #directMatches(tile: Tile, kind: BuildKind, lod: number) {
    return tile.lod !== tile.wantedLOD && tile.wantedLOD === lod && this.#directKind(lod) === kind;
  }

  #reflectionMatches(tile: Tile, kind: BuildKind, lod: number) {
    return !!tile.mesh && !!tile.reflected && tile.reflectionTargetLOD === lod &&
      tile.reflectionLOD !== lod && this.#reflectionKind() === kind;
  }

  #enqueueSwap(tile: Tile, kind: BuildKind, lod: number, purpose: ReadySwap["purpose"], arrays: TerrainArrays) {
    for (let i = this.#readySwaps.length - 1; i >= 0; i--) {
      const queued = this.#readySwaps[i];
      if (queued.tile === tile && queued.purpose === purpose) this.#readySwaps.splice(i, 1);
    }
    this.#readySwaps.push({ tile, kind, lod, purpose, arrays });
  }

  #applyReadySwaps(limit: number) {
    let applied = 0;
    while (applied < limit && this.#readySwaps.length) {
      const swap = this.#readySwaps.shift()!;
      applied++;
      if (this.#active.get(swap.tile.key) !== swap.tile) continue;
      if (swap.purpose === "direct") this.#applyDirectSwap(swap);
      else this.#applyReflectionSwap(swap);
    }
  }

  #geometryFromArrays(tile: Tile, kind: BuildKind, lod: number, arrays: TerrainArrays) {
    if (kind !== "rtin") return geometryFromTerrainArrays(arrays);
    const cache = tile.rtinGeometries ??= new Map();
    let geometry = cache.get(lod);
    if (!geometry) {
      geometry = geometryFromTerrainArrays(arrays);
      cache.set(lod, geometry);
    }
    return geometry;
  }

  #replaceMeshGeometry(tile: Tile, mesh: Mesh<BufferGeometry, Material>, geometry: BufferGeometry) {
    const oldGeometry = mesh.geometry;
    mesh.geometry = geometry;
    if (tile.depthMesh && mesh === tile.mesh) tile.depthMesh.geometry = geometry;
    if (oldGeometry !== geometry && !this.#isCachedRtinGeometry(tile, oldGeometry)) oldGeometry.dispose();
  }

  #needsDepth(tile: Tile) {
    // Distant backdrop tiles cover too few pixels to pay for a second draw each.
    return (tile.distanceM ?? 0) < 3 * this.manifest.tileSize;
  }

  #addTerrainMesh(tile: Tile, geometry: BufferGeometry) {
    const m = this.manifest;
    const mesh = new Mesh(geometry, this.#material);
    tile.mesh = mesh;
    mesh.receiveShadow = mesh.castShadow = true;
    mesh.position.set(m.originX + tile.coords.x * m.tileSize, 0, m.originZ + tile.coords.z * m.tileSize);
    this.group.add(mesh);
    // Establish terrain depth before drawing the grove, but shade only the ground
    // still visible through it. Both passes must always use the same stitched LOD.
    const depth = new Mesh(geometry, this.#depthMaterial);
    tile.depthMesh = depth;
    depth.visible = this.#needsDepth(tile);
    depth.position.copy(mesh.position);
    depth.renderOrder = -3;
    mesh.renderOrder = 6;
    this.group.add(depth);
    return mesh;
  }

  #applyDirectSwap(swap: ReadySwap) {
    const tile = swap.tile;
    if (!tile.data || !this.#directMatches(tile, swap.kind, swap.lod)) return;
    const geometry = this.#geometryFromArrays(tile, swap.kind, swap.lod, swap.arrays);
    if (tile.mesh) {
      this.#replaceMeshGeometry(tile, tile.mesh, geometry);
      this.#scheduleRtinPrewarm(tile);
    } else {
      const m = this.manifest;
      tile.reflected = !this.#slice || reflectsTile(m, tile.coords, tile.data);
      if (tile.reflected) tile.reflectionTargetLOD ??= this.#slice ? reflectionTileLOD(m, tile.coords, tile.data) : 3;
      this.#addTerrainMesh(tile, geometry);
    }
    tile.lod = swap.lod;
    this.#ensureReflectionBuild(tile);
  }

  #applyReflectionSwap(swap: ReadySwap) {
    const tile = swap.tile;
    if (!tile.data || !tile.mesh || !this.#reflectionMatches(tile, swap.kind, swap.lod)) return;
    const geometry = this.#geometryFromArrays(tile, swap.kind, swap.lod, swap.arrays);
    if (tile.reflectionMesh) {
      this.#replaceMeshGeometry(tile, tile.reflectionMesh, geometry);
    } else {
      tile.reflectionMesh = new Mesh(geometry, this.#reflectionMaterial);
      tile.reflectionMesh.castShadow = tile.reflectionMesh.receiveShadow = false;
      tile.reflectionMesh.layers.set(REFLECTION_LAYER);
      tile.reflectionMesh.position.copy(tile.mesh.position);
      this.group.add(tile.reflectionMesh);
    }
    tile.reflectionLOD = swap.lod;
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
    this.#meshBuilder?.forget(tile.key);
    for (const build of tile.builds?.values() ?? []) this.#uncountPrewarmBuild(build);
    tile.builds?.clear();
    tile.rtinArrays?.clear();
    for (let i = this.#readySwaps.length - 1; i >= 0; i--) {
      if (this.#readySwaps[i].tile === tile) this.#readySwaps.splice(i, 1);
    }
    const cached = new Set<BufferGeometry>(tile.rtinGeometries?.values() ?? []);
    if (tile.depthMesh) {
      this.group.remove(tile.depthMesh);
      tile.depthMesh.dispose();
    }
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

  #uncountPrewarmBuild(build: TileBuild) {
    if (!build.prewarmCounted) return;
    build.prewarmCounted = false;
    this.#prewarmBuildsOutstanding--;
  }

  #prewarmOutstanding() {
    return this.#prewarmBuildsOutstanding;
  }

  #buildNextRtinPrewarm(force = false) {
    while (this.#rtinPrewarmQueueStart < this.#rtinPrewarmQueue.length) {
      if (this.#meshBuilder && !force && this.#prewarmOutstanding() >= 2) return false;
      const { tile, lod, id } = this.#rtinPrewarmQueue[this.#rtinPrewarmQueueStart++];
      this.#rtinPrewarmQueued.delete(id);
      if (this.#active.get(tile.key) !== tile || !tile.data || tile.rtinGeometries?.has(lod) || !this.#canPrewarmRtin(tile)) continue;
      const started = performance.now();
      if (this.#meshBuilder) {
        if (!tile.rtinArrays?.has(lod) && !tile.builds?.has(this.#buildKey("rtin", lod))) {
          this.#requestArrays(tile, "rtin", lod, "prewarm", 0);
        }
      } else {
        this.#rtinGeometry(tile, lod);
      }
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
      const arrays = tile.rtinArrays?.get(lod);
      if (arrays) {
        geometry = geometryFromTerrainArrays(arrays);
      } else {
        tile.rtinErrors ??= rtinErrors(tile.data!, this.manifest.samples);
        geometry = buildRtinTerrainMesh(this.manifest, tile.coords, tile.data!, TERRAIN_RTIN_TOLERANCE_M[lod], tile.rtinErrors, lod);
      }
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
      this.#replaceMeshGeometry(tile, tile.mesh, geometry);
      this.#scheduleRtinPrewarm(tile);
    } else {
      tile.reflected = !this.#slice || reflectsTile(m, tile.coords, tile.data!);
      const mesh = this.#addTerrainMesh(tile, geometry);
      if (tile.reflected) {
        const reflectionLOD = this.#slice ? reflectionTileLOD(m, tile.coords, tile.data!) : 3;
        tile.reflectionTargetLOD = reflectionLOD;
        if (!this.#meshBuilder) {
          const reflectionRtin = this.#terrainMesh === "rtin";
          const reflectionGeometry = reflectionRtin
            ? this.#rtinGeometry(tile, reflectionLOD)
            : buildTerrainMesh(m, tile.coords, tile.data!, reflectionLOD);
          tile.reflectionMesh = new Mesh(reflectionGeometry, this.#reflectionMaterial);
          tile.reflectionMesh.castShadow = tile.reflectionMesh.receiveShadow = false;
          tile.reflectionMesh.layers.set(REFLECTION_LAYER);
          tile.reflectionMesh.position.copy(mesh.position);
          this.group.add(tile.reflectionMesh);
          tile.reflectionLOD = reflectionLOD;
        }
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
