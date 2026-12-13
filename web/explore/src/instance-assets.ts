import {
  Box3, BufferAttribute, Color, DoubleSide, Euler, FrontSide, Frustum, Group, InstancedMesh, Matrix4, Mesh,
  MeshPhysicalNodeMaterial, PerspectiveCamera, Quaternion, Sphere, Vector3, type BufferGeometry, type Material, type WebGPURenderer,
} from "three/webgpu";
import { loadAssetGLB } from "./asset-gltf.ts";
import type { InstancePlacement } from "./placements.ts";
import { walkwaysFor, type Walkway } from "./walkways.ts";
import { placementRotation } from "./placement-rotation.ts";
import { aerialLODDistances, assetRenderOptions, chunkVisibleScalars, instanceLOD, instanceLODDistanceFactor, instanceTint, lodDistances, vegetationInstanceShape, spatialChunks, type AssetRenderOptions, type Chunk } from "./instance-lod.ts";
import { applyAssetDetailMap, prepareDetailMapsForAssets } from "./detail-maps.ts";
import { applyTreeFoliageMaterial, canopyDepthMaterial, configureFoliageTextureFiltering, shoreSedgeMaterial } from "./foliage-material.ts";
import { canopyResampleOptionsForAsset, resampleCanopyFoliage } from "./canopy-resample.ts";
import { REFLECTION_LAYER, SHADOW_PROXY_LAYER } from "./quality.ts";
import { qaFlag } from "./qa-params.ts";
import type { HorizontalMirrorView } from "./planar-mirror.ts";

const REFLECTED_HERO_ASSETS = new Set(["gate_white_a", "bridge_arch_a", "column_white_a", "stair_terrace_a", "trunk_acacia_a", "trunk_acacia_b", "trunk_baobab_a", "monument_split_disc_a", "monument_rib_crown_a", "island_shoal_a", "arch_sandstone_a", "ruin_wall_a", "lake_shore_a", "shore_rocks_wet_a"]);
const REFLECTED_CANOPY_ASSETS = new Set(["tree_oak_a", "tree_beech_a", "tree_ancient_a", "tree_willow_a"]);
const SOLID_ASSET = /^(bridge_arch_|gate_white_|column_white_|stair_terrace_|ruin_wall_|arch_sandstone_|cliff_chalk_|rock_|boulder_chalk_|scree_pile_|shore_rocks_wet_|monument_|crystal_|plinth_|marker_stone_)/;

// Legacy R9 broadleaf canopy redistribution is OFF by default for R11+ 4x4-atlas botanical
// trees: the old 2x2-quadrant / stride-8 resampler slices across 4x4 tile boundaries and
// flattens curved leaf clusters. Keep `?canopyresample=1` / `?canopyresample=all` as an
// explicit debug opt-in (and `?canopyresample=0` continues to mean disabled).
const CANOPY_RESAMPLE_PARAM = typeof window !== "undefined"
  ? new URLSearchParams(window.location.search).get("canopyresample")
  : null;
const CANOPY_RESAMPLE_ENABLED = CANOPY_RESAMPLE_PARAM !== null && qaFlag(CANOPY_RESAMPLE_PARAM);
const CANOPY_RESAMPLE_ALL_LODS = !!CANOPY_RESAMPLE_PARAM && ["all", "far", "2"].includes(CANOPY_RESAMPLE_PARAM.trim().toLowerCase());

/** CPU-baked visible base-contact fade in asset-local metres. Placements deliberately sink
 * hardscape into the terrain, so the contact line is not the GLB bottom. The start is derived
 * from the median local embedding below; this height is only the fade length above that line. */
export function contactBaseFade(assetId: string): number {
  if (/^cliff_chalk_/.test(assetId)) return 3.8;
  if (/^rock_pillar_chalk_/.test(assetId)) return 2.6;
  if (/^monument_rib_crown_/.test(assetId)) return 2.2;
  if (/^island_shoal_/.test(assetId)) return 1.6;
  if (/^portal_trilithon_violet_/.test(assetId)) return 1.25;
  if (/^(gate_white_|bridge_arch_|stair_terrace_|arch_sandstone_|column_white_|ruin_wall_|lake_shore_)/.test(assetId)) return 1.05;
  if (/^(crystal_cluster_|crystal_spire_)/.test(assetId)) return 0.75;
  if (/^statue_hooded_/.test(assetId)) return 0.65;
  if (/^plinth_stepped_/.test(assetId)) return 0.45;
  if (/^(shore_rocks_wet_|boulder_chalk_|rock_slab_|scree_pile_)/.test(assetId)) return 0.42;
  if (/^marker_stone_/.test(assetId)) return 0.25;
  return 0;
}

/** Median placement embedding converted into asset-local metres. Scatter instances sit exactly
 * on the terrain (no y_offset), while hero assets are often deliberately sunk for stability. */
export function medianLocalEmbed(instances: Array<Pick<InstancePlacement, "y_offset" | "scale">>): number {
  const values = instances.map((p) => -(p.y_offset ?? 0) / Math.max(0.001, p.scale)).filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (!values.length) return 0;
  const median = values[Math.floor(values.length / 2)];
  return median === 0 ? 0 : median;
}

/** Contact band parameters: plane height and the below-plane range as a fraction of the fade. */
export function contactBand(start: number, height: number) {
  const contactStart = Math.max(0.02, start), fadeRange = Math.max(0.001, height);
  return { contactStart, fadeRange, below: Math.min(contactStart, Math.max(0.12, fadeRange * 0.55)) / fadeRange };
}

/** Linear height above the contact plane in fade lengths; baked per vertex so every LOD interpolates it exactly. */
export function contactBandHeight(y: number, start: number, height: number) {
  const { contactStart, fadeRange } = contactBand(start, height);
  return (y - contactStart) / fadeRange;
}

/** CPU mirror of the per-fragment two-sided band curve, peaking at the contact plane (h = 0). */
export function contactBandCurve(h: number, below: number) {
  const s = (a: number, b: number, x: number) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };
  return s(-below, 0, h) * (1 - s(0, 1, h));
}

/** Smooth contact band centred on the visible terrain intersection plane. */
export function contactBandMask(y: number, start: number, height: number): number {
  if (height <= 0) return 0;
  return contactBandCurve(contactBandHeight(y, start, height), contactBand(start, height).below);
}

function addContactBaseAttribute(geometry: BufferGeometry, source: Mesh<BufferGeometry, Material | Material[]>, start: number, height: number) {
  if (height <= 0) return;
  const position = geometry.attributes.position;
  const values = new Float32Array(position.count);
  const vertex = new Vector3();
  for (let i = 0; i < position.count; i++) {
    vertex.fromBufferAttribute(position, i).applyMatrix4(source.matrixWorld);
    // The exported assets are authored around a ground-origin pivot: y=0 is the placement base,
    // while negative y_offsets bury part of that geometry. The visible soil line is therefore the
    // median embedded plane, not the GLB bottom. Use a narrow band around that plane: keeping full
    // strength everywhere below it paints entire downhill cliff faces on sloped placements.
    values[i] = contactBandHeight(vertex.y, start, height);
  }
  geometry.setAttribute("contactBase", new BufferAttribute(values, 1));
}

/** Horizontal (x/z) footprint of an indexed draw range in asset space, or null when empty. */
export function drawRangeFootprint(geometry: BufferGeometry, start: number, count: number, matrix: Matrix4) {
  const position = geometry.attributes.position;
  const index = geometry.index;
  const end = Math.min(start + count, index ? index.count : position.count);
  let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity;
  const v = new Vector3();
  for (let i = Math.max(0, start); i < end; i++) {
    v.fromBufferAttribute(position, index ? index.getX(i) : i).applyMatrix4(matrix);
    if (v.x < minX) minX = v.x; if (v.x > maxX) maxX = v.x;
    if (v.z < minZ) minZ = v.z; if (v.z > maxZ) maxZ = v.z;
  }
  return Number.isFinite(minX) ? { width: maxX - minX, depth: maxZ - minZ } : null;
}

/** Bark footprints of coarse LODs may not exceed the LOD0 bark footprint by more than this area factor. */
export const LOW_LOD_BARK_AREA_LIMIT = 3;

/**
 * Detects decimation artefacts in small understory assets: the exported bush_lush_a LOD1/LOD2 and
 * fern_lush_a LOD1-3 bark collapsed into flat brown triangle sheets spanning the whole foliage
 * footprint (bush 2.9 x 3.0 m vs 1.1 x 1.0 m LOD0 stems; fern 1.2 x 1.9 m vs 5 cm root stub). These
 * read as loose floating bark cards at grove edges. Trees stay below the limit (oak LOD1 = 1.6x).
 */
export function oversizedLowLodBark(lod0: { width: number; depth: number } | null, lod: { width: number; depth: number } | null, limit = LOW_LOD_BARK_AREA_LIMIT) {
  if (!lod0 || !lod) return false;
  const base = Math.max(0.01, lod0.width) * Math.max(0.01, lod0.depth);
  return lod.width * lod.depth > base * limit;
}

/** First simplified LOD usable as the reflection proxy for canopy assets, or -1 when capped to LOD0. */
export function simplifiedReflectionLOD(levels: number[]) {
  return levels.find((level) => level > 0) ?? -1;
}

/** Reflection proxy LOD for canopy assets: the coarsest exported level. Planar reflections render at 0.2x
 * resolution through distortion, and most reflected crowns are already LOD2/LOD3 in the main view, so a
 * finer proxy would make the mirror pass more expensive than the main pass. -1 when capped to LOD0 only. */
export function canopyReflectionLOD(levels: number[]) {
  if (levels.length < 2) return -1;
  return levels[levels.length - 1];
}

/** Coarse LOD used for hero reflections; planar water reflections are low-resolution and distorted. */
export function heroReflectionLOD(levels: number[]) {
  return levels.find((level) => level >= 2) ?? (levels.length ? levels[levels.length - 1] : -1);
}

/** Coarse LOD used as a shadow-only proxy for high-poly assets, or -1 when the visible mesh is already cheap. */
export function shadowProxyLOD(levels: number[], lod0Triangles: number) {
  if (lod0Triangles < 5000 || levels.length < 2) return -1;
  return levels.find((level) => level >= 2) ?? levels[levels.length - 1];
}

interface Instance extends InstancePlacement { order: number; matrix: Matrix4; tint: Color; sphere: { centre: Vector3; radius: number }; lod: number; lodDistanceFactor: number; lodSizeScale: number }
interface Part { mesh: InstancedMesh; local: Matrix4; depth?: InstancedMesh; reflection?: InstancedMesh; shadow?: InstancedMesh }
interface AssetBatch { id: string; parts: Part[][]; chunks: Chunk<Instance>[]; written: Int32Array; castsShadowByLod: boolean[]; size: number; maxDistance: number; lodScale: number; lodRatio: number; aerialLODScale: number; reflectionIndex: number; reflectionMode: "lod0" | "all" | "none"; shadowIndex: number; shadowLODs: number; partSignatures?: number[]; reflectionSignature?: number; shadowSignature?: number }

export class InstanceAssets {
  readonly group = new Group();
  readonly walkways: Walkway[];

  constructor(placements: InstancePlacement[] = []) {
    this.walkways = walkwaysFor(placements);
  }

  #batches: AssetBatch[] = [];
  #frustum = new Frustum();
  #projection = new Matrix4();
  #matrix = new Matrix4();
  #planes = Array.from({ length: 6 }, () => ({ x: 0, y: 0, z: 0, constant: 0 }));
  #updated = -Infinity;
  stats = { assets: 0, total: 0, lods: [] as number[], visibleChunks: 0, chunks: 0, byAsset: {} as Record<string, { lods: number[]; reflections: number; shadows: number }>, contentSignature: 0 };

  static async load(
    placements: InstancePlacement[],
    options: AssetRenderOptions = {},
    byAsset: Record<string, AssetRenderOptions> = {},
    renderer?: WebGPURenderer,
    detailMaps = true,
  ) {
    const result = new InstanceAssets(placements);
    const ids = [...new Set(placements.map((p) => p.asset))];
    const detail = detailMaps ? prepareDetailMapsForAssets(ids) : undefined;
    const loads = ids.map((id) => loadAssetGLB(id, renderer));
    if (detail) await detail;
      for (let index = 0; index < ids.length; index++) {
        const id = ids[index];
        const gltf = await loads[index];
        gltf.scene.updateMatrixWorld(true);
        const levels = new Map<number, Mesh<BufferGeometry, Material | Material[]>[]>();
        gltf.scene.traverse((node) => {
          if (!(node as Mesh).isMesh) return;
          let owner = node;
          while (!/_LOD\d+$/.test(owner.name) && owner.parent && owner.parent !== gltf.scene) owner = owner.parent;
          const suffix = /_LOD(\d+)$/.exec(owner.name);
          if (!suffix) throw new Error(`${id}: mesh without _LOD<n> node`);
          const lod = Number(suffix[1]);
          if (!levels.has(lod)) levels.set(lod, []);
          levels.get(lod)!.push(node as Mesh<BufferGeometry, Material | Material[]>);
        });
        const ordered = [...levels.keys()].sort((a, b) => a - b);
        if (!ordered.length) throw new Error(`${id}: no LOD meshes`);
        const bounds = new Box3();
        for (const node of levels.get(ordered[0])!) bounds.expandByObject(node);
        const size = bounds.getSize(new Vector3()).length();
        const rootRadius = bounds.getCenter(new Vector3()).length() + size / 2;
        const localSphere = bounds.getBoundingSphere(new Sphere());
        const settings = assetRenderOptions(size, options, byAsset[id]);
        const instances: Instance[] = placements.filter((p) => p.asset === id).map((p, order) => {
          const rotation = placementRotation(p);
          const shape = vegetationInstanceShape(id, p.x, p.z);
          if (shape) rotation.multiply(new Quaternion().setFromEuler(new Euler(shape.pitch, 0, shape.roll, "YXZ")));
          const scaling = shape
            ? new Vector3(p.scale * shape.scale[0], p.scale * shape.scale[1], p.scale * shape.scale[2])
            : new Vector3().setScalar(p.scale);
          const matrix = new Matrix4().compose(new Vector3(p.x, p.y, p.z), rotation, scaling);
          const sphere = localSphere.clone().applyMatrix4(matrix);
          return {
            asset: p.asset,
            x: p.x,
            z: p.z,
            yaw: p.yaw,
            scale: p.scale,
            y_offset: p.y_offset,
            pitch: p.pitch,
            roll: p.roll,
            y: p.y,
            normal: p.normal,
            order,
            matrix,
            sphere: { centre: sphere.center, radius: sphere.radius },
            tint: new Color(...instanceTint(p.x, p.z, settings.tintVariation)),
            lod: -1,
            lodDistanceFactor: instanceLODDistanceFactor(p.x, p.z),
            lodSizeScale: p.scale * (shape?.maxScale ?? 1),
          };
        });
        const renderLevels = ordered.filter((level) => level <= settings.maxLOD);
        // Canopy and hero assets both reflect through one coarse, mirror-frustum-culled proxy for every
        // instance. Canopy LOD1/LOD2 main meshes used to be enabled in the reflection layer wholesale,
        // which re-rendered every visible LOD>=1 tree (1.0-2.0k tris) a second time, even far inland.
        const reflectionLOD = REFLECTED_HERO_ASSETS.has(id) ? heroReflectionLOD(renderLevels)
          : REFLECTED_CANOPY_ASSETS.has(id) ? canopyReflectionLOD(renderLevels) : -1;
        const reflectionIndex = reflectionLOD >= 0 ? renderLevels.indexOf(reflectionLOD) : -1;
        const reflectionMode = reflectionIndex >= 0 ? "all" as const : "none" as const;
        const lod0Triangles = levels.get(ordered[0])!.reduce((sum, node) => sum + (node.geometry.index?.count ?? node.geometry.attributes.position.count) / 3, 0);
        const shadowLOD = settings.shadowLODs > 0
          ? (REFLECTED_CANOPY_ASSETS.has(id) ? simplifiedReflectionLOD(renderLevels) : shadowProxyLOD(renderLevels, lod0Triangles))
          : -1;
        const shadowIndex = shadowLOD >= 0 ? renderLevels.indexOf(shadowLOD) : -1;
        const meshGroups = (source: Mesh<BufferGeometry, Material | Material[]>) => {
          const materials = Array.isArray(source.material) ? source.material : [source.material];
          const groups = Array.isArray(source.material) ? source.geometry.groups : [{ start: 0, count: source.geometry.index?.count ?? source.geometry.attributes.position.count, materialIndex: 0 }];
          return { materials, groups };
        };
        const isBark = (material: Material | undefined) => !!material && material.name.toLowerCase().includes("bark");
        const isFoliage = (material: Material | undefined) => !!material && material.name.toLowerCase().includes("foliage");
        let canopySource: { mesh: Mesh<BufferGeometry, Material | Material[]>; start: number; count: number; material: Material } | null = null;
        const foliageTrianglesByLevel = new Map<number, number>();
        const foliageGroupsByLevel = new Map<number, number>();
        for (const level of renderLevels) {
          let triangles = 0, foliageGroups = 0;
          for (const source of levels.get(level)!) {
            const { materials, groups } = meshGroups(source);
            for (const group of groups) {
              const material = materials[group.materialIndex ?? 0];
              if (!isFoliage(material)) continue;
              triangles += group.count / 3;
              foliageGroups++;
              if (level === ordered[0] && !canopySource) {
                canopySource = { mesh: source, start: group.start, count: group.count, material };
              }
            }
          }
          foliageTrianglesByLevel.set(level, triangles);
          foliageGroupsByLevel.set(level, foliageGroups);
        }
        const canopyBaseOptions = canopyResampleOptionsForAsset(id);
        const lod0FoliageTriangles = foliageTrianglesByLevel.get(ordered[0]) ?? 0;
        const barkFootprint = (level: number) => {
          let width = 0, depth = 0, found = false;
          for (const source of levels.get(level)!) {
            const { materials, groups } = meshGroups(source);
            for (const group of groups) {
              if (!isBark(materials[group.materialIndex ?? 0])) continue;
              const f = drawRangeFootprint(source.geometry, group.start, group.count, source.matrixWorld);
              if (f) { width = Math.max(width, f.width); depth = Math.max(depth, f.depth); found = true; }
            }
          }
          return found ? { width, depth } : null;
        };
        const lod0Bark = /^(bush_|fern_)/.test(id) ? barkFootprint(ordered[0]) : null;
        const parts = renderLevels.map((level, index) => {
          const parts: Part[] = [];
          const dropBark = lod0Bark !== null && level !== ordered[0] && oversizedLowLodBark(lod0Bark, barkFootprint(level));
          for (const source of levels.get(level)!) {
            const { materials, groups } = meshGroups(source);
            for (const group of groups) {
              if (dropBark && isBark(materials[group.materialIndex ?? 0])) continue;
              let baseMat = materials[group.materialIndex ?? 0];
              let geometry = source.geometry.clone();
              let usesResampledCanopy = false;
              let canopyTransformSource = source;
              const targetFoliageTriangles = foliageTrianglesByLevel.get(level) ?? 0;
              const canResampleThisLod = index <= 2 || CANOPY_RESAMPLE_ALL_LODS;
              if (
                CANOPY_RESAMPLE_ENABLED && canResampleThisLod && canopyBaseOptions && canopySource
                && isFoliage(baseMat) && lod0FoliageTriangles > 0 && targetFoliageTriangles > 0
                && foliageGroupsByLevel.get(level) === 1 && foliageGroupsByLevel.get(ordered[0]) === 1
              ) {
                const density = Math.min(1, targetFoliageTriangles / lod0FoliageTriangles);
                const resampled = resampleCanopyFoliage(
                  canopySource.mesh.geometry,
                  canopySource.start,
                  canopySource.count,
                  canopySource.mesh.matrixWorld,
                  { ...canopyBaseOptions, density },
                );
                if (resampled) {
                  geometry.dispose();
                  geometry = resampled.geometry;
                  // Simplified LODs normally use separately baked impostor textures.  The
                  // resampled UVs intentionally remain in the approved LOD0 leaf atlas, so
                  // the LOD0 foliage material must travel with this geometry.
                  baseMat = canopySource.material;
                  canopyTransformSource = canopySource.mesh;
                  usesResampledCanopy = true;
                }
              }
              if (!usesResampledCanopy) {
                geometry.clearGroups();
                geometry.setDrawRange(group.start, group.count);
              }
              const baseFade = contactBaseFade(id);
              const contactStart = medianLocalEmbed(instances);
              addContactBaseAttribute(geometry, canopyTransformSource, contactStart, baseFade);
              // Cull only closed stonework. Never mutate the shared GLTF or drop the back
              // of an open surface (including opaque blades, cloth and reed cards).
              if (baseMat.side === DoubleSide && !baseMat.alphaTest && !baseMat.transparent && SOLID_ASSET.test(id)) {
                baseMat = baseMat.clone();
                baseMat.side = FrontSide;
              }
              if (id === "lake_shore_a" && geometry.hasAttribute("color_3")) baseMat = shoreSedgeMaterial(baseMat);
              let mat = detailMaps && baseMat ? applyAssetDetailMap(baseMat, id, baseFade > 0 ? contactBand(contactStart, baseFade).below : undefined) : baseMat;
              if (mat && isFoliage(mat)) {
                configureFoliageTextureFiltering(mat);
                if (id.startsWith("tree_")) {
                  mat = applyTreeFoliageMaterial(mat, id, {
                    lodLevel: level,
                    hasVertexColor: geometry.hasAttribute("color"),
                  });
                }
              }
              const mesh = new InstancedMesh(geometry, mat, instances.length);
              mesh.name = `${id}_LOD${level}`;
              // Three sorts a batch by the source mesh's centre, not the placed instances.
              // Solids between the hull (-1) and cutouts, after the early terrain depth.
              if (!mat.transparent && mat.depthWrite) {
                mesh.renderOrder = mat.alphaTest > 0 || isFoliage(mat) ? 1 + level : -1 / (2 + level);
              }
              mesh.count = 0;
              mesh.setColorAt(0, new Color(1, 1, 1));
              // CPU chunk culling is based on the viewer camera, never the shadow camera.
              mesh.frustumCulled = false;
              mesh.receiveShadow = index < settings.shadowLODs;
              mesh.castShadow = shadowIndex < 0 && index < settings.shadowLODs;
              result.group.add(mesh);
              const part: Part = { mesh, local: canopyTransformSource.matrixWorld.clone() };
              if (level <= 1 && id.startsWith("tree_") && mat instanceof MeshPhysicalNodeMaterial && mat.alphaTestNode && mat.depthWrite) {
                const depth = new InstancedMesh(geometry, canopyDepthMaterial(mat), 0);
                depth.name = `${mesh.name}_depth`;
                depth.instanceMatrix = mesh.instanceMatrix;
                depth.frustumCulled = false;
                depth.renderOrder = -0.1;
                part.depth = depth;
                result.group.add(depth);
              }
              if (index === reflectionIndex) {
                // Trees closest to the viewer use LOD0 in the main pass. Reflecting only their
                // assigned LOD mesh would therefore omit exactly the nearest shoreline crowns.
                // This reflection-only simplified-LOD proxy keeps the main pass cheap while giving
                // those trees a simplified water reflection.
                const reflection = new InstancedMesh(geometry, baseMat ?? mat, instances.length);
                reflection.name = `${id}_REFLECT_LOD${level}`;
                reflection.count = 0;
                reflection.setColorAt(0, new Color(1, 1, 1));
                reflection.frustumCulled = false;
                reflection.castShadow = reflection.receiveShadow = false;
                reflection.layers.set(REFLECTION_LAYER);
                result.group.add(reflection);
                part.reflection = reflection;
              }
              if (index === shadowIndex) {
                const shadow = new InstancedMesh(geometry, baseMat ?? mat, instances.length);
                shadow.name = `${id}_SHADOW_LOD${level}`;
                shadow.count = 0;
                shadow.setColorAt(0, new Color(1, 1, 1));
                shadow.frustumCulled = false;
                shadow.castShadow = true;
                shadow.receiveShadow = false;
                shadow.layers.set(SHADOW_PROXY_LAYER);
                result.group.add(shadow);
                part.shadow = shadow;
              }
              parts.push(part);
            }
          }
          return parts;
        });
        const chunks = spatialChunks(instances, (p) => rootRadius * p.scale);
        result.#batches.push({ id, parts, chunks, written: new Int32Array(parts.length), castsShadowByLod: parts.map((lodParts) => lodParts.some((part) => part.mesh.castShadow)), size, maxDistance: settings.maxDistance, lodScale: settings.lodScale, lodRatio: settings.lodRatio, aerialLODScale: settings.aerialLODScale, reflectionIndex, reflectionMode, shadowIndex, shadowLODs: settings.shadowLODs });
      }
    result.stats.assets = result.#batches.length;
    result.stats.total = placements.length;
    return result;
  }

  /** Forget per-instance LOD hysteresis and force one cold LOD classification on the next update. */
  resetStreamingState() {
    for (const batch of this.#batches) {
      for (const chunk of batch.chunks) for (const instance of chunk.items) instance.lod = -1;
    }
    this.#updated = -Infinity;
  }

  update(camera: PerspectiveCamera, viewportHeight: number, now: number, heightAboveGround = 0, mirror?: HorizontalMirrorView) {
    if (now - this.#updated < (heightAboveGround < 40 ? 33 : 100)) return;
    this.#updated = now;
    camera.updateMatrixWorld();
    this.#projection.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    this.#frustum.setFromProjectionMatrix(this.#projection, camera.coordinateSystem);
    const planes = this.#planes;
    for (let i = 0; i < planes.length; i++) {
      const source = this.#frustum.planes[i], target = planes[i];
      target.x = source.normal.x;
      target.y = source.normal.y;
      target.z = source.normal.z;
      target.constant = source.constant;
    }
    const counts: number[] = [];
    const byAsset: Record<string, { lods: number[]; reflections: number; shadows: number }> = {};
    let visibleChunks = 0, chunks = 0, contentSignature = 0;
    const mixSignature = (a: number, b: number) => Math.imul(a ^ (b + 0x9E3779B9), 16777619);
    for (const batch of this.#batches) {
      const distances = aerialLODDistances(lodDistances(batch.size * batch.lodScale, batch.parts.length, viewportHeight, camera.fov, batch.maxDistance, batch.lodRatio), heightAboveGround, batch.aerialLODScale);
      const written = batch.written;
      written.fill(0);
      const batchCounts = batch.parts.map(() => 0);
      const partSignatures = batch.parts.map(() => 0);
      let reflectionWritten = 0;
      let reflectionSignature = 0;
      let shadowWritten = 0;
      let shadowSignature = 0;
      for (let chunkIndex = 0; chunkIndex < batch.chunks.length; chunkIndex++) {
        const chunk = batch.chunks[chunkIndex];
        chunks++;
        // Reflection proxies must not depend on the main view frustum: a landmark behind the
        // camera can still be visible in the lake in front of it. Distance stays relative to the
        // real camera; only the directional test uses the conservative mirror frustum.
        const mainChunkVisible = chunkVisibleScalars(chunk.centre.x, chunk.centre.y, chunk.centre.z, chunk.radius, camera.position.x, camera.position.y, camera.position.z, planes, batch.maxDistance * 1.12);
        const mirrorChunkVisible = mirror ? chunkVisibleScalars(chunk.centre.x, chunk.centre.y, chunk.centre.z, chunk.radius, camera.position.x, camera.position.y, camera.position.z, mirror.planes, batch.maxDistance * 1.12, 0.25) : false;
        if (!mainChunkVisible && !mirrorChunkVisible) continue;
        visibleChunks++;
        for (let itemIndex = 0; itemIndex < chunk.items.length; itemIndex++) {
          const instance = chunk.items[itemIndex];
          const dx = instance.x - camera.position.x, dy = instance.y - camera.position.y, dz = instance.z - camera.position.z;
          const distance = Math.sqrt(dx * dx + dy * dy + dz * dz);
          const lod = instance.lod = instanceLOD(distance, distances, instance.lod, instance.lodSizeScale, instance.lodDistanceFactor, batch.maxDistance);
          if (lod === batch.parts.length) continue;
          const castsShadow = batch.shadowIndex >= 0 ? lod < batch.shadowLODs : batch.castsShadowByLod[lod];
          const inCamera = mainChunkVisible && chunkVisibleScalars(instance.sphere.centre.x, instance.sphere.centre.y, instance.sphere.centre.z, instance.sphere.radius, camera.position.x, camera.position.y, camera.position.z, planes, Infinity);
          const inMirror = mirror ? chunkVisibleScalars(instance.sphere.centre.x, instance.sphere.centre.y, instance.sphere.centre.z, instance.sphere.radius, camera.position.x, camera.position.y, camera.position.z, mirror.planes, Infinity, 0.25) : true;
          const writesReflection = (batch.reflectionMode === "all" || lod === 0) && batch.reflectionIndex >= 0 && inMirror;
          if (!castsShadow && !inCamera && !writesReflection) continue;
          if (batch.shadowIndex >= 0 && castsShadow) {
            shadowSignature = Math.imul(shadowSignature ^ (instance.order + 1), 16777619);
            const proxyIndex = shadowWritten++;
            const shadowParts = batch.parts[batch.shadowIndex];
            for (let partIndex = 0; partIndex < shadowParts.length; partIndex++) {
              const part = shadowParts[partIndex];
              if (!part.shadow) continue;
              this.#matrix.multiplyMatrices(instance.matrix, part.local);
              part.shadow.setMatrixAt(proxyIndex, this.#matrix);
              part.shadow.setColorAt(proxyIndex, instance.tint);
            }
          }
          if (writesReflection) {
            reflectionSignature = Math.imul(reflectionSignature ^ (instance.order + 1), 16777619);
            const proxyIndex = reflectionWritten++;
            const reflectionParts = batch.parts[batch.reflectionIndex];
            for (let partIndex = 0; partIndex < reflectionParts.length; partIndex++) {
              const part = reflectionParts[partIndex];
              if (!part.reflection) continue;
              this.#matrix.multiplyMatrices(instance.matrix, part.local);
              part.reflection.setMatrixAt(proxyIndex, this.#matrix);
              part.reflection.setColorAt(proxyIndex, instance.tint);
            }
          }
          if (batch.shadowIndex >= 0 && !inCamera) continue;
          partSignatures[lod] = Math.imul(partSignatures[lod] ^ (instance.order + 1), 16777619);
          const index = written[lod]++;
          batchCounts[lod]++;
          const lodParts = batch.parts[lod];
          for (let partIndex = 0; partIndex < lodParts.length; partIndex++) {
            const part = lodParts[partIndex];
            this.#matrix.multiplyMatrices(instance.matrix, part.local);
            part.mesh.setMatrixAt(index, this.#matrix);
            part.mesh.setColorAt(index, instance.tint);
          }
        }
      }
      for (let lod = 0; lod < written.length; lod++) {
        partSignatures[lod] = Math.imul(partSignatures[lod] ^ (written[lod] + 1), 16777619);
      }
      reflectionSignature = Math.imul(reflectionSignature ^ (reflectionWritten + 1), 16777619);
      shadowSignature = Math.imul(shadowSignature ^ (shadowWritten + 1), 16777619);
      const partUnchanged = partSignatures.map((signature, lod) => batch.partSignatures?.[lod] === signature);
      const reflectionUnchanged = batch.reflectionSignature === reflectionSignature;
      const shadowUnchanged = batch.shadowSignature === shadowSignature;
      batch.partSignatures = partSignatures;
      batch.reflectionSignature = reflectionSignature;
      batch.shadowSignature = shadowSignature;
      for (let lod = 0; lod < partSignatures.length; lod++) contentSignature = mixSignature(contentSignature, partSignatures[lod]);
      contentSignature = mixSignature(contentSignature, reflectionSignature);
      contentSignature = mixSignature(contentSignature, shadowSignature);
      batch.parts.forEach((parts, lod) => {
        counts[lod] = (counts[lod] ?? 0) + written[lod];
        for (const part of parts) {
          part.mesh.count = written[lod];
          part.mesh.visible = written[lod] > 0;
          if (part.depth) {
            part.depth.count = part.mesh.count;
            part.depth.visible = part.mesh.visible;
          }
          if (written[lod] && !partUnchanged[lod]) {
            const matrix = part.mesh.instanceMatrix, tint = part.mesh.instanceColor!;
            matrix.clearUpdateRanges();
            matrix.addUpdateRange(0, written[lod] * matrix.itemSize);
            matrix.needsUpdate = true;
            tint.clearUpdateRanges();
            tint.addUpdateRange(0, written[lod] * tint.itemSize);
            tint.needsUpdate = true;
          }
          if (part.reflection) {
            part.reflection.count = reflectionWritten;
            part.reflection.visible = reflectionWritten > 0;
            if (reflectionWritten && !reflectionUnchanged) {
              const matrix = part.reflection.instanceMatrix, tint = part.reflection.instanceColor!;
              matrix.clearUpdateRanges();
              matrix.addUpdateRange(0, reflectionWritten * matrix.itemSize);
              matrix.needsUpdate = true;
              tint.clearUpdateRanges();
              tint.addUpdateRange(0, reflectionWritten * tint.itemSize);
              tint.needsUpdate = true;
            }
          }
          if (part.shadow) {
            part.shadow.count = shadowWritten;
            part.shadow.visible = shadowWritten > 0;
            if (shadowWritten && !shadowUnchanged) {
              const matrix = part.shadow.instanceMatrix, tint = part.shadow.instanceColor!;
              matrix.clearUpdateRanges();
              matrix.addUpdateRange(0, shadowWritten * matrix.itemSize);
              matrix.needsUpdate = true;
              tint.clearUpdateRanges();
              tint.addUpdateRange(0, shadowWritten * tint.itemSize);
              tint.needsUpdate = true;
            }
          }
        }
      });
      byAsset[batch.id] = { lods: batchCounts, reflections: reflectionWritten, shadows: shadowWritten };
    }
    this.stats = { ...this.stats, lods: counts, visibleChunks, chunks, byAsset, contentSignature };
  }
}
