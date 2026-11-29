import { BufferAttribute, BufferGeometry, Matrix4, Vector3 } from "three/webgpu";

/**
 * Runtime, triangle-budget-neutral restructuring of the close canopy shells in the
 * approved Fantasy tree GLBs.
 *
 * The source LOD0 foliage is made from a few dozen metre-scale 3x3 cards.  After
 * meshopt export those cards are already split into independent triangles, so they
 * cannot be bent as connected sheets in the browser.  Instead this module treats the
 * authored foliage surface as a distribution density and respawns it as many small
 * stem-oriented leaf-cluster quads.  The visible triangle count is deliberately kept
 * at (or one triangle below) the source count: each large 8-triangle card becomes,
 * on average, four independent 2-triangle cards.
 *
 * This is a geometry redistribution, not a procedural texture or a billboard: the
 * approved leaf atlas, material, alpha cutoff, emission and instancing path are all
 * preserved.  It is scoped to hand-placed close LOD0 trees; coarse far LODs remain
 * the approved cheap canopy shells.
 */
export interface CanopyResampleOptions {
  seed: number;
  /** Multiplier for the source triangle budget. 1 means budget-neutral. */
  density?: number;
  /** Target generated geometric card area as a fraction of the source foliage area. */
  coverage?: number;
  widthRange?: readonly [number, number];
  lengthRange?: readonly [number, number];
  /** Signed outward/inward positional spread in metres. */
  shellThickness?: number;
  /** Tangent-plane positional jitter in metres. */
  lateralJitter?: number;
  /** In-plane rotation away from the authored spray direction. */
  spinDeg?: number;
  /** Out-of-plane pitch range away from the authored spray direction. */
  tiltDeg?: readonly [number, number];
  /** Additional roll around the leaf-cluster length axis. */
  rollDeg?: number;
  /** Small deterministic outward push of cluster tips. */
  outwardPush?: number;
  /** Small upward bias of cluster tips. */
  upBias?: number;
}

export interface CanopyResampleStats {
  sourceTriangles: number;
  sourceArea: number;
  generatedCards: number;
  generatedTriangles: number;
  dimensionScale: number;
  meanWidth: number;
  meanLength: number;
}

export interface CanopyResampleResult {
  geometry: BufferGeometry;
  stats: CanopyResampleStats;
}

interface SourceTriangle {
  p0: Vector3;
  p1: Vector3;
  p2: Vector3;
  uv0: readonly [number, number];
  uv1: readonly [number, number];
  uv2: readonly [number, number];
  area: number;
  cumulative: number;
  centre: Vector3;
  width: Vector3;
  tip: Vector3;
  normal: Vector3;
}

interface CardSpec {
  point: Vector3;
  widthAxis: Vector3;
  tipAxis: Vector3;
  normal: Vector3;
  radial: Vector3;
  width: number;
  length: number;
  baseEmbed: number;
  tipWidthScale: number;
  skew: number;
  quadrantU: number;
  quadrantV: number;
  mirrorU: boolean;
}

const UP = new Vector3(0, 1, 0);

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

function clamp01(v: number) {
  return Math.min(1, Math.max(0, v));
}

function lerp(a: number, b: number, t: number) {
  return a + (b - a) * t;
}

function readPosition(attribute: { getX(i: number): number; getY(i: number): number; getZ(i: number): number }, index: number, matrixWorld: Matrix4) {
  return new Vector3(attribute.getX(index), attribute.getY(index), attribute.getZ(index)).applyMatrix4(matrixWorld);
}

function safeNormalized(v: Vector3, fallback: Vector3) {
  if (v.lengthSq() < 1e-10) return fallback.clone();
  return v.normalize();
}

function orthogonalized(tip: Vector3, normal: Vector3) {
  const n = safeNormalized(normal.clone(), new Vector3(0, 1, 0));
  let t = safeNormalized(tip.clone(), new Vector3(0, 1, 0));
  // Remove any normal component first; the original cards are curved, so their UV
  // Jacobian is only a local approximation and is not perfectly orthonormal.
  t.addScaledVector(n, -t.dot(n));
  if (t.lengthSq() < 1e-8) t = new Vector3(0, 1, 0).addScaledVector(n, -n.y).normalize();
  t.normalize();
  let w = new Vector3().crossVectors(t, n);
  if (w.lengthSq() < 1e-8) {
    w = Math.abs(n.y) < 0.9 ? new Vector3().crossVectors(t, UP) : new Vector3(1, 0, 0);
  }
  w.normalize();
  // Preserve the handedness requested by the original UV frame.  cross(width,tip)
  // should point along normal; if the orthogonal fallback flipped it, mirror width.
  if (new Vector3().crossVectors(w, t).dot(n) < 0) w.negate();
  return { width: w, tip: t, normal: n };
}

function triangleUVFrame(p0: Vector3, p1: Vector3, p2: Vector3, uv0: readonly [number, number], uv1: readonly [number, number], uv2: readonly [number, number]) {
  const e1 = new Vector3().subVectors(p1, p0);
  const e2 = new Vector3().subVectors(p2, p0);
  const du1 = uv1[0] - uv0[0], dv1 = uv1[1] - uv0[1];
  const du2 = uv2[0] - uv0[0], dv2 = uv2[1] - uv0[1];
  const det = du1 * dv2 - du2 * dv1;
  const geometricNormal = new Vector3().crossVectors(e1, e2);
  const fallbackNormal = geometricNormal.lengthSq() > 1e-10 ? geometricNormal.normalize() : new Vector3(0, 1, 0);
  if (Math.abs(det) < 1e-8) {
    const tip = Math.abs(fallbackNormal.y) < 0.92
      ? new Vector3().crossVectors(fallbackNormal, new Vector3(1, 0, 0))
      : new Vector3(1, 0, 0);
    return orthogonalized(tip, fallbackNormal);
  }

  // Inverse of the triangle's UV affine map.  The approved atlases have the stem at
  // the high-v edge and the leafy tip at the low-v edge, therefore -dP/dv is the
  // authored stem-to-tip spray direction.
  const dpdu = e1.clone().multiplyScalar(dv2).addScaledVector(e2, -dv1).divideScalar(det);
  const dpdv = e2.clone().multiplyScalar(du1).addScaledVector(e1, -du2).divideScalar(det);
  const width = dpdu.lengthSq() > 1e-10 ? dpdu.normalize() : new Vector3(1, 0, 0);
  const tip = dpdv.lengthSq() > 1e-10 ? dpdv.normalize().negate() : new Vector3(0, 1, 0);
  const normal = new Vector3().crossVectors(width, tip);
  return orthogonalized(tip, normal.lengthSq() > 1e-10 ? normal : fallbackNormal);
}

function binarySearchCumulative(items: SourceTriangle[], area: number) {
  let lo = 0, hi = items.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (items[mid].cumulative < area) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Rebuild one foliage draw range as small stem-oriented cluster cards.
 *
 * `start`/`count` use the same index units as BufferGeometry groups.  `matrixWorld`
 * is the source mesh transform in the asset root; generated positions are transformed
 * back into the source mesh's local space so the existing `part.local` instancing
 * transform remains correct.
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

  const index = source.index;
  const end = Math.min(start + count, index ? index.count : position.count);
  const triangles: SourceTriangle[] = [];
  const min = new Vector3(Infinity, Infinity, Infinity);
  const max = new Vector3(-Infinity, -Infinity, -Infinity);
  let totalArea = 0;

  for (let i = Math.max(0, start); i + 2 < end; i += 3) {
    const ia = index ? index.getX(i) : i;
    const ib = index ? index.getX(i + 1) : i + 1;
    const ic = index ? index.getX(i + 2) : i + 2;
    if (ia === ib || ia === ic || ib === ic) continue;
    const p0 = readPosition(position, ia, matrixWorld);
    const p1 = readPosition(position, ib, matrixWorld);
    const p2 = readPosition(position, ic, matrixWorld);
    const area = new Vector3().crossVectors(
      new Vector3().subVectors(p1, p0),
      new Vector3().subVectors(p2, p0),
    ).length() * 0.5;
    if (!(area > 1e-7) || !Number.isFinite(area)) continue;
    const uv0 = [uv.getX(ia), uv.getY(ia)] as const;
    const uv1 = [uv.getX(ib), uv.getY(ib)] as const;
    const uv2 = [uv.getX(ic), uv.getY(ic)] as const;
    const centre = p0.clone().add(p1).add(p2).divideScalar(3);
    for (const p of [p0, p1, p2]) {
      min.min(p);
      max.max(p);
    }
    totalArea += area;
    triangles.push({
      p0, p1, p2, uv0, uv1, uv2, area, cumulative: totalArea, centre,
      width: new Vector3(), tip: new Vector3(), normal: new Vector3(0, 1, 0),
    });
  }

  if (!triangles.length || !(totalArea > 0)) return null;

  const centre = min.clone().add(max).multiplyScalar(0.5);
  // The vertical centre of a crown shell is more useful slightly above the midpoint:
  // it prevents lower skirts from being interpreted as inward-facing ceiling cards.
  centre.y = min.y + (max.y - min.y) * 0.54;

  for (const tri of triangles) {
    const frame = triangleUVFrame(tri.p0, tri.p1, tri.p2, tri.uv0, tri.uv1, tri.uv2);
    const radial = new Vector3().subVectors(tri.centre, centre);
    if (radial.lengthSq() > 1e-8 && frame.normal.dot(radial) < 0) {
      frame.width.negate();
      frame.normal.negate();
    }
    tri.width.copy(frame.width);
    tri.tip.copy(frame.tip);
    tri.normal.copy(frame.normal);
  }

  const density = Math.max(0.05, options.density ?? 1);
  const sourceTriangleCount = triangles.length;
  const cardCount = Math.max(1, Math.floor(sourceTriangleCount * density / 2));
  const widthRange = options.widthRange ?? [0.58, 0.82] as const;
  const lengthRange = options.lengthRange ?? [0.72, 1.02] as const;
  const shellThickness = options.shellThickness ?? 0.38;
  const lateralJitter = options.lateralJitter ?? 0.11;
  const spinRad = (options.spinDeg ?? 18) * Math.PI / 180;
  const tiltRange = options.tiltDeg ?? [8, 28] as const;
  const rollRad = (options.rollDeg ?? 22) * Math.PI / 180;
  const outwardPush = options.outwardPush ?? 0.11;
  const upBias = options.upBias ?? 0.08;
  const seed = Math.round(options.seed);
  const scramble = canopyHash01(seed, 0, 17) * 0.61803398875;
  const specs: CardSpec[] = [];

  for (let cardIndex = 0; cardIndex < cardCount; cardIndex++) {
    const h = (channel: number) => canopyHash01(seed, cardIndex + 1, channel);
    const uArea = (((cardIndex + 0.5) / cardCount) + scramble) % 1;
    const tri = triangles[binarySearchCumulative(triangles, uArea * totalArea)];
    const r1 = h(1), r2 = h(2);
    const su = Math.sqrt(r1);
    const b0 = 1 - su;
    const b1 = su * (1 - r2);
    const b2 = su * r2;
    const point = tri.p0.clone().multiplyScalar(b0)
      .addScaledVector(tri.p1, b1)
      .addScaledVector(tri.p2, b2);

    // Thicken the authored shell instead of leaving all small cards coplanar.  The
    // distribution is slightly outward-biased but remains centred on the leaf mass.
    point.addScaledVector(tri.normal, (h(3) - 0.42) * shellThickness);
    point.addScaledVector(tri.width, (h(4) - 0.5) * lateralJitter);
    point.addScaledVector(tri.tip, (h(5) - 0.5) * lateralJitter * 0.75);

    const spin = (h(6) * 2 - 1) * spinRad;
    const widthAxis = tri.width.clone().applyAxisAngle(tri.normal, spin);
    const tipAxis = tri.tip.clone().applyAxisAngle(tri.normal, spin);
    const tilt = lerp(tiltRange[0], tiltRange[1], h(7)) * Math.PI / 180;
    // Either pitch direction is valid for double-sided leaf clusters.  The uneven
    // hash distribution breaks the very regular pinwheel rhythm without forcing a
    // species-wide artificial droop.
    tipAxis.applyAxisAngle(widthAxis, (h(8) < 0.62 ? 1 : -1) * tilt);

    const radial = new Vector3(point.x - centre.x, 0, point.z - centre.z);
    const crownRadial = radial.lengthSq() > 1e-8 ? radial.normalize() : tri.normal.clone();
    const volumeRadial = new Vector3().subVectors(point, centre);
    const shadingRadial = volumeRadial.lengthSq() > 1e-8 ? volumeRadial.normalize() : crownRadial.clone();
    tipAxis.addScaledVector(crownRadial, outwardPush * (0.45 + 0.55 * h(9)));
    tipAxis.addScaledVector(UP, upBias * (h(10) - 0.32));
    tipAxis.normalize();
    widthAxis.addScaledVector(tipAxis, -widthAxis.dot(tipAxis));
    if (widthAxis.lengthSq() < 1e-8) widthAxis.crossVectors(tipAxis, UP);
    widthAxis.normalize();
    widthAxis.applyAxisAngle(tipAxis, (h(11) * 2 - 1) * rollRad);
    const normal = new Vector3().crossVectors(widthAxis, tipAxis).normalize();

    const width = lerp(widthRange[0], widthRange[1], h(12));
    const length = lerp(lengthRange[0], lengthRange[1], h(13));

    const quadrantU = h(14) < 0.5 ? 0 : 0.5;
    const quadrantV = h(15) < 0.5 ? 0 : 0.5;
    specs.push({
      point,
      widthAxis,
      tipAxis,
      normal,
      radial: shadingRadial.clone(),
      width,
      length,
      baseEmbed: 0.31 + 0.17 * h(16),
      tipWidthScale: 0.86 + 0.11 * h(17),
      skew: (h(18) - 0.5) * 0.12,
      quadrantU,
      quadrantV,
      mirrorU: h(19) < 0.5,
    });
  }

  // Preserve the original surface-area budget closely.  Coverage below one is a
  // controlled opening of the overly solid canopy, not a hidden triangle/area cut.
  const coverage = clamp01(options.coverage ?? 0.92);
  const rawArea = Math.max(1e-8, specs.reduce((sum, spec) => sum + spec.width * spec.length, 0));
  const dimensionScale = Math.min(1.18, Math.max(0.85, Math.sqrt((coverage * totalArea) / rawArea)));
  let meanWidth = 0, meanLength = 0;
  for (const spec of specs) {
    spec.width *= dimensionScale;
    spec.length *= dimensionScale;
    meanWidth += spec.width / specs.length;
    meanLength += spec.length / specs.length;
  }

  const inverse = matrixWorld.clone().invert();
  const positions = new Float32Array(specs.length * 4 * 3);
  const normals = new Float32Array(specs.length * 4 * 3);
  const tangents = new Float32Array(specs.length * 4 * 4);
  const colors = new Float32Array(specs.length * 4 * 4);
  const uvs = new Float32Array(specs.length * 4 * 2);
  const indices = specs.length * 4 <= 65535 ? new Uint16Array(specs.length * 6) : new Uint32Array(specs.length * 6);

  const assetPoint = new Vector3();
  const localPoint = new Vector3();
  const localNormal = new Vector3();
  const localTangent = new Vector3();
  const shadingBase = new Vector3();

  for (let cardIndex = 0; cardIndex < specs.length; cardIndex++) {
    const spec = specs[cardIndex];
    const halfW = spec.width * 0.5;
    const base = spec.point.clone().addScaledVector(spec.tipAxis, -spec.length * spec.baseEmbed);
    const tip = base.clone().addScaledVector(spec.tipAxis, spec.length);
    const skew = spec.skew * spec.width;
    const topHalfW = halfW * spec.tipWidthScale;
    const corners = [
      base.clone().addScaledVector(spec.widthAxis, -halfW),
      base.clone().addScaledVector(spec.widthAxis, halfW),
      tip.clone().addScaledVector(spec.widthAxis, topHalfW + skew),
      tip.clone().addScaledVector(spec.widthAxis, -topHalfW + skew),
    ];

    // Canopy-style soft normals suppress the hard triangular terminator of the old
    // coplanar sheets.  Small width/tip-dependent terms fake a shallow cup even though
    // the card itself remains a cheap two-triangle quad.
    shadingBase.copy(spec.normal).multiplyScalar(0.30)
      .addScaledVector(spec.radial, 0.28)
      .addScaledVector(UP, 0.42)
      .normalize();
    // The atlas v axis runs from leaf tip to stem (low-to-high v).  Mirroring u
    // flips both the geometric tangent and the bitangent handedness.
    localTangent.copy(spec.widthAxis)
      .multiplyScalar(spec.mirrorU ? -1 : 1)
      .transformDirection(inverse);
    const tangentW = spec.mirrorU ? 1 : -1;
    const vertexU = [0, 1, 1, 0];
    const vertexW = [0, 0, 1, 1];
    for (let corner = 0; corner < 4; corner++) {
      const vi = cardIndex * 4 + corner;
      assetPoint.copy(corners[corner]);
      localPoint.copy(assetPoint).applyMatrix4(inverse);
      positions[vi * 3] = localPoint.x;
      positions[vi * 3 + 1] = localPoint.y;
      positions[vi * 3 + 2] = localPoint.z;

      localNormal.copy(shadingBase)
        .addScaledVector(spec.widthAxis, (vertexU[corner] - 0.5) * 0.18)
        .addScaledVector(spec.tipAxis, (vertexW[corner] - 0.42) * 0.13)
        .normalize()
        .transformDirection(inverse);
      normals[vi * 3] = localNormal.x;
      normals[vi * 3 + 1] = localNormal.y;
      normals[vi * 3 + 2] = localNormal.z;

      tangents[vi * 4] = localTangent.x;
      tangents[vi * 4 + 1] = localTangent.y;
      tangents[vi * 4 + 2] = localTangent.z;
      tangents[vi * 4 + 3] = tangentW;

      colors[vi * 4] = 1;
      colors[vi * 4 + 1] = 1;
      colors[vi * 4 + 2] = 1;
      colors[vi * 4 + 3] = 1;
    }

    const inset = 0.008;
    const uMin = spec.quadrantU + inset;
    const uMax = spec.quadrantU + 0.5 - inset;
    const vMin = spec.quadrantV + inset;
    const vMax = spec.quadrantV + 0.5 - inset;
    const uLeft = spec.mirrorU ? uMax : uMin;
    const uRight = spec.mirrorU ? uMin : uMax;
    // High v is the stem/base in the approved atlas, low v is the leafy tip.
    const cornerUVs = [
      [uLeft, vMax],
      [uRight, vMax],
      [uRight, vMin],
      [uLeft, vMin],
    ] as const;
    for (let corner = 0; corner < 4; corner++) {
      const vi = cardIndex * 4 + corner;
      uvs[vi * 2] = cornerUVs[corner][0];
      uvs[vi * 2 + 1] = cornerUVs[corner][1];
    }

    const ii = cardIndex * 6;
    const vi = cardIndex * 4;
    indices[ii] = vi;
    indices[ii + 1] = vi + 1;
    indices[ii + 2] = vi + 2;
    indices[ii + 3] = vi;
    indices[ii + 4] = vi + 2;
    indices[ii + 5] = vi + 3;
  }

  const geometry = new BufferGeometry();
  geometry.setAttribute("position", new BufferAttribute(positions, 3));
  geometry.setAttribute("normal", new BufferAttribute(normals, 3));
  geometry.setAttribute("tangent", new BufferAttribute(tangents, 4));
  geometry.setAttribute("uv", new BufferAttribute(uvs, 2));
  geometry.setAttribute("color", new BufferAttribute(colors, 4));
  geometry.setIndex(new BufferAttribute(indices, 1));
  geometry.computeBoundingBox();
  geometry.computeBoundingSphere();
  geometry.userData.canopyResample = {
    seed,
    sourceTriangles: sourceTriangleCount,
    generatedCards: specs.length,
    coverage,
  };

  return {
    geometry,
    stats: {
      sourceTriangles: sourceTriangleCount,
      sourceArea: totalArea,
      generatedCards: specs.length,
      generatedTriangles: specs.length * 2,
      dimensionScale,
      meanWidth,
      meanLength,
    },
  };
}

/** Conservative species tuning for the two close-up broadleaf heroes in G2/G4. */
export function canopyResampleOptionsForAsset(assetId: string): CanopyResampleOptions | null {
  if (assetId === "tree_oak_a") {
    return {
      seed: 9101,
      widthRange: [0.58, 0.82],
      lengthRange: [0.72, 1.02],
      coverage: 0.92,
      shellThickness: 0.38,
      spinDeg: 18,
      tiltDeg: [8, 28],
      rollDeg: 22,
    };
  }
  if (assetId === "tree_beech_a") {
    return {
      seed: 9201,
      widthRange: [0.54, 0.78],
      lengthRange: [0.68, 0.96],
      coverage: 0.94,
      shellThickness: 0.34,
      spinDeg: 16,
      tiltDeg: [7, 25],
      rollDeg: 20,
      outwardPush: 0.095,
    };
  }
  return null;
}
