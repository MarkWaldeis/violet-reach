// Sparse volumetric far vegetation for the 8x8 km world outside the hand-dressed slice.
// The offline generator (tools/world/build_farveg.py) provides deterministic, terrain-anchored
// instances. This runtime deliberately uses only the approved tree LOD3 meshes: no shadow
// passes, no reflection layer, no per-instance LOD switching and no placeholder billboards.
import {
  Box3, Color, FrontSide, Frustum, Group, InstancedMesh, Matrix4, Mesh, PerspectiveCamera, Quaternion,
  Sphere, Vector3, type BufferGeometry, type Material, type WebGPURenderer,
} from "three/webgpu";
import { loadAssetGLB } from "./asset-gltf.ts";
import { chunkVisibleScalars, instanceTint, spatialChunks, type Chunk } from "./instance-lod.ts";
import { canopyResampleOptionsForAsset, resampleCanopyFoliage } from "./canopy-resample.ts";
import { configureFoliageTextureFiltering } from "./foliage-material.ts";
import { qaFlag } from "./qa-params.ts";

// `?canopyresample=all` is an evaluation harness for the sparse far chain.  The default
// remains the approved baked LOD3 impostors until alpha-mip thinning has capture evidence.
const CANOPY_RESAMPLE_PARAM = typeof window !== "undefined"
  ? new URLSearchParams(window.location.search).get("canopyresample")
  : null;
const CANOPY_RESAMPLE_FAR = !!CANOPY_RESAMPLE_PARAM && qaFlag(CANOPY_RESAMPLE_PARAM)
  && ["all", "far", "2"].includes(CANOPY_RESAMPLE_PARAM.trim().toLowerCase());

export const FARVEG_FORMAT = "violet-reach-farveg-json";
export const FARVEG_VERSION = 1;
export const FARVEG_VARIANTS = ["tree_oak_a", "tree_beech_a", "tree_willow_a", "tree_ancient_a"] as const;
export type FarvegVariant = typeof FARVEG_VARIANTS[number];
/** Instances below this scale are grove-edge understory crowns (canopy trees start at 0.95). */
export const FARVEG_UNDERSTORY_SCALE = 0.75;

export interface FarvegInstanceData {
  x: number;
  y: number;
  z: number;
  variant: FarvegVariant;
  scale: number;
  yaw: number;
  priority: number;
  embed: number;
}

export interface FarvegPayload {
  format: typeof FARVEG_FORMAT;
  version: typeof FARVEG_VERSION;
  instance_count: number;
  instances: FarvegInstanceData[];
}

export interface FarvegOptions {
  /** metres; normally scaled by the active quality level's assetDistanceScale */
  maxDistance?: number;
  /** metres; bark primitives are omitted beyond this range because trunks are subpixel accents there */
  trunkDistance?: number;
  /** 0 disables far priority thinning; 0.25 would drop priorities below 0.25 exactly at maxDistance */
  distantPriorityCut?: number;
  /** spatial CPU-culling cell size in metres */
  cellSize?: number;
  /** canopy colour variation matching the regular tree instances */
  tintVariation?: number;
  canopyBrightness?: number;
  canopyEmissionScale?: number;
  /** CPU terrain-horizon occlusion culling (needs setHeightSampler); default on */
  occlusion?: boolean;
}

export interface ResolvedFarvegOptions {
  maxDistance: number;
  trunkDistance: number;
  distantPriorityCut: number;
  cellSize: number;
  tintVariation: number;
  canopyBrightness: number;
  canopyEmissionScale: number;
  occlusion: boolean;
}

const VARIANT_SET = new Set<string>(FARVEG_VARIANTS);
const Y_AXIS = new Vector3(0, 1, 0);

function finite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/** Validate the versioned offline payload strictly enough to fail loudly on stale/generator mismatches. */
export function parseFarvegPayload(value: unknown): FarvegPayload {
  if (!value || typeof value !== "object") throw new Error("farveg.json: Objekt erwartet");
  const raw = value as Record<string, unknown>;
  if (raw.format !== FARVEG_FORMAT) throw new Error(`farveg.json: format ${FARVEG_FORMAT} erwartet`);
  if (raw.version !== FARVEG_VERSION) throw new Error(`farveg.json: version ${FARVEG_VERSION} erwartet`);
  if (!Number.isSafeInteger(raw.instance_count) || (raw.instance_count as number) < 0) throw new Error("farveg.json: ungültige instance_count");
  if (!Array.isArray(raw.instances)) throw new Error("farveg.json: instances muss ein Array sein");
  if (raw.instances.length !== raw.instance_count) throw new Error("farveg.json: instance_count passt nicht zu instances");
  const instances = raw.instances.map((entry, index) => {
    if (!entry || typeof entry !== "object") throw new Error(`farveg.json Instanz ${index}: Objekt erwartet`);
    const p = entry as Record<string, unknown>;
    if (!finite(p.x) || !finite(p.y) || !finite(p.z) || !finite(p.yaw) || !finite(p.priority) || !finite(p.embed)) {
      throw new Error(`farveg.json Instanz ${index}: x/y/z/yaw/priority/embed müssen endliche Zahlen sein`);
    }
    if (!finite(p.scale) || p.scale <= 0) throw new Error(`farveg.json Instanz ${index}: scale muss positiv sein`);
    if (typeof p.variant !== "string" || !VARIANT_SET.has(p.variant)) throw new Error(`farveg.json Instanz ${index}: unbekannte Variante`);
    if (p.priority < 0 || p.priority > 1) throw new Error(`farveg.json Instanz ${index}: priority ausserhalb 0..1`);
    if (p.embed < 0) throw new Error(`farveg.json Instanz ${index}: embed muss nichtnegativ sein`);
    return {
      x: p.x, y: p.y, z: p.z, variant: p.variant as FarvegVariant,
      scale: p.scale, yaw: p.yaw, priority: p.priority, embed: p.embed,
    };
  });
  for (let i = 1; i < instances.length; i++) {
    if (instances[i - 1].priority < instances[i].priority) throw new Error(`farveg.json Instanz ${i}: Prioritäten müssen absteigend sortiert sein`);
  }
  return { format: FARVEG_FORMAT, version: FARVEG_VERSION, instance_count: raw.instance_count as number, instances };
}

/** Deterministic small non-uniform shape scale for distant tree instances. Uniformly scaled
 * cloned crowns read as repeated cardstock in aerial views; ±5–6 % anisotropy breaks that
 * repetition without changing triangle count, shading cost or placement density. */
function farvegHash01(x: number, z: number, salt: number): number {
  const ix = Math.round(x * 1000) | 0;
  const iz = Math.round(z * 1000) | 0;
  let h = Math.imul(ix, 0x27D4EB2D) ^ Math.imul(iz, 0x165667B1) ^ Math.imul(salt | 0, 0x9E3779B9);
  h ^= h >>> 15;
  h = Math.imul(h, 0x85EBCA6B);
  h ^= h >>> 13;
  h = Math.imul(h, 0xC2B2AE35);
  h ^= h >>> 16;
  return (h >>> 0) / 0x100000000;
}

export function farvegShapeScale(x: number, z: number): [number, number, number] {
  if (![x, z].every(Number.isFinite)) throw new Error("Invalid far vegetation shape input");
  return [
    0.94 + farvegHash01(x, z, 11) * 0.12,
    0.95 + farvegHash01(x, z, 37) * 0.10,
    0.94 + farvegHash01(x, z, 73) * 0.12,
  ];
}

/** Clone a canopy material for far vegetation, reduce its emissive translucency floor and
 * front-side-rasterize the already simplified distant canopy shells to avoid double alpha fill. */
export function cloneFarCanopyMaterial(source: Material, emissionScale: number): Material {
  if (!Number.isFinite(emissionScale) || emissionScale < 0 || emissionScale > 1) throw new Error("Invalid far canopy emission scale");
  configureFoliageTextureFiltering(source);
  const material = source.clone() as Material & { emissive?: Color; emissiveIntensity?: number };
  if (typeof material.emissiveIntensity === "number") material.emissiveIntensity *= emissionScale;
  else material.emissive?.multiplyScalar(emissionScale);
  material.side = FrontSide;
  return material;
}

/** Resolve conservative distance defaults from the active quality scale. */
export function resolveFarvegOptions(assetDistanceScale = 1, options: FarvegOptions = {}): ResolvedFarvegOptions {
  if (!Number.isFinite(assetDistanceScale) || assetDistanceScale <= 0) throw new Error("Invalid far vegetation distance settings");
  const maxDistance = options.maxDistance ?? 3800 * assetDistanceScale;
  const trunkDistance = options.trunkDistance ?? Math.min(1400, maxDistance * 0.75);
  // Understory crowns carry priorities 0.02-0.17 and fade out between ~2.3 and 3.5 km; only ~1.5 %
  // of canopy crowns (priority < 0.2) are thinned in the last few hundred metres.
  const distantPriorityCut = options.distantPriorityCut ?? 0.2;
  const cellSize = options.cellSize ?? 256;
  const tintVariation = options.tintVariation ?? 0.08;
  const canopyBrightness = options.canopyBrightness ?? 0.72;
  const canopyEmissionScale = options.canopyEmissionScale ?? 0.45;
  if (![maxDistance, trunkDistance, cellSize].every((n) => Number.isFinite(n) && n > 0) || trunkDistance > maxDistance) {
    throw new Error("Invalid far vegetation distance settings");
  }
  if (!Number.isFinite(distantPriorityCut) || distantPriorityCut < 0 || distantPriorityCut > 1) throw new Error("Invalid far vegetation priority thinning");
  if (!Number.isFinite(tintVariation) || tintVariation < 0 || tintVariation > 1 || !Number.isFinite(canopyBrightness) || canopyBrightness < 0.4 || canopyBrightness > 1 || !Number.isFinite(canopyEmissionScale) || canopyEmissionScale < 0 || canopyEmissionScale > 1) throw new Error("Invalid far vegetation tint variation");
  return { maxDistance, trunkDistance, distantPriorityCut, cellSize, tintVariation, canopyBrightness, canopyEmissionScale, occlusion: options.occlusion ?? true };
}

/**
 * Optional deterministic distance thinning. It begins at 55% of maxDistance and reaches
 * ``thinning`` exactly at maxDistance. This is a pure function so the visual/performance
 * trade-off can be regression-tested without constructing WebGL resources.
 */
export function farvegPriorityVisible(priority: number, distance: number, maxDistance: number, thinning = 0): boolean {
  if (![priority, distance, maxDistance, thinning].every(Number.isFinite) || maxDistance <= 0) throw new Error("Invalid far vegetation visibility input");
  if (thinning <= 0 || distance <= maxDistance * 0.55) return true;
  const t = Math.min(1, Math.max(0, (distance - maxDistance * 0.55) / (maxDistance * 0.45)));
  return priority >= t * thinning;
}

export type HeightSampler = (x: number, z: number) => number | undefined;

export interface TerrainHorizonOptions {
  /** metres; farthest horizon sample (normally the far-vegetation maxDistance) */
  maxDistance: number;
  /** azimuth bins over 360 degrees */
  bins?: number;
  /** metres; first radial sample step */
  nearStep?: number;
  /** fractional step growth with distance: step(r) = nearStep + growth * r */
  growth?: number;
  /** metres; instances closer than this are never occlusion-culled */
  minDistance?: number;
  /** metres; occluder samples must lie at least this far in front of the tested instance */
  safety?: number;
}

/**
 * Conservative CPU terrain-horizon occlusion for far vegetation. From one camera position it
 * marches every azimuth bin outwards and stores the running maximum terrain elevation tangent
 * (h - cameraY) / r per radial sample. An instance is occluded only when the tangent to its crown
 * top lies below the horizon of its own and both neighbouring bins at a sample that is clearly in
 * front of it. Missing terrain (unloaded tile) never occludes. The march is resumable so rebuilds
 * are spread over frames; the previous complete horizon stays active meanwhile.
 */
export class TerrainHorizon {
  readonly bins: number;
  readonly radii: Float32Array;
  readonly minDistance: number;
  readonly safety: number;
  #ready: Float32Array | undefined;
  #readyCentre = new Vector3();
  #build: { data: Float32Array; bin: number; centre: Vector3 } | undefined;
  builtAt = -Infinity;
  /** Incremented whenever a complete horizon replaces the previous active one. */
  revision = 0;

  constructor(options: TerrainHorizonOptions) {
    const bins = options.bins ?? 360, nearStep = options.nearStep ?? 12, growth = options.growth ?? 0.03;
    if (!Number.isSafeInteger(bins) || bins < 8 || !(nearStep > 0) || !(growth >= 0) || !(options.maxDistance > nearStep)) throw new Error("Invalid terrain horizon settings");
    this.bins = bins;
    this.minDistance = options.minDistance ?? 350;
    this.safety = options.safety ?? 30;
    const radii: number[] = [];
    for (let r = nearStep; r <= options.maxDistance; r += nearStep + growth * r) radii.push(r);
    this.radii = Float32Array.from(radii);
  }

  get ready() { return this.#ready !== undefined; }
  get building() { return this.#build !== undefined; }
  /** camera position of the active (complete) horizon */
  get centre(): Readonly<Vector3> { return this.#readyCentre; }

  start(x: number, y: number, z: number) {
    this.#build = { data: new Float32Array(this.bins * this.radii.length), bin: 0, centre: new Vector3(x, y, z) };
  }

  /** Continue the current rebuild for at most ``maxBins`` azimuth bins; returns true when it completed. */
  step(heightAt: HeightSampler, maxBins = Infinity, now = 0): boolean {
    const build = this.#build;
    if (!build) return false;
    const { data, centre } = build, steps = this.radii.length;
    const end = Math.min(this.bins, build.bin + Math.max(1, Math.floor(maxBins)));
    for (let b = build.bin; b < end; b++) {
      const a = (b + 0.5) / this.bins * Math.PI * 2, cx = Math.cos(a), cz = Math.sin(a);
      let best = -Infinity;
      for (let k = 0; k < steps; k++) {
        const r = this.radii[k];
        const h = heightAt(centre.x + cx * r, centre.z + cz * r);
        if (h !== undefined && Number.isFinite(h)) {
          const t = (h - centre.y) / r;
          if (t > best) best = t;
        }
        data[b * steps + k] = best;
      }
    }
    build.bin = end;
    if (end < this.bins) return false;
    this.#ready = data;
    this.#readyCentre.copy(centre);
    this.#build = undefined;
    this.builtAt = now;
    this.revision++;
    return true;
  }

  /** True when the point (x, yTop, z) is certainly hidden behind terrain from the horizon centre. */
  occluded(x: number, yTop: number, z: number, margin = 0.004): boolean {
    const data = this.#ready;
    if (!data) return false;
    const c = this.#readyCentre, dx = x - c.x, dz = z - c.z, d = Math.sqrt(dx * dx + dz * dz);
    if (d < this.minDistance) return false;
    // last radial sample at least ``safety`` metres in front of the instance
    const limit = d - this.safety;
    let lo = 0, hi = this.radii.length - 1, k = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (this.radii[mid] <= limit) { k = mid; lo = mid + 1; } else hi = mid - 1;
    }
    if (k < 0) return false;
    let a = Math.atan2(dz, dx) / (Math.PI * 2);
    a -= Math.floor(a);
    const bin = Math.min(this.bins - 1, Math.floor(a * this.bins)), steps = this.radii.length;
    let horizon = Infinity;
    for (let o = -1; o <= 1; o++) horizon = Math.min(horizon, data[((bin + o + this.bins) % this.bins) * steps + k]);
    return (yTop - c.y) / d < horizon - margin;
  }
}

interface RuntimeInstance extends FarvegInstanceData {
  order: number;
  matrix: Matrix4;
  tint: Color;
  sphere: { centre: Vector3; radius: number };
}

interface FarvegPart {
  mesh: InstancedMesh;
  local: Matrix4;
  triangles: number;
  bark: boolean;
}

interface VariantBatch {
  id: string;
  parts: FarvegPart[];
  instances: RuntimeInstance[];
  chunks: Chunk<RuntimeInstance>[];
  written: Int32Array;
  size: number;
  signature?: number;
  /** last refresh time (ms); batches are refreshed round-robin, one per frame */
  updated: number;
  /** complete terrain-horizon revision used by the last refresh (0 = no active horizon) */
  horizonRevision: number;
  stats?: { visible: number; triangles: number; drawCalls: number; visibleChunks: number; occluded: number };
}

function meshTriangles(geometry: BufferGeometry): number {
  return Math.floor((geometry.drawRange.count === Infinity
    ? geometry.index?.count ?? geometry.attributes.position.count
    : geometry.drawRange.count) / 3);
}

function isBarkMaterial(material: Material): boolean {
  return material.name.toLowerCase().includes("bark");
}

/**
 * Runtime renderer for static offline far-vegetation instances. Matrices are built once;
 * the periodic update only compacts currently visible instances into contiguous prefixes,
 * matching the upload strategy of InstanceAssets but without any shadow/reflection copies.
 */
export class FarVegetation {
  readonly group = new Group();
  #batches: VariantBatch[] = [];
  #frustum = new Frustum();
  #projection = new Matrix4();
  #matrix = new Matrix4();
  #planes = Array.from({ length: 6 }, () => ({ x: 0, y: 0, z: 0, constant: 0 }));
  #white = new Color(1, 1, 1);
  #options: ResolvedFarvegOptions;
  #horizon: TerrainHorizon | undefined;
  #heightAt: HeightSampler | undefined;
  #horizonSwapped = false;
  #restartHorizon = false;
  #occlusionStats = {
    ready: false,
    building: false,
    revision: 0,
    centreDistance: null as number | null,
    pendingBatches: 0,
  };
  stats = {
    instances: 0,
    occludedInstances: 0,
    visibleInstances: 0,
    triangles: 0,
    drawCalls: 0,
    chunks: 0,
    visibleChunks: 0,
    variants: {} as Record<string, { total: number; visible: number; triangles: number }>,
    /** Aggregate of the per-batch visible-instance signatures; changes even when counts coincide. */
    contentSignature: 0,
    occlusion: null as null | {
      ready: boolean;
      building: boolean;
      revision: number;
      centreDistance: number | null;
      pendingBatches: number;
    },
  };

  private constructor(options: ResolvedFarvegOptions) {
    this.#options = options;
    this.group.name = "far_vegetation";
  }

  /** Enables terrain-horizon occlusion culling with the rendered terrain height (undefined = unknown). */
  setHeightSampler(heightAt: HeightSampler | undefined) {
    this.#heightAt = heightAt;
    this.#horizon = heightAt && this.#options.occlusion ? new TerrainHorizon({ maxDistance: this.#options.maxDistance }) : undefined;
  }

  /** Force all batch culling plus the terrain horizon to be rebuilt for the next camera position. */
  resetStreamingState() {
    for (const batch of this.#batches) batch.updated = -Infinity;
    this.#restartHorizon = true;
  }

  /** Resumable horizon rebuild: restarts after 6 m of camera movement or 2 s; ~0.5 ms per frame. */
  #stepHorizon(position: Vector3, now: number) {
    const horizon = this.#horizon, heightAt = this.#heightAt;
    if (!horizon || !heightAt) return;
    if (this.#restartHorizon) {
      horizon.start(position.x, position.y, position.z);
      this.#restartHorizon = false;
      this.#horizonSwapped = false;
    } else if (!horizon.building && (!horizon.ready || horizon.centre.distanceTo(position) > 6 || now - horizon.builtAt > 2000)) {
      horizon.start(position.x, position.y, position.z);
    }
    // Time-sliced: at most ~0.5 ms of terrain sampling per frame, in 8-bin slices.
    const start = performance.now();
    while (horizon.building && performance.now() - start < 0.5) {
      if (horizon.step(heightAt, 8, now)) this.#horizonSwapped = true;
    }
  }

  static async load(
    payload: FarvegPayload,
    options: ResolvedFarvegOptions,
    renderer?: WebGPURenderer,
  ): Promise<FarVegetation> {
    const result = new FarVegetation(options);
    const byVariant = new Map<FarvegVariant, FarvegInstanceData[]>();
      for (const variant of FARVEG_VARIANTS) byVariant.set(variant, []);
      for (const instance of payload.instances) byVariant.get(instance.variant)!.push(instance);
      const activeVariants = FARVEG_VARIANTS.filter((variant) => byVariant.get(variant)!.length > 0);
      const loads = activeVariants.map((variant) => loadAssetGLB(variant, renderer));
      for (let variantIndex = 0; variantIndex < activeVariants.length; variantIndex++) {
        const variant = activeVariants[variantIndex];
        const sourceInstances = byVariant.get(variant)!;
        const gltf = await loads[variantIndex];
        gltf.scene.updateMatrixWorld(true);
        const targetLod = 3;
        const lodNodes: Mesh<BufferGeometry, Material | Material[]>[] = [];
        const lod0Nodes: Mesh<BufferGeometry, Material | Material[]>[] = [];
        gltf.scene.traverse((node) => {
          if (!(node as Mesh).isMesh) return;
          let owner = node;
          while (!/_LOD\d+$/.test(owner.name) && owner.parent && owner.parent !== gltf.scene) owner = owner.parent;
          const suffix = /_LOD(\d+)$/.exec(owner.name);
          if (!suffix) return;
          if (Number(suffix[1]) === targetLod) lodNodes.push(node as Mesh<BufferGeometry, Material | Material[]>);
          if (Number(suffix[1]) === 0) lod0Nodes.push(node as Mesh<BufferGeometry, Material | Material[]>);
        });
        if (!lodNodes.length) throw new Error(`${variant}: exakt LOD3 wird für Fernvegetation benötigt`);
        const bestLod = targetLod;
        const materialGroups = (source: Mesh<BufferGeometry, Material | Material[]>) => {
          const materials = Array.isArray(source.material) ? source.material : [source.material];
          const groups = Array.isArray(source.material)
            ? source.geometry.groups
            : [{ start: 0, count: source.geometry.index?.count ?? source.geometry.attributes.position.count, materialIndex: 0 }];
          return { materials, groups };
        };
        let lod0FoliageTriangles = 0, lod3FoliageTriangles = 0, lod3FoliageGroups = 0;
        let canopySource: { mesh: Mesh<BufferGeometry, Material | Material[]>; start: number; count: number; material: Material } | null = null;
        for (const source of lod0Nodes) {
          const { materials, groups } = materialGroups(source);
          for (const group of groups) {
            const material = materials[group.materialIndex ?? 0];
            if (!material || isBarkMaterial(material)) continue;
            lod0FoliageTriangles += group.count / 3;
            if (!canopySource) canopySource = { mesh: source, start: group.start, count: group.count, material };
          }
        }
        for (const source of lodNodes) {
          const { materials, groups } = materialGroups(source);
          for (const group of groups) {
            const material = materials[group.materialIndex ?? 0];
            if (!material || isBarkMaterial(material)) continue;
            lod3FoliageTriangles += group.count / 3;
            lod3FoliageGroups++;
          }
        }
        const farCanopyOptions = CANOPY_RESAMPLE_FAR && lod3FoliageGroups === 1 && lod0FoliageTriangles > 0 && lod3FoliageTriangles > 0
          ? canopyResampleOptionsForAsset(variant)
          : null;

        const bounds = new Box3();
        for (const node of lodNodes) bounds.expandByObject(node);
        const size = bounds.getSize(new Vector3()).length();
        const localSphere = bounds.getBoundingSphere(new Sphere());
        // Grove-edge understory (scale < FARVEG_UNDERSTORY_SCALE) gets its own batches: no bark part,
        // and the round-robin refresh splits the two dominant oak/beech instance sets in half.
        const farMaterials = new Map<Material, Material>();
        const groups: Array<[boolean, FarvegInstanceData[]]> = [
          [false, sourceInstances.filter((p) => p.scale >= FARVEG_UNDERSTORY_SCALE)],
          [true, sourceInstances.filter((p) => p.scale < FARVEG_UNDERSTORY_SCALE)],
        ];
        for (const [understory, group] of groups) {
          if (!group.length) continue;
          const instances: RuntimeInstance[] = group.map((p, order) => {
            const rotation = new Quaternion().setFromAxisAngle(Y_AXIS, p.yaw);
            const shapeScale = farvegShapeScale(p.x, p.z);
            const matrix = new Matrix4().compose(
              new Vector3(p.x, p.y, p.z),
              rotation,
              new Vector3(p.scale * shapeScale[0], p.scale * shapeScale[1], p.scale * shapeScale[2]),
            );
            const sphere = localSphere.clone().applyMatrix4(matrix);
            return {
              x: p.x,
              y: p.y,
              z: p.z,
              variant: p.variant,
              scale: p.scale,
              yaw: p.yaw,
              priority: p.priority,
              embed: p.embed,
              order,
              matrix,
              sphere: { centre: sphere.center, radius: sphere.radius },
              tint: new Color(...instanceTint(p.x, p.z, options.tintVariation)).multiplyScalar(options.canopyBrightness),
            };
          });

          const parts: FarvegPart[] = [];
          for (const source of lodNodes) {
            const materials = Array.isArray(source.material) ? source.material : [source.material];
            const groups = Array.isArray(source.material)
              ? source.geometry.groups
              : [{ start: 0, count: source.geometry.index?.count ?? source.geometry.attributes.position.count, materialIndex: 0 }];
            for (const group of groups) {
              const originalMaterial = materials[group.materialIndex ?? 0];
              if (!originalMaterial) continue;
              const bark = isBarkMaterial(originalMaterial);
              // Understory crowns are sunk to their crown base; their trunks are never visible.
              if (bark && understory) continue;
              let geometry = source.geometry.clone();
              geometry.clearGroups();
              geometry.setDrawRange(group.start, group.count);
              let sourceMaterial = originalMaterial;
              let transformSource = source;
              if (!bark && farCanopyOptions && canopySource) {
                const density = Math.min(1, lod3FoliageTriangles / lod0FoliageTriangles);
                const resampled = resampleCanopyFoliage(
                  canopySource.mesh.geometry,
                  canopySource.start,
                  canopySource.count,
                  canopySource.mesh.matrixWorld,
                  { ...farCanopyOptions, density },
                );
                if (resampled) {
                  geometry.dispose();
                  geometry = resampled.geometry;
                  sourceMaterial = canopySource.material;
                  transformSource = canopySource.mesh;
                }
              }
              let material = sourceMaterial;
              if (!bark) {
                material = farMaterials.get(sourceMaterial) ?? cloneFarCanopyMaterial(sourceMaterial, options.canopyEmissionScale);
                farMaterials.set(sourceMaterial, material);
              }
              const mesh = new InstancedMesh(geometry, material, instances.length);
              mesh.name = `${variant}_far${understory ? "_understory" : ""}_LOD${bestLod}${bark ? "_bark" : "_canopy"}`;
              mesh.count = 0;
              mesh.setColorAt(0, new Color(1, 1, 1));
              mesh.frustumCulled = false;
              mesh.castShadow = false;
              mesh.receiveShadow = false;
              result.group.add(mesh);
              parts.push({ mesh, local: transformSource.matrixWorld.clone(), triangles: meshTriangles(geometry), bark });
            }
          }
          if (!parts.length) throw new Error(`${variant}: keine renderbaren LOD-Materialgruppen`);
          const conservativeRadius = localSphere.center.length() + localSphere.radius;
          const chunks = spatialChunks(instances, (p) => conservativeRadius * p.scale, options.cellSize);
          result.#batches.push({ id: understory ? `${variant}_understory` : variant, parts, instances, chunks, written: new Int32Array(parts.length), size, updated: -Infinity, horizonRevision: 0 });
        }
      }
    result.stats.instances = payload.instance_count;
    result.stats.chunks = result.#batches.reduce((sum, batch) => sum + batch.chunks.length, 0);
    return result;
  }

  update(camera: PerspectiveCamera, now: number) {
    this.#stepHorizon(camera.position, now);
    if (this.#horizonSwapped) {
      this.#horizonSwapped = false;
      for (const batch of this.#batches) batch.updated = -Infinity;
    }
    // Staggered refresh: at most one variant batch per frame, each at most every 100 ms. With the
    // dense grove payload a full pass over all batches cost several milliseconds in one frame.
    let pick: VariantBatch | undefined;
    for (const batch of this.#batches) {
      if (now - batch.updated < 100) continue;
      if (!pick || batch.updated < pick.updated) pick = batch;
    }
    if (pick) {
      pick.updated = now;
      camera.updateMatrixWorld();
      const horizon = this.#horizon?.ready ? this.#horizon : undefined;
      // Stale-centre margin: the active horizon may lag the camera by up to ~6 m plus the in-flight rebuild.
      const occlusionMargin = horizon ? 0.004 + horizon.centre.distanceTo(camera.position) / 400 : 0;
      this.#projection.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
      this.#frustum.setFromProjectionMatrix(this.#projection, camera.coordinateSystem);
      for (let i = 0; i < this.#planes.length; i++) {
        const source = this.#frustum.planes[i], target = this.#planes[i];
        target.x = source.normal.x;
        target.y = source.normal.y;
        target.z = source.normal.z;
        target.constant = source.constant;
      }
      this.#updateBatch(pick, camera.position, this.#planes, horizon, occlusionMargin);
    }

    let visibleInstances = 0, triangles = 0, drawCalls = 0, visibleChunks = 0, occludedInstances = 0, contentSignature = 0;
    const variants = this.stats.variants;
    for (const batch of this.#batches) {
      contentSignature = Math.imul(contentSignature ^ ((batch.signature ?? 0) + 0x9e3779b9), 16777619);
      const b = batch.stats;
      if (!b) continue;
      visibleInstances += b.visible;
      triangles += b.triangles;
      drawCalls += b.drawCalls;
      visibleChunks += b.visibleChunks;
      occludedInstances += b.occluded;
      let variant = variants[batch.id];
      if (!variant) variant = variants[batch.id] = { total: batch.instances.length, visible: 0, triangles: 0 };
      variant.total = batch.instances.length;
      variant.visible = b.visible;
      variant.triangles = b.triangles;
    }
    const activeHorizon = this.#horizon;
    const activeRevision = activeHorizon?.ready ? activeHorizon.revision : 0;
    let occlusion = null as typeof this.stats.occlusion;
    if (activeHorizon) {
      let pendingBatches = 0;
      for (const batch of this.#batches) if (!activeHorizon.ready || batch.horizonRevision !== activeRevision) pendingBatches++;
      const target = this.#occlusionStats;
      target.ready = activeHorizon.ready;
      target.building = activeHorizon.building;
      target.revision = activeRevision;
      target.centreDistance = activeHorizon.ready ? activeHorizon.centre.distanceTo(camera.position) : null;
      target.pendingBatches = pendingBatches;
      occlusion = target;
    }
    const stats = this.stats;
    stats.visibleInstances = visibleInstances;
    stats.triangles = triangles;
    stats.drawCalls = drawCalls;
    stats.visibleChunks = visibleChunks;
    stats.occludedInstances = occludedInstances;
    stats.contentSignature = contentSignature;
    stats.occlusion = occlusion;
  }

  #updateBatch(batch: VariantBatch, position: Vector3, planes: Array<{ x: number; y: number; z: number; constant: number }>, horizon: TerrainHorizon | undefined, occlusionMargin: number) {
    batch.horizonRevision = horizon?.revision ?? 0;
    const options = this.#options;
    const written = batch.written;
    written.fill(0);
    let batchVisible = 0, batchTriangles = 0, drawCalls = 0, visibleChunks = 0, occluded = 0;
    let signature = 0;
    for (let chunkIndex = 0; chunkIndex < batch.chunks.length; chunkIndex++) {
      const chunk = batch.chunks[chunkIndex];
      if (!chunkVisibleScalars(chunk.centre.x, chunk.centre.y, chunk.centre.z, chunk.radius, position.x, position.y, position.z, planes, options.maxDistance * 1.05)) continue;
      visibleChunks++;
      for (let itemIndex = 0; itemIndex < chunk.items.length; itemIndex++) {
        const instance = chunk.items[itemIndex];
        const dx = instance.x - position.x, dy = instance.y - position.y, dz = instance.z - position.z;
        const distance = Math.sqrt(dx * dx + dy * dy + dz * dz);
        if (distance > options.maxDistance) continue;
        if (!farvegPriorityVisible(instance.priority, distance, options.maxDistance, options.distantPriorityCut)) continue;
        if (!chunkVisibleScalars(instance.sphere.centre.x, instance.sphere.centre.y, instance.sphere.centre.z, instance.sphere.radius, position.x, position.y, position.z, planes, Infinity)) continue;
        if (horizon && horizon.occluded(instance.x, instance.sphere.centre.y + instance.sphere.radius, instance.z, occlusionMargin)) {
          occluded++;
          continue;
        }
        const barkVisible = distance <= options.trunkDistance;
        signature = Math.imul(signature ^ (instance.order + 1), 16777619) ^ (barkVisible ? 0x9e3779b9 : 0);
        batchVisible++;
        for (let partIndex = 0; partIndex < batch.parts.length; partIndex++) {
          const part = batch.parts[partIndex];
          if (part.bark && !barkVisible) continue;
          const index = written[partIndex]++;
          this.#matrix.multiplyMatrices(instance.matrix, part.local);
          part.mesh.setMatrixAt(index, this.#matrix);
          part.mesh.setColorAt(index, part.bark ? this.#white : instance.tint);
        }
      }
    }
    for (const count of written) signature = Math.imul(signature ^ (count + 1), 16777619);
    const unchanged = batch.signature === signature;
    batch.signature = signature;
    batch.parts.forEach((part, partIndex) => {
      const count = written[partIndex];
      part.mesh.count = count;
      part.mesh.visible = count > 0;
      if (count) {
        drawCalls++;
        batchTriangles += part.triangles * count;
        if (!unchanged) {
          const matrix = part.mesh.instanceMatrix, tint = part.mesh.instanceColor!;
          matrix.clearUpdateRanges();
          matrix.addUpdateRange(0, count * matrix.itemSize);
          matrix.needsUpdate = true;
          tint.clearUpdateRanges();
          tint.addUpdateRange(0, count * tint.itemSize);
          tint.needsUpdate = true;
        }
      }
    });
    const stats = batch.stats ?? (batch.stats = { visible: 0, triangles: 0, drawCalls: 0, visibleChunks: 0, occluded: 0 });
    stats.visible = batchVisible;
    stats.triangles = batchTriangles;
    stats.drawCalls = drawCalls;
    stats.visibleChunks = visibleChunks;
    stats.occluded = occluded;
  }
}
