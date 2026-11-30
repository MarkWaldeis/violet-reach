import { BufferAttribute, BufferGeometry, Matrix4, Vector3 } from "three/webgpu";
import { BEECH_CANOPY_ATLAS, OAK_CANOPY_ATLAS, type CanopyAtlasProfile } from "./canopy-atlas-profiles.ts";

/**
 * Runtime, triangle-budget-neutral restructuring of broadleaf canopy shells.
 *
 * The approved LOD0 foliage is built from metre-scale 3x3 UV cards.  This module first
 * reconstructs those authored cards/patches from the exported triangle stream, then
 * subdivides their *leaf-bearing UV domain* into smaller independent quads.  Generated
 * positions, normals and colours are interpolated on the authored surface at the same
 * UV coordinates.  Consequently the small cards remain anchored to the original canopy
 * sheets instead of becoming freely floating copies of a complete atlas quadrant.
 *
 * Leaf-dominance rasters derived offline from the approved atlases steer both which
 * source cards survive at reduced LOD densities and where each smaller UV window is
 * placed.  This avoids the r5 failure mode in which transparent corners and the basal
 * woody stem strip attracted as much geometry as real leaf mass.  The approved leaf
 * texture, material, alpha cutoff, emission, instancing and triangle budget are all
 * preserved; this is a redistribution of existing geometry, not a procedural texture or
 * an extra render pass.
 */
export interface CanopyResampleOptions {
  seed: number;
  /** Multiplier for the source triangle budget. 1 means budget-neutral. */
  density?: number;
  /** Approximate generated surface coverage within the leaf-dominant source domain. */
  coverage?: number;
  /** Offline leaf/alpha dominance raster for the species' four atlas quadrants. */
  atlas?: CanopyAtlasProfile;
  /** Signed outward/inward separation in metres across the full random range. */
  shellThickness?: number;
  /** Small deterministic in-plane rotation away from the authored patch orientation. */
  spinDeg?: number;
  /** Relative deterministic size variation around the UV-derived patch size. */
  sizeJitter?: number;
  /** Base-row backwards embedding range in metres, used to hide cut edges in leaf mass. */
  baseEmbedRange?: readonly [number, number];
  /** Explicit geometric magnification. Normally left undefined; sparse LODs automatically spread cards to preserve projected canopy mass. */
  spread?: number;
  /** Very small radial shading correction. Authored custom normals remain dominant. */
  normalRadialMix?: number;
}

export interface CanopyResampleStats {
  sourceTriangles: number;
  sourceCards: number;
  sourceArea: number;
  generatedCards: number;
  generatedTriangles: number;
  generatedArea: number;
  dimensionScale: number;
  meanWidth: number;
  meanLength: number;
  meanLeafScore: number;
  repairedPatches: number;
}

export interface CanopyResampleResult {
  geometry: BufferGeometry;
  stats: CanopyResampleStats;
}

type UV2 = readonly [number, number];

interface SourceTriangle {
  indices: readonly [number, number, number];
  area: number;
  centre: Vector3;
  radius: number;
  quadrant: number;
  uvCentre: UV2;
}

interface SourceCard {
  triangles: SourceTriangle[];
  quadrant: number;
  area: number;
  mass: number;
  centre: Vector3;
  /** Median world metres per normalized intra-quadrant UV unit. */
  uvScaleU: number;
  uvScaleV: number;
  widthHint: Vector3;
  tipHint: Vector3;
}

interface SourceData {
  positions: Vector3[];
  normals: Vector3[];
  colors: Array<readonly [number, number, number, number]>;
  uv: UV2[];
  nuv: UV2[];
}

interface PreparedCanopy {
  data: SourceData;
  triangles: SourceTriangle[];
  totalArea: number;
  boundsMin: Vector3;
  boundsMax: Vector3;
  cards: SourceCard[];
  decoded: Float32Array[] | null;
  atlas: CanopyAtlasProfile | undefined;
}

const canopyPreparationCache = new WeakMap<BufferGeometry, Map<string, PreparedCanopy>>();

interface PatchSample {
  position: Vector3;
  normal: Vector3;
  color: readonly [number, number, number, number];
}

interface UVRect {
  u0: number;
  v0: number;
  u1: number;
  v1: number;
}

interface GeneratedPatch {
  positions: Vector3[];
  normals: Vector3[];
  colors: readonly (readonly [number, number, number, number])[];
  rect: UVRect;
  quadrant: number;
  leafScore: number;
}

const UP = new Vector3(0, 1, 0);
const CARD_TRIANGLE_STRIDE = 8;
const ATLAS_INSET = 0.008;
const ATLAS_QUAD_SPAN = 0.5 - ATLAS_INSET * 2;
/** The basal few percent and the strip nearest the stem are excluded from window placement.
 * The leaf raster can still steer inside this domain; it is a conservative geometric limit,
 * not a hard opacity assumption. */
const LEAF_DOMAIN = Object.freeze({ u0: 0.02, u1: 0.98, v0: 0.025, v1: 0.88 });

/** Integer-mixing deterministic hash in [0,1).  No Math.random and no time input. */
export function canopyHash01(seed: number, index: number, channel = 0): number {
  let h = Math.imul(seed | 0, 0x27D4EB2D) ^ Math.imul(index | 0, 0x165667B1) ^ Math.imul(channel | 0, 0x9E3779B9);
  h ^= h >>> 15;
  h = Math.imul(h, 0x85EBCA6B);
  h ^= h >>> 13;
  h = Math.imul(h, 0xC2B2AE35);
  h ^= h >>> 16;
  return (h >>> 0) / 0x100000000;
}

function clamp(v: number, lo: number, hi: number) {
  return Math.min(hi, Math.max(lo, v));
}

function clamp01(v: number) {
  return clamp(v, 0, 1);
}

function lerp(a: number, b: number, t: number) {
  return a + (b - a) * t;
}

function readPosition(attribute: { getX(i: number): number; getY(i: number): number; getZ(i: number): number }, index: number, matrixWorld: Matrix4) {
  return new Vector3(attribute.getX(index), attribute.getY(index), attribute.getZ(index)).applyMatrix4(matrixWorld);
}

function readDirection(attribute: { getX(i: number): number; getY(i: number): number; getZ(i: number): number } | undefined, index: number, matrixWorld: Matrix4) {
  if (!attribute) return new Vector3(0, 1, 0);
  const n = new Vector3(attribute.getX(index), attribute.getY(index), attribute.getZ(index));
  return n.lengthSq() > 1e-10 ? n.transformDirection(matrixWorld) : new Vector3(0, 1, 0);
}

function readColor(attribute: { getX(i: number): number; getY(i: number): number; getZ(i: number): number; getW?(i: number): number; itemSize?: number } | undefined, index: number): readonly [number, number, number, number] {
  if (!attribute) return [1, 1, 1, 1];
  return [
    clamp01(attribute.getX(index)),
    clamp01(attribute.getY(index)),
    clamp01(attribute.getZ(index)),
    clamp01(attribute.getW && (attribute.itemSize ?? 4) >= 4 ? attribute.getW(index) : 1),
  ];
}

function safeNormalized(v: Vector3, fallback = UP) {
  return v.lengthSq() > 1e-10 ? v.normalize() : fallback.clone();
}

function decodeAtlas(profile: CanopyAtlasProfile): Float32Array[] {
  return profile.quadrants.map((hex) => {
    const out = new Float32Array(profile.resolution * profile.resolution);
    for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16) / 255;
    return out;
  });
}

/** Nearest-neighbour leaf-dominance sample in normalized intra-quadrant UV coordinates. */
export function canopyAtlasLeafScore(profile: CanopyAtlasProfile, quadrant: number, u: number, v: number): number {
  const r = profile.resolution | 0;
  const hex = profile.quadrants[clamp(quadrant | 0, 0, profile.quadrants.length - 1)];
  if (!hex || r <= 0) return 0.5;
  const x = clamp(Math.floor(clamp01(u) * r), 0, r - 1);
  const y = clamp(Math.floor(clamp01(v) * r), 0, r - 1);
  return parseInt(hex.slice((y * r + x) * 2, (y * r + x) * 2 + 2), 16) / 255;
}

function rectLeafScore(decoded: Float32Array[] | null, profile: CanopyAtlasProfile | undefined, quadrant: number, rect: UVRect) {
  if (!profile || !decoded) return 0.62;
  const raster = decoded[clamp(quadrant, 0, decoded.length - 1)];
  const r = profile.resolution | 0;
  let sum = 0, n = 0;
  for (let yy = 0; yy < 4; yy++) {
    const v = rect.v0 + (yy + 0.5) / 4 * (rect.v1 - rect.v0);
    const y = clamp(Math.floor(clamp01(v) * r), 0, r - 1);
    for (let xx = 0; xx < 4; xx++) {
      const u = rect.u0 + (xx + 0.5) / 4 * (rect.u1 - rect.u0);
      const x = clamp(Math.floor(clamp01(u) * r), 0, r - 1);
      sum += raster[y * r + x];
      n++;
    }
  }
  return n ? sum / n : 0;
}

function normalizedQuadrantUV(u: number, v: number): { nuv: UV2; quadrant: number } {
  const qu = u < 0.5 ? 0 : 0.5;
  const qv = v < 0.5 ? 0 : 0.5;
  return {
    nuv: [
      clamp((u - qu - ATLAS_INSET) / ATLAS_QUAD_SPAN, -0.05, 1.05),
      clamp((v - qv - ATLAS_INSET) / ATLAS_QUAD_SPAN, -0.05, 1.05),
    ],
    quadrant: (qv ? 2 : 0) + (qu ? 1 : 0),
  };
}

function atlasUV(quadrant: number, nuv: UV2): UV2 {
  const qu = (quadrant & 1) ? 0.5 : 0;
  const qv = quadrant >= 2 ? 0.5 : 0;
  return [
    qu + ATLAS_INSET + clamp01(nuv[0]) * ATLAS_QUAD_SPAN,
    qv + ATLAS_INSET + clamp01(nuv[1]) * ATLAS_QUAD_SPAN,
  ];
}

function sharesPosition(a: SourceTriangle, b: SourceTriangle, data: SourceData) {
  for (const ia of a.indices) {
    const pa = data.positions[ia];
    for (const ib of b.indices) {
      if (pa.distanceToSquared(data.positions[ib]) < 1e-10) return true;
    }
  }
  return false;
}

function mostlyConnected(triangles: SourceTriangle[], data: SourceData) {
  if (triangles.length < 2) return true;
  let attached = 0;
  for (let i = 1; i < triangles.length; i++) {
    for (let j = 0; j < i; j++) {
      if (sharesPosition(triangles[i], triangles[j], data)) {
        attached++;
        break;
      }
    }
  }
  return attached / (triangles.length - 1) >= 0.62;
}

function minimumVertexDistance(a: SourceTriangle, b: SourceTriangle, data: SourceData) {
  let best = Infinity;
  for (const ia of a.indices) {
    for (const ib of b.indices) best = Math.min(best, data.positions[ia].distanceTo(data.positions[ib]));
  }
  return best;
}

/** Reconnect small cap/fill triangles whose positions were split by custom-normal export.
 * Unlike centroid grouping this is order independent and uses a tight vertex-proximity
 * tolerance, so separate horn sprays metres apart cannot be interpolated into one ribbon. */
function proximityPatches(triangles: SourceTriangle[], data: SourceData) {
  const parent = triangles.map((_, i) => i);
  const find = (x: number): number => parent[x] === x ? x : (parent[x] = find(parent[x]));
  const unite = (a: number, b: number) => {
    const ra = find(a), rb = find(b);
    if (ra !== rb) parent[rb] = ra;
  };
  // 25 mm in asset space is far below a leaf vein visually, but large enough to absorb
  // independent quantization of duplicated loop vertices in the approved meshopt GLBs.
  for (let i = 0; i < triangles.length; i++) {
    for (let j = i + 1; j < triangles.length; j++) {
      if (triangles[i].quadrant !== triangles[j].quadrant) continue;
      if (minimumVertexDistance(triangles[i], triangles[j], data) <= 0.025) unite(i, j);
    }
  }
  const groups = new Map<number, SourceTriangle[]>();
  for (let i = 0; i < triangles.length; i++) {
    const root = find(i);
    const list = groups.get(root) ?? [];
    list.push(triangles[i]);
    groups.set(root, list);
  }
  return [...groups.values()];
}

/** Reconstruct authored foliage patches. Meshopt preserves the exported triangle order;
 * primary Fantasy leaf sheets are stable runs of eight triangles.  Added cap/fill pieces
 * in the approved beech asset may be vertex-disconnected after custom-normal export, so
 * those runs are subdivided spatially instead of being interpolated across the crown. */
function segmentSourceCards(triangles: SourceTriangle[], data: SourceData) {
  const patches: SourceTriangle[][] = [];
  const loose: SourceTriangle[] = [];
  for (let start = 0; start < triangles.length; start += CARD_TRIANGLE_STRIDE) {
    const run = triangles.slice(start, start + CARD_TRIANGLE_STRIDE);
    const byQuadrant = new Map<number, SourceTriangle[]>();
    for (const tri of run) {
      const list = byQuadrant.get(tri.quadrant) ?? [];
      list.push(tri);
      byQuadrant.set(tri.quadrant, list);
    }
    for (const group of byQuadrant.values()) {
      if (mostlyConnected(group, data)) patches.push(group);
      else loose.push(...group);
    }
  }
  if (loose.length) patches.push(...proximityPatches(loose, data));
  return patches.filter((patch) => patch.length > 0);
}

function triangleUVBarycentric(tri: SourceTriangle, data: SourceData, u: number, v: number) {
  const [ia, ib, ic] = tri.indices;
  const a = data.nuv[ia], b = data.nuv[ib], c = data.nuv[ic];
  const v0x = b[0] - a[0], v0y = b[1] - a[1];
  const v1x = c[0] - a[0], v1y = c[1] - a[1];
  const v2x = u - a[0], v2y = v - a[1];
  const den = v0x * v1y - v1x * v0y;
  if (Math.abs(den) < 1e-9) return null;
  const w1 = (v2x * v1y - v1x * v2y) / den;
  const w2 = (v0x * v2y - v2x * v0y) / den;
  const w0 = 1 - w1 - w2;
  return [w0, w1, w2] as const;
}

function triangleUVJacobian(tri: SourceTriangle, data: SourceData) {
  const [ia, ib, ic] = tri.indices;
  const p0 = data.positions[ia], p1 = data.positions[ib], p2 = data.positions[ic];
  const a = data.nuv[ia], b = data.nuv[ib], c = data.nuv[ic];
  const e1 = new Vector3().subVectors(p1, p0);
  const e2 = new Vector3().subVectors(p2, p0);
  const du1 = b[0] - a[0], dv1 = b[1] - a[1];
  const du2 = c[0] - a[0], dv2 = c[1] - a[1];
  const det = du1 * dv2 - du2 * dv1;
  if (Math.abs(det) < 1e-9) return null;
  return {
    dpdu: e1.clone().multiplyScalar(dv2).addScaledVector(e2, -dv1).divideScalar(det),
    dpdv: e2.clone().multiplyScalar(du1).addScaledVector(e1, -du2).divideScalar(det),
  };
}

function median(values: number[], fallback: number) {
  const finite = values.filter((v) => Number.isFinite(v) && v > 1e-5).sort((a, b) => a - b);
  return finite.length ? finite[finite.length >> 1] : fallback;
}

function samplePatchPoint(card: SourceCard, data: SourceData, u: number, v: number): PatchSample {
  let bestTri = card.triangles[0];
  let bestWeights: readonly [number, number, number] | null = null;
  let bestDistance = Infinity;
  for (const tri of card.triangles) {
    const weights = triangleUVBarycentric(tri, data, u, v);
    if (!weights) continue;
    const outside = Math.max(0, -weights[0], -weights[1], -weights[2], weights[0] - 1, weights[1] - 1, weights[2] - 1);
    const distance = Math.hypot(tri.uvCentre[0] - u, tri.uvCentre[1] - v) + outside * 2;
    if (outside <= 0.02) {
      bestTri = tri;
      bestWeights = weights;
      break;
    }
    if (distance < bestDistance) {
      bestDistance = distance;
      bestTri = tri;
      bestWeights = weights;
    }
  }
  const weights = bestWeights ?? [1, 0, 0] as const;
  const cw = weights.map((x) => clamp01(x));
  const sum = cw[0] + cw[1] + cw[2] || 1;
  const w0 = cw[0] / sum, w1 = cw[1] / sum, w2 = cw[2] / sum;
  const [ia, ib, ic] = bestTri.indices;
  const position = data.positions[ia].clone().multiplyScalar(w0)
    .addScaledVector(data.positions[ib], w1)
    .addScaledVector(data.positions[ic], w2);
  const normal = data.normals[ia].clone().multiplyScalar(w0)
    .addScaledVector(data.normals[ib], w1)
    .addScaledVector(data.normals[ic], w2);
  const ca = data.colors[ia], cb = data.colors[ib], cc = data.colors[ic];
  const color = [0, 1, 2, 3].map((k) => ca[k] * w0 + cb[k] * w1 + cc[k] * w2) as [number, number, number, number];
  return { position, normal: safeNormalized(normal), color };
}

function triangleArea2D(a: Vector3, b: Vector3, c: Vector3) {
  return new Vector3().crossVectors(new Vector3().subVectors(b, a), new Vector3().subVectors(c, a)).length() * 0.5;
}

function rectIntersection(a: UVRect, b: UVRect) {
  const x = Math.max(0, Math.min(a.u1, b.u1) - Math.max(a.u0, b.u0));
  const y = Math.max(0, Math.min(a.v1, b.v1) - Math.max(a.v0, b.v0));
  return x * y;
}

function chooseWindowRects(
  cardIndex: number,
  allocation: number,
  windowBasis: number,
  quadrant: number,
  decoded: Float32Array[] | null,
  atlas: CanopyAtlasProfile | undefined,
  coverage: number,
  seed: number,
  scoreCache: Map<string, number>,
  layoutCache: Map<string, readonly (readonly { rect: UVRect; score: number }[])[]>,
) {
  // The candidate grid is identical for every source card with the same allocation/quadrant.
  // Build a handful of complementary layouts once, then assign those layouts deterministically.
  // This avoids a repeated O(cards x grid x allocation) startup search while still preventing
  // atlas-grid synchronisation between neighbouring cards.
  const layoutKey = `${quadrant}:${allocation}`;
  let layouts = layoutCache.get(layoutKey);
  if (!layouts) {
    const fraction = Math.min(1, Math.sqrt(coverage / Math.max(1, windowBasis)));
    const width = (LEAF_DOMAIN.u1 - LEAF_DOMAIN.u0) * fraction;
    const height = (LEAF_DOMAIN.v1 - LEAF_DOMAIN.v0) * fraction;
    const grid = 7;
    const variantCount = allocation <= 2 ? 7 : 5;
    const built: { rect: UVRect; score: number }[][] = [];
    for (let variant = 0; variant < variantCount; variant++) {
      const chosen: { rect: UVRect; score: number }[] = [];
      for (let slot = 0; slot < allocation; slot++) {
        let best: { rect: UVRect; score: number; adjusted: number } | null = null;
        for (let gy = 0; gy < grid; gy++) {
          for (let gx = 0; gx < grid; gx++) {
            const h = canopyHash01(seed + variant * 7919, slot + 1, gx + gy * grid + 40);
            const fx = gx / (grid - 1);
            const fy = gy / (grid - 1);
            const cx = LEAF_DOMAIN.u0 + width * 0.5 + fx * Math.max(0, LEAF_DOMAIN.u1 - LEAF_DOMAIN.u0 - width);
            const cy = LEAF_DOMAIN.v0 + height * 0.5 + fy * Math.max(0, LEAF_DOMAIN.v1 - LEAF_DOMAIN.v0 - height);
            const rect = {
              u0: cx - width * 0.5,
              u1: cx + width * 0.5,
              v0: cy - height * 0.5,
              v1: cy + height * 0.5,
            };
            const scoreKey = `${quadrant}:${allocation}:${gx}:${gy}`;
            let leafScore = scoreCache.get(scoreKey);
            if (leafScore === undefined) {
              leafScore = rectLeafScore(decoded, atlas, quadrant, rect);
              scoreCache.set(scoreKey, leafScore);
            }
            const rectArea = Math.max(1e-8, width * height);
            let overlap = 0;
            for (const prior of chosen) overlap = Math.max(overlap, rectIntersection(rect, prior.rect) / rectArea);
            const adjusted = leafScore * Math.pow(Math.max(0.04, 1 - overlap), 1.7) * (0.91 + 0.18 * h) + h * 0.006;
            if (!best || adjusted > best.adjusted) best = { rect, score: leafScore, adjusted };
          }
        }
        if (best) chosen.push({ rect: best.rect, score: best.score });
      }
      built.push(chosen);
    }
    layouts = built;
    layoutCache.set(layoutKey, layouts);
  }
  return layouts[Math.floor(canopyHash01(seed, cardIndex, 23) * layouts.length) % layouts.length];
}

function prepareCanopySource(
  source: BufferGeometry,
  start: number,
  count: number,
  matrixWorld: Matrix4,
  atlas: CanopyAtlasProfile | undefined,
): PreparedCanopy | null {
  const position = source.attributes.position;
  const uv = source.attributes.uv;
  if (!position || !uv) return null;
  const matrixKey = matrixWorld.elements.map((v) => v.toFixed(6)).join(",");
  const cacheKey = `${start}:${count}:${position.count}:${source.index?.count ?? 0}:${matrixKey}`;
  let byKey = canopyPreparationCache.get(source);
  const cached = byKey?.get(cacheKey);
  if (cached && cached.atlas === atlas) return cached;

  const index = source.index;
  const end = Math.min(start + count, index ? index.count : position.count);
  const normalAttribute = source.attributes.normal;
  const colorAttribute = source.attributes.color;
  const data: SourceData = { positions: [], normals: [], colors: [], uv: [], nuv: [] };
  for (let i = 0; i < position.count; i++) {
    data.positions.push(readPosition(position, i, matrixWorld));
    data.normals.push(readDirection(normalAttribute, i, matrixWorld));
    data.colors.push(readColor(colorAttribute, i));
    const uv0 = [uv.getX(i), uv.getY(i)] as const;
    data.uv.push(uv0);
    data.nuv.push(normalizedQuadrantUV(uv0[0], uv0[1]).nuv);
  }

  const triangles: SourceTriangle[] = [];
  const boundsMin = new Vector3(Infinity, Infinity, Infinity);
  const boundsMax = new Vector3(-Infinity, -Infinity, -Infinity);
  let totalArea = 0;
  for (let i = Math.max(0, start); i + 2 < end; i += 3) {
    const ia = index ? index.getX(i) : i;
    const ib = index ? index.getX(i + 1) : i + 1;
    const ic = index ? index.getX(i + 2) : i + 2;
    if (ia === ib || ia === ic || ib === ic) continue;
    const p0 = data.positions[ia], p1 = data.positions[ib], p2 = data.positions[ic];
    const area = triangleArea2D(p0, p1, p2);
    if (!(area > 1e-7) || !Number.isFinite(area)) continue;
    const centre = p0.clone().add(p1).add(p2).divideScalar(3);
    const radius = Math.max(p0.distanceTo(centre), p1.distanceTo(centre), p2.distanceTo(centre));
    const uvCentre = [0, 0] as [number, number];
    for (const id of [ia, ib, ic]) {
      uvCentre[0] += data.nuv[id][0] / 3;
      uvCentre[1] += data.nuv[id][1] / 3;
      boundsMin.min(data.positions[id]);
      boundsMax.max(data.positions[id]);
    }
    const rawU = (data.uv[ia][0] + data.uv[ib][0] + data.uv[ic][0]) / 3;
    const rawV = (data.uv[ia][1] + data.uv[ib][1] + data.uv[ic][1]) / 3;
    triangles.push({
      indices: [ia, ib, ic],
      area,
      centre,
      radius,
      quadrant: normalizedQuadrantUV(rawU, rawV).quadrant,
      uvCentre,
    });
    totalArea += area;
  }
  if (!triangles.length || !(totalArea > 0)) return null;

  // atlas is supplied by the caller and participates in cache identity.
  const decoded = atlas ? decodeAtlas(atlas) : null;
  const patches = segmentSourceCards(triangles, data);
  const cards: SourceCard[] = patches.map((patchTriangles) => {
    let area = 0, mass = 0;
    const centre = new Vector3();
    const us: number[] = [], vs: number[] = [];
    let widthHint: Vector3 | null = null;
    let tipHint: Vector3 | null = null;
    let largestArea = -1;
    for (const tri of patchTriangles) {
      area += tri.area;
      centre.addScaledVector(tri.centre, tri.area);
      const leaf = atlas
        ? canopyAtlasLeafScore(atlas, tri.quadrant, tri.uvCentre[0], tri.uvCentre[1])
        : 0.62;
      // A small non-zero floor preserves silhouette-only twig tips, but dense leaf mass
      // dominates reduced-LOD allocation by an order of magnitude.
      mass += tri.area * (0.035 + leaf);
      const jac = triangleUVJacobian(tri, data);
      if (jac) {
        us.push(jac.dpdu.length());
        vs.push(jac.dpdv.length());
        if (tri.area > largestArea) {
          largestArea = tri.area;
          widthHint = safeNormalized(jac.dpdu.clone(), new Vector3(1, 0, 0));
          tipHint = safeNormalized(jac.dpdv.clone().negate(), new Vector3(0, 1, 0));
        }
      }
    }
    if (area > 1e-8) centre.divideScalar(area);
    return {
      triangles: patchTriangles,
      quadrant: patchTriangles[0].quadrant,
      area,
      mass,
      centre,
      // The approved broadleaf sprays are roughly 1-2.5 m across one normalized UV unit.
      // Incomplete export fragments can otherwise imply tens of metres per UV unit; clamping
      // the repair scale is deliberate and also prevents surviving spear strips from being
      // re-created as long ribbons.
      uvScaleU: clamp(median(us, 1.8), 1.05, 2.6),
      uvScaleV: clamp(median(vs, 1.8), 1.05, 2.6),
      widthHint: widthHint ?? new Vector3(1, 0, 0),
      tipHint: tipHint ?? new Vector3(0, 1, 0),
    };
  }).filter((card) => card.area > 1e-7 && card.triangles.length > 0);
  if (!cards.length) return null;

  const prepared: PreparedCanopy = { data, triangles, totalArea, boundsMin, boundsMax, cards, decoded, atlas };
  if (!byKey) {
    byKey = new Map();
    canopyPreparationCache.set(source, byKey);
  }
  byKey.set(cacheKey, prepared);
  return prepared;
}

/** Rebuild one foliage draw range as anchored leaf-dominant patches.
 *
 * `start`/`count` use the same index units as BufferGeometry groups.  `matrixWorld`
 * is the source mesh transform in the asset root; generated positions are transformed
 * back into source local space so the existing instancing transform remains correct.
 */
export function resampleCanopyFoliage(
  source: BufferGeometry,
  start: number,
  count: number,
  matrixWorld: Matrix4,
  options: CanopyResampleOptions,
): CanopyResampleResult | null {
  const position = source.attributes.position;
  const uv = source.attributes.uv;
  if (!position || !uv || count < 9 || !Number.isFinite(options.seed)) return null;

  const atlas = options.atlas;
  const prepared = prepareCanopySource(source, start, count, matrixWorld, atlas);
  if (!prepared) return null;
  const { data, triangles, totalArea, boundsMin, boundsMax, cards, decoded } = prepared;

  const density = Math.max(0.02, options.density ?? 1);
  const sourceTriangleCount = triangles.length;
  const targetCards = Math.max(1, Math.floor(sourceTriangleCount * density / 2));
  const massTotal = Math.max(1e-8, cards.reduce((sum, card) => sum + card.mass, 0));
  const allocations = cards.map((card) => Math.floor(targetCards * card.mass / massTotal));
  let remaining = targetCards - allocations.reduce((sum, n) => sum + n, 0);
  const remainderOrder = cards.map((card, i) => ({
    i,
    fraction: targetCards * card.mass / massTotal - allocations[i],
    tie: canopyHash01(Math.round(options.seed), i + 1, 71),
  })).sort((a, b) => (b.fraction - a.fraction) || (b.tie - a.tie));
  for (let k = 0; remaining > 0 && k < remainderOrder.length * 4; k++) {
    allocations[remainderOrder[k % remainderOrder.length].i]++;
    remaining--;
  }

  const seed = Math.round(options.seed);
  const coverage = clamp01(options.coverage ?? 0.84);
  const shellThickness = options.shellThickness ?? 0.075;
  const spinRad = (options.spinDeg ?? 4) * Math.PI / 180;
  const sizeJitter = options.sizeJitter ?? 0.05;
  const embedRange = options.baseEmbedRange ?? [0.025, 0.065] as const;
  const normalRadialMix = clamp(options.normalRadialMix ?? 0.045, 0, 0.2);
  // Replacement cards are front-facing authored canopy fragments rather than inefficient
  // crossed impostor planes.  These spread tiers were calibrated against the approved LODs'
  // multi-view projected area: close foliage opens by roughly a quarter, while LOD1/LOD2
  // retain roughly three quarters of the original simplified-LOD projected mass.
  const automaticSpread = density < 0.11 ? 2.1 : density < 0.18 ? 1.45 : density < 0.32 ? 1.35 : density < 0.75 ? 1.15 : 1.0;
  const spread = Math.max(0.75, options.spread ?? automaticSpread);
  const centre = boundsMin.clone().add(boundsMax).multiplyScalar(0.5);
  centre.y = boundsMin.y + (boundsMax.y - boundsMin.y) * 0.54;

  const generated: GeneratedPatch[] = [];
  const windowScoreCache = new Map<string, number>();
  const windowLayoutCache = new Map<string, readonly (readonly { rect: UVRect; score: number }[])[]>();
  let repairedPatches = 0;
  let serial = 0;
  for (let cardIndex = 0; cardIndex < cards.length; cardIndex++) {
    const card = cards[cardIndex];
    const allocation = allocations[cardIndex];
    if (!allocation) continue;
    const windowBasis = Math.max(allocation, targetCards / cards.length);
    const rects = chooseWindowRects(cardIndex + 1, allocation, windowBasis, card.quadrant, decoded, atlas, coverage, seed, windowScoreCache, windowLayoutCache);
    for (let slot = 0; slot < rects.length; slot++) {
      serial++;
      const h = (channel: number) => canopyHash01(seed, serial, channel);
      const rect = rects[slot].rect;
      const uvCorners = [
        [rect.u0, rect.v1],
        [rect.u1, rect.v1],
        [rect.u1, rect.v0],
        [rect.u0, rect.v0],
      ] as const;
      const samples = uvCorners.map((corner) => samplePatchPoint(card, data, corner[0], corner[1]));
      const positions = samples.map((sample) => sample.position.clone());
      const patchCentre = positions[0].clone().add(positions[1]).add(positions[2]).add(positions[3]).multiplyScalar(0.25);
      const meanNormal = samples[0].normal.clone().add(samples[1].normal).add(samples[2].normal).add(samples[3].normal);
      const axis = safeNormalized(meanNormal.clone(), new Vector3().crossVectors(
        new Vector3().subVectors(positions[1], positions[0]),
        new Vector3().subVectors(positions[3], positions[0]),
      ).normalize());
      const scale = spread * (1 + (h(5) * 2 - 1) * sizeJitter);
      const spin = (h(6) * 2 - 1) * spinRad;
      const shellOffset = (h(7) - 0.5) * shellThickness;
      for (const p of positions) {
        p.sub(patchCentre).multiplyScalar(scale).applyAxisAngle(axis, spin).add(patchCentre).addScaledVector(axis, shellOffset);
      }

      // Incomplete custom-normal fragments can leave holes in UV space.  Nearest-triangle
      // interpolation is still correct locally, but a window straddling such a hole must not
      // become a metres-long ribbon.  Detect that affine inconsistency against the source
      // patch's own UV Jacobian and rebuild only those rare corners as a bounded planar patch
      // around the already anchored centre.
      const widthVector = new Vector3().subVectors(positions[1], positions[0]);
      const lengthVector = new Vector3().subVectors(
        positions[2].clone().add(positions[3]).multiplyScalar(0.5),
        positions[0].clone().add(positions[1]).multiplyScalar(0.5),
      );
      const rectWidth = Math.max(0.01, rect.u1 - rect.u0);
      const rectHeight = Math.max(0.01, rect.v1 - rect.v0);
      const expectedWidth = Math.max(0.05, card.uvScaleU * rectWidth * scale);
      const expectedLength = Math.max(0.05, card.uvScaleV * rectHeight * scale);
      const actualWidth = widthVector.length();
      const actualLength = lengthVector.length();
      if (
        actualWidth > expectedWidth * 1.45 || actualLength > expectedLength * 1.45
        || actualWidth < expectedWidth * 0.35 || actualLength < expectedLength * 0.35
      ) {
        repairedPatches++;
        const centreNow = positions[0].clone().add(positions[1]).add(positions[2]).add(positions[3]).multiplyScalar(0.25);
        let repairTip = actualLength > 0.02 ? lengthVector.clone().normalize() : card.tipHint.clone();
        repairTip.addScaledVector(axis, -repairTip.dot(axis));
        if (repairTip.lengthSq() < 1e-8) repairTip.copy(card.tipHint);
        repairTip.normalize();
        let repairWidth = actualWidth > 0.02 ? widthVector.clone().normalize() : card.widthHint.clone();
        repairWidth.addScaledVector(axis, -repairWidth.dot(axis)).addScaledVector(repairTip, -repairWidth.dot(repairTip));
        if (repairWidth.lengthSq() < 1e-8) repairWidth.crossVectors(repairTip, axis);
        repairWidth.normalize();
        const baseCentreRepair = centreNow.clone().addScaledVector(repairTip, -expectedLength * 0.5);
        const tipCentreRepair = centreNow.clone().addScaledVector(repairTip, expectedLength * 0.5);
        positions[0].copy(baseCentreRepair).addScaledVector(repairWidth, -expectedWidth * 0.5);
        positions[1].copy(baseCentreRepair).addScaledVector(repairWidth, expectedWidth * 0.5);
        positions[2].copy(tipCentreRepair).addScaledVector(repairWidth, expectedWidth * 0.5);
        positions[3].copy(tipCentreRepair).addScaledVector(repairWidth, -expectedWidth * 0.5);
      }

      // Move only the high-v/base row backwards along the authored stem-to-tip axis.  The
      // small extension tucks cut edges into upstream leaf mass without moving tips or
      // adding the large free radial offsets that made r5 cards float.
      const baseCentre = positions[0].clone().add(positions[1]).multiplyScalar(0.5);
      const tipCentre = positions[2].clone().add(positions[3]).multiplyScalar(0.5);
      const tipAxis = safeNormalized(new Vector3().subVectors(tipCentre, baseCentre), axis.clone());
      const embed = lerp(embedRange[0], embedRange[1], h(8)) * spread;
      positions[0].addScaledVector(tipAxis, -embed);
      positions[1].addScaledVector(tipAxis, -embed);

      const radial = new Vector3().subVectors(patchCentre, centre);
      const radialNormal = radial.lengthSq() > 1e-8 ? radial.normalize() : axis.clone();
      const normals = samples.map((sample) => {
        const n = sample.normal.clone().multiplyScalar(1 - normalRadialMix).addScaledVector(radialNormal, normalRadialMix);
        return safeNormalized(n, axis);
      });
      generated.push({ positions, normals, colors: samples.map((s) => s.color), rect, quadrant: card.quadrant, leafScore: rects[slot].score });
    }
  }

  if (!generated.length) return null;
  const inverse = matrixWorld.clone().invert();
  const positionsArray = new Float32Array(generated.length * 4 * 3);
  const normalsArray = new Float32Array(generated.length * 4 * 3);
  const tangentsArray = new Float32Array(generated.length * 4 * 4);
  const colorsArray = new Float32Array(generated.length * 4 * 4);
  const uvsArray = new Float32Array(generated.length * 4 * 2);
  const indices = generated.length * 4 <= 65535 ? new Uint16Array(generated.length * 6) : new Uint32Array(generated.length * 6);
  const localPoint = new Vector3();
  const localNormal = new Vector3();
  const localTangent = new Vector3();
  let generatedArea = 0, meanWidth = 0, meanLength = 0, meanLeafScore = 0;

  for (let patchIndex = 0; patchIndex < generated.length; patchIndex++) {
    const patch = generated[patchIndex];
    generatedArea += triangleArea2D(patch.positions[0], patch.positions[1], patch.positions[2])
      + triangleArea2D(patch.positions[0], patch.positions[2], patch.positions[3]);
    meanWidth += patch.positions[0].distanceTo(patch.positions[1]) / generated.length;
    meanLength += patch.positions[0].clone().add(patch.positions[1]).multiplyScalar(0.5)
      .distanceTo(patch.positions[2].clone().add(patch.positions[3]).multiplyScalar(0.5)) / generated.length;
    meanLeafScore += patch.leafScore / generated.length;

    // Positions are base-left, base-right, tip-right, tip-left.  This matches the UV
    // winding below and yields a positive-u tangent along the authored width axis.
    const edge1 = new Vector3().subVectors(patch.positions[1], patch.positions[0]);
    const tangentAsset = safeNormalized(edge1.clone(), new Vector3(1, 0, 0));
    const geometricNormal = safeNormalized(new Vector3().crossVectors(
      new Vector3().subVectors(patch.positions[1], patch.positions[0]),
      new Vector3().subVectors(patch.positions[3], patch.positions[0]),
    ));
    const bitangentApprox = safeNormalized(new Vector3().subVectors(
      patch.positions[0].clone().add(patch.positions[1]).multiplyScalar(0.5),
      patch.positions[2].clone().add(patch.positions[3]).multiplyScalar(0.5),
    ));
    const tangentW = new Vector3().crossVectors(geometricNormal, tangentAsset).dot(bitangentApprox) >= 0 ? 1 : -1;
    localTangent.copy(tangentAsset).transformDirection(inverse);
    for (let corner = 0; corner < 4; corner++) {
      const vi = patchIndex * 4 + corner;
      localPoint.copy(patch.positions[corner]).applyMatrix4(inverse);
      positionsArray[vi * 3] = localPoint.x;
      positionsArray[vi * 3 + 1] = localPoint.y;
      positionsArray[vi * 3 + 2] = localPoint.z;
      localNormal.copy(patch.normals[corner]).transformDirection(inverse);
      normalsArray[vi * 3] = localNormal.x;
      normalsArray[vi * 3 + 1] = localNormal.y;
      normalsArray[vi * 3 + 2] = localNormal.z;
      tangentsArray[vi * 4] = localTangent.x;
      tangentsArray[vi * 4 + 1] = localTangent.y;
      tangentsArray[vi * 4 + 2] = localTangent.z;
      tangentsArray[vi * 4 + 3] = tangentW;
      for (let k = 0; k < 4; k++) colorsArray[vi * 4 + k] = patch.colors[corner][k];
      const uvAtlas = atlasUV(patch.quadrant, [
        corner === 0 || corner === 3 ? patch.rect.u0 : patch.rect.u1,
        corner < 2 ? patch.rect.v1 : patch.rect.v0,
      ]);
      uvsArray[vi * 2] = uvAtlas[0];
      uvsArray[vi * 2 + 1] = uvAtlas[1];
    }

    const ii = patchIndex * 6;
    const vi = patchIndex * 4;
    indices[ii] = vi;
    indices[ii + 1] = vi + 1;
    indices[ii + 2] = vi + 2;
    indices[ii + 3] = vi;
    indices[ii + 4] = vi + 2;
    indices[ii + 5] = vi + 3;
  }

  const dimensionScale = Math.sqrt(Math.max(1e-8, generatedArea) / Math.max(1e-8, totalArea));
  const geometry = new BufferGeometry();
  geometry.setAttribute("position", new BufferAttribute(positionsArray, 3));
  geometry.setAttribute("normal", new BufferAttribute(normalsArray, 3));
  geometry.setAttribute("tangent", new BufferAttribute(tangentsArray, 4));
  geometry.setAttribute("uv", new BufferAttribute(uvsArray, 2));
  geometry.setAttribute("color", new BufferAttribute(colorsArray, 4));
  geometry.setIndex(new BufferAttribute(indices, 1));
  geometry.computeBoundingBox();
  geometry.computeBoundingSphere();
  geometry.userData.canopyResample = {
    seed,
    sourceTriangles: sourceTriangleCount,
    sourceCards: cards.length,
    generatedCards: generated.length,
    coverage,
    density,
    spread,
  };

  return {
    geometry,
    stats: {
      sourceTriangles: sourceTriangleCount,
      sourceCards: cards.length,
      sourceArea: totalArea,
      generatedCards: generated.length,
      generatedTriangles: generated.length * 2,
      generatedArea,
      dimensionScale,
      meanWidth,
      meanLength,
      meanLeafScore,
      repairedPatches,
    },
  };
}

/** Conservative species tuning for the two close-up broadleaf heroes in G2/G4.
 * Other broadleaf species deliberately keep their approved impostor chain until their
 * distinct atlas layouts have capture coverage. */
export function canopyResampleOptionsForAsset(assetId: string): CanopyResampleOptions | null {
  if (assetId === "tree_oak_a") {
    return {
      seed: 9101,
      atlas: OAK_CANOPY_ATLAS,
      coverage: 0.96,
      shellThickness: 0.08,
      spinDeg: 4.5,
      sizeJitter: 0.055,
      baseEmbedRange: [0.028, 0.070],
      normalRadialMix: 0.04,
    };
  }
  if (assetId === "tree_beech_a") {
    return {
      seed: 9201,
      atlas: BEECH_CANOPY_ATLAS,
      coverage: 0.96,
      shellThickness: 0.072,
      spinDeg: 4,
      sizeJitter: 0.05,
      baseEmbedRange: [0.024, 0.062],
      normalRadialMix: 0.035,
    };
  }
  return null;
}
