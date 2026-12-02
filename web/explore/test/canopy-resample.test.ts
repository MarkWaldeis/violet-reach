import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { BufferAttribute, BufferGeometry, Matrix4, Vector3 } from "three/webgpu";
import { canopyAtlasLeafScore, canopyHash01, canopyResampleOptionsForAsset, resampleCanopyFoliage } from "../src/canopy-resample.ts";
import { BEECH_CANOPY_ATLAS, OAK_CANOPY_ATLAS, type CanopyAtlasProfile } from "../src/canopy-atlas-profiles.ts";

interface CardPlacement {
  x?: number;
  y?: number;
  z?: number;
  qx?: 0 | 1;
  qy?: 0 | 1;
}

function makeLargeCardGeometry(placements: CardPlacement[] = [{}]) {
  // Authored 3x3 leaf-card shells: eight triangles each, stem/high-v at the lower/inward
  // row and leaf-tip/low-v at the outer row, with shallow cupping and deliberately
  // downward-biased custom normals so tests can distinguish authored-normal interpolation
  // from synthetic up/radial normal replacement.
  const positions: number[] = [];
  const uvs: number[] = [];
  const normals: number[] = [];
  const colors: number[] = [];
  const indices: number[] = [];
  for (const placement of placements) {
    const baseIndex = positions.length / 3;
    const ox = placement.x ?? 0, oy = placement.y ?? 0, oz = placement.z ?? 0;
    const qx = placement.qx ?? 0, qy = placement.qy ?? 0;
    for (let iv = 0; iv < 3; iv++) {
      const w = iv / 2;
      for (let iu = 0; iu < 3; iu++) {
        const u = iu / 2;
        positions.push(
          ox + (u - 0.5) * 2,
          oy + 5 + w * 2,
          oz + Math.sin(Math.PI * u) * Math.sin(Math.PI * w) * 0.12,
        );
        uvs.push(
          qx * 0.5 + 0.008 + u * 0.484,
          qy * 0.5 + 0.492 - w * 0.484,
        );
        const n = new Vector3((u - 0.5) * 0.35, -0.9, (w - 0.5) * 0.25).normalize();
        normals.push(n.x, n.y, n.z);
        colors.push(0.75 + u * 0.2, 0.8 + w * 0.1, 0.9, 1);
      }
    }
    for (let iv = 0; iv < 2; iv++) {
      for (let iu = 0; iu < 2; iu++) {
        const a = baseIndex + iv * 3 + iu;
        const b = a + 1;
        const c = a + 3;
        const d = c + 1;
        indices.push(a, b, d, a, d, c);
      }
    }
  }
  const geometry = new BufferGeometry();
  geometry.setAttribute("position", new BufferAttribute(new Float32Array(positions), 3));
  geometry.setAttribute("uv", new BufferAttribute(new Float32Array(uvs), 2));
  geometry.setAttribute("normal", new BufferAttribute(new Float32Array(normals), 3));
  geometry.setAttribute("color", new BufferAttribute(new Float32Array(colors), 4));
  geometry.setIndex(new BufferAttribute(new Uint16Array(indices), 1));
  return geometry;
}

function makeFragmentedCardGeometry() {
  // Six triangles of one card (two quads deliberately absent), unrolled and jittered by
  // millimetre-scale duplicated-vertex errors like the custom-normal meshopt export.
  const plain = makeLargeCardGeometry();
  const positions: number[] = [], uvs: number[] = [], normals: number[] = [], colors: number[] = [], indices: number[] = [];
  const keepTriangles = [0, 1, 2, 3, 6, 7];
  for (const tri of keepTriangles) {
    for (let corner = 0; corner < 3; corner++) {
      const src = plain.index!.getX(tri * 3 + corner);
      const dst = positions.length / 3;
      const jx = (canopyHash01(44, tri, corner) - 0.5) * 0.018;
      const jy = (canopyHash01(45, tri, corner) - 0.5) * 0.018;
      positions.push(plain.attributes.position.getX(src) + jx, plain.attributes.position.getY(src) + jy, plain.attributes.position.getZ(src));
      uvs.push(plain.attributes.uv.getX(src), plain.attributes.uv.getY(src));
      normals.push(plain.attributes.normal.getX(src), plain.attributes.normal.getY(src), plain.attributes.normal.getZ(src));
      colors.push(plain.attributes.color.getX(src), plain.attributes.color.getY(src), plain.attributes.color.getZ(src), 1);
      indices.push(dst);
    }
  }
  const geometry = new BufferGeometry();
  geometry.setAttribute("position", new BufferAttribute(new Float32Array(positions), 3));
  geometry.setAttribute("uv", new BufferAttribute(new Float32Array(uvs), 2));
  geometry.setAttribute("normal", new BufferAttribute(new Float32Array(normals), 3));
  geometry.setAttribute("color", new BufferAttribute(new Float32Array(colors), 4));
  geometry.setIndex(new BufferAttribute(new Uint16Array(indices), 1));
  return geometry;
}

function intraQuadrantUV(u: number, v: number): [number, number] {
  const qu = u < 0.5 ? 0 : 0.5;
  const qv = v < 0.5 ? 0 : 0.5;
  return [(u - qu - 0.008) / 0.484, (v - qv - 0.008) / 0.484];
}

function testProfile(rows: readonly [number, number, number, number]): CanopyAtlasProfile {
  // resolution 4; rows are normalized-v rows, values are packed per quadrant
  const make = (enabled: boolean) => rows.map((row) => Array.from({ length: 4 }, () => enabled ? row : 0)).flat();
  return {
    resolution: 4,
    quadrants: [true, false, false, false].map((enabled) => new Uint8Array(make(enabled)).reduce((hex, value) => hex + value.toString(16).padStart(2, "0"), "")),
  };
}

function trianglesArea(geometry: BufferGeometry) {
  const position = geometry.attributes.position;
  const index = geometry.index;
  const a = new Vector3(), b = new Vector3(), c = new Vector3();
  const ab = new Vector3(), ac = new Vector3();
  let area = 0;
  for (let i = 0; i < (index ? index.count : position.count); i += 3) {
    const ids = [0, 1, 2].map((k) => index ? index.getX(i + k) : i + k);
    a.fromBufferAttribute(position, ids[0]);
    b.fromBufferAttribute(position, ids[1]);
    c.fromBufferAttribute(position, ids[2]);
    ab.subVectors(b, a);
    ac.subVectors(c, a);
    area += new Vector3().crossVectors(ab, ac).length() * 0.5;
  }
  return area;
}

test("canopy hash is deterministic, position independent and bounded", () => {
  assert.equal(canopyHash01(9101, 17, 3), canopyHash01(9101, 17, 3));
  assert.notEqual(canopyHash01(9101, 17, 3), canopyHash01(9101, 18, 3));
  assert.notEqual(canopyHash01(9101, 17, 3), canopyHash01(9201, 17, 3));
  for (let i = 0; i < 100; i++) {
    const h = canopyHash01(9101, i, 9);
    assert.ok(h >= 0 && h < 1);
  }
});

test("close canopy resampling preserves the triangle budget while quadrupling card count", () => {
  const source = makeLargeCardGeometry();
  const result = resampleCanopyFoliage(source, 0, source.index!.count, new Matrix4(), { seed: 9101 })!;

  assert.equal(result.stats.sourceTriangles, 8);
  assert.equal(result.stats.sourceCards, 1);
  assert.equal(result.stats.generatedCards, 4);
  assert.equal(result.stats.generatedTriangles, 8);
  assert.equal(result.geometry.attributes.position.count, 16);
  assert.equal(result.geometry.index!.count, 24);
  assert.equal(result.geometry.attributes.uv.count, 16);
  assert.equal(result.geometry.attributes.normal.count, 16);
  assert.equal(result.geometry.attributes.tangent.count, 16);
  assert.equal(result.geometry.attributes.tangent.itemSize, 4);
  assert.equal(result.geometry.attributes.color.itemSize, 4);

  const ratio = trianglesArea(result.geometry) / result.stats.sourceArea;
  assert.ok(ratio > 0.55 && ratio < 1.05, `generated/source geometric area ratio ${ratio}`);
  assert.ok(result.stats.meanWidth > 0.45 && result.stats.meanWidth < 1.2, `mean width ${result.stats.meanWidth}`);
  assert.ok(result.stats.meanLength > 0.4 && result.stats.meanLength < 1.2, `mean length ${result.stats.meanLength}`);
});

test("generated UVs are leaf-domain subwindows rather than duplicated stem-bearing quadrants", () => {
  const source = makeLargeCardGeometry();
  const result = resampleCanopyFoliage(source, 0, source.index!.count, new Matrix4(), { seed: 9101 })!;
  const uv = result.geometry.attributes.uv;
  for (let card = 0; card < result.stats.generatedCards; card++) {
    const base = card * 4;
    const us: number[] = [], vs: number[] = [];
    for (let corner = 0; corner < 4; corner++) {
      const intra = intraQuadrantUV(uv.getX(base + corner), uv.getY(base + corner));
      us.push(intra[0]);
      vs.push(intra[1]);
      assert.ok(intra[0] >= -0.01 && intra[0] <= 1.01, `u ${intra[0]}`);
      assert.ok(intra[1] >= -0.01 && intra[1] <= 0.89, `stem-side v ${intra[1]}`);
    }
    const du = Math.max(...us) - Math.min(...us);
    const dv = Math.max(...vs) - Math.min(...vs);
    assert.ok(du < 0.47, `u window span ${du}`);
    assert.ok(dv < 0.42, `v window span ${dv}`);
    assert.ok(uv.getY(base) > uv.getY(base + 3), "left edge stem-to-tip v direction");
    assert.ok(uv.getY(base + 1) > uv.getY(base + 2), "right edge stem-to-tip v direction");
  }
});

test("resampled patches stay anchored to the authored surface and preserve authored normals/colours", () => {
  const source = makeLargeCardGeometry();
  const result = resampleCanopyFoliage(source, 0, source.index!.count, new Matrix4(), { seed: 9101 })!;
  const position = result.geometry.attributes.position;
  const normal = result.geometry.attributes.normal;
  const color = result.geometry.attributes.color;
  let meanNormalY = 0;
  let minRed = 1, maxRed = 0;
  for (let i = 0; i < position.count; i++) {
    assert.ok(Number.isFinite(position.getX(i)) && Number.isFinite(position.getY(i)) && Number.isFinite(position.getZ(i)));
    const len = Math.hypot(normal.getX(i), normal.getY(i), normal.getZ(i));
    assert.ok(Math.abs(len - 1) < 1e-4, `normal length ${len}`);
    meanNormalY += normal.getY(i) / position.count;
    minRed = Math.min(minRed, color.getX(i));
    maxRed = Math.max(maxRed, color.getX(i));
  }
  // The synthetic source normals point mostly downward.  Any return to the r5 up/radial
  // shading mixture violates this bound even after the very small radial correction.
  assert.ok(meanNormalY < -0.75, `mean authored normal y ${meanNormalY}`);
  assert.ok(maxRed - minRed > 0.08, `interpolated colour variation ${minRed}..${maxRed}`);

  const box = result.geometry.boundingBox!;
  assert.ok(box.min.x > -1.35 && box.max.x < 1.35, `x expansion ${box.min.x}..${box.max.x}`);
  assert.ok(box.min.y > 4.35 && box.max.y < 7.65, `y expansion ${box.min.y}..${box.max.y}`);
  assert.ok(box.min.z > -0.35 && box.max.z < 0.45, `z expansion ${box.min.z}..${box.max.z}`);
});

test("fragmented exported cap triangles are reconnected without long ribbon artefacts", () => {
  const source = makeFragmentedCardGeometry();
  const result = resampleCanopyFoliage(source, 0, source.index!.count, new Matrix4(), { seed: 9101 })!;
  const position = result.geometry.attributes.position;
  assert.ok(result.stats.generatedCards >= 2);
  for (let card = 0; card < result.stats.generatedCards; card++) {
    const p = [0, 1, 2, 3].map((corner) => new Vector3(
      position.getX(card * 4 + corner),
      position.getY(card * 4 + corner),
      position.getZ(card * 4 + corner),
    ));
    const width = p[0].distanceTo(p[1]);
    const length = p[0].clone().add(p[1]).multiplyScalar(0.5)
      .distanceTo(p[2].clone().add(p[3]).multiplyScalar(0.5));
    assert.ok(width > 0.08 && width < 1.45, `fragment card width ${width}`);
    assert.ok(length > 0.08 && length < 1.45, `fragment card length ${length}`);
  }
});

test("alpha-aware mass allocation favours leaf-bearing source cards at reduced LOD density", () => {
  // Two spatially separated cards use different atlas quadrants.  Only quadrant zero has
  // leaf mass in this test raster; transparent/woody quadrants keep just the tiny silhouette floor.
  const profile = testProfile([255, 255, 255, 255]);
  const source = makeLargeCardGeometry([
    { x: -4, qx: 0, qy: 0 },
    { x: 4, qx: 1, qy: 0 },
  ]);
  const result = resampleCanopyFoliage(source, 0, source.index!.count, new Matrix4(), {
    seed: 9101,
    density: 0.5,
    atlas: profile,
  })!;
  assert.equal(result.stats.generatedCards, 4);
  assert.ok(result.stats.meanLeafScore > 0.95, `mean leaf score ${result.stats.meanLeafScore}`);
  assert.ok(result.geometry.boundingBox!.max.x < -2.0, `leafless card still spawned through x=${result.geometry.boundingBox!.max.x}`);
});

test("reduced LOD density remains budget-neutral within the integer card rounding bound", () => {
  const source = makeLargeCardGeometry([{}, { x: 3, qx: 1 }, { z: 3, qy: 1 }, { x: 3, z: 3, qx: 1, qy: 1 }]);
  for (const density of [1, 0.5, 0.234, 0.067]) {
    const result = resampleCanopyFoliage(source, 0, source.index!.count, new Matrix4(), { seed: 9101, density })!;
    const budget = result.stats.sourceTriangles * density;
    assert.ok(result.stats.generatedTriangles <= budget + 1e-7, `${result.stats.generatedTriangles} > ${budget}`);
    assert.ok(budget - result.stats.generatedTriangles < 2, `rounding loss ${budget - result.stats.generatedTriangles}`);
  }
});

test("embedded atlas profiles encode leaf mass and suppress the basal strip", () => {
  for (const profile of [OAK_CANOPY_ATLAS, BEECH_CANOPY_ATLAS]) {
    assert.equal(profile.resolution, 16);
    assert.equal(profile.quadrants.length, 4);
    assert.ok(profile.quadrants.every((hex) => hex.length === 16 * 16 * 2));
    let middle = 0, basal = 0;
    for (let q = 0; q < 4; q++) {
      for (let x = 0; x < 16; x++) {
        for (let y = 4; y < 11; y++) middle += canopyAtlasLeafScore(profile, q, (x + 0.5) / 16, (y + 0.5) / 16);
        for (let y = 13; y < 16; y++) basal += canopyAtlasLeafScore(profile, q, (x + 0.5) / 16, (y + 0.5) / 16);
      }
    }
    assert.ok(middle > basal * 8, `middle/basal leaf scores ${middle}/${basal}`);
  }
});

test("resampling is deterministic, non-mutating and reacts only to explicit seed/configuration changes", () => {
  const immutable = makeLargeCardGeometry();
  const positionsBefore = Array.from(immutable.attributes.position.array);
  const indexBefore = Array.from(immutable.index!.array);
  resampleCanopyFoliage(immutable, 0, 24, new Matrix4(), { seed: 9101 });
  assert.deepEqual(Array.from(immutable.attributes.position.array), positionsBefore);
  assert.deepEqual(Array.from(immutable.index!.array), indexBefore);

  const a = resampleCanopyFoliage(makeLargeCardGeometry(), 0, 24, new Matrix4(), { seed: 9101 })!;
  const b = resampleCanopyFoliage(makeLargeCardGeometry(), 0, 24, new Matrix4(), { seed: 9101 })!;
  const c = resampleCanopyFoliage(makeLargeCardGeometry(), 0, 24, new Matrix4(), { seed: 9102 })!;
  assert.deepEqual(Array.from(a.geometry.attributes.position.array), Array.from(b.geometry.attributes.position.array));
  assert.deepEqual(Array.from(a.geometry.attributes.uv.array), Array.from(b.geometry.attributes.uv.array));
  assert.notDeepEqual(Array.from(a.geometry.attributes.position.array), Array.from(c.geometry.attributes.position.array));
});

test("normalized quantized GLB attributes are decoded before sampling", () => {
  const plain = makeLargeCardGeometry();
  const srcPos = plain.attributes.position;
  const srcUv = plain.attributes.uv;
  const qPos = new Int16Array(srcPos.count * 3);
  const qUv = new Uint16Array(srcUv.count * 2);
  // Store metres/10 in signed normalized coordinates; matrixWorld scale 10 restores metres.
  for (let i = 0; i < srcPos.count; i++) {
    qPos[i * 3] = Math.round(srcPos.getX(i) / 10 * 32767);
    qPos[i * 3 + 1] = Math.round(srcPos.getY(i) / 10 * 32767);
    qPos[i * 3 + 2] = Math.round(srcPos.getZ(i) / 10 * 32767);
    qUv[i * 2] = Math.round(srcUv.getX(i) * 65535);
    qUv[i * 2 + 1] = Math.round(srcUv.getY(i) * 65535);
  }
  const quantized = new BufferGeometry();
  quantized.setAttribute("position", new BufferAttribute(qPos, 3, true));
  quantized.setAttribute("uv", new BufferAttribute(qUv, 2, true));
  quantized.setIndex(plain.index!.clone());
  const matrix = new Matrix4().makeScale(10, 10, 10);
  const result = resampleCanopyFoliage(quantized, 0, quantized.index!.count, matrix, { seed: 9101 })!;
  assert.equal(result.stats.generatedTriangles, 8);
  assert.ok(result.stats.sourceArea > 3.5 && result.stats.sourceArea < 4.5, `source area ${result.stats.sourceArea}`);

  // Positions are stored back in the quantized mesh's small local units, not in metres.
  const box = result.geometry.boundingBox!;
  assert.ok(box.max.y < 0.9 && box.min.y > 0.35, `local y bounds ${box.min.y}..${box.max.y}`);
  const worldY0 = (box.min.y * 10), worldY1 = (box.max.y * 10);
  assert.ok(worldY0 > 4.35 && worldY1 < 7.65, `world y bounds ${worldY0}..${worldY1}`);
});

test("species tuning is explicit, leaf-aware and conservative", () => {
  const oak = canopyResampleOptionsForAsset("tree_oak_a")!;
  const beech = canopyResampleOptionsForAsset("tree_beech_a")!;
  assert.equal(oak.seed, 9101);
  assert.equal(beech.seed, 9201);
  assert.equal(oak.atlas, OAK_CANOPY_ATLAS);
  assert.equal(beech.atlas, BEECH_CANOPY_ATLAS);
  assert.ok((oak.coverage ?? 1) < 1 && (beech.coverage ?? 1) < 1);
  assert.ok((oak.shellThickness ?? 1) <= 0.08 && (beech.shellThickness ?? 1) <= 0.072);
  assert.equal(canopyResampleOptionsForAsset("tree_ancient_a"), null);
  assert.equal(canopyResampleOptionsForAsset("bush_lush_a"), null);
});

test("runtime wiring keeps legacy canopy resampling opt-in and preserves LOD0-derived density when enabled", () => {
  const source = readFileSync(new URL("../src/instance-assets.ts", import.meta.url), "utf8");
  assert.match(source, /CANOPY_RESAMPLE_ENABLED = CANOPY_RESAMPLE_PARAM !== null && qaFlag/);
  assert.match(source, /canopyresample=0/);
  assert.match(source, /index <= 2 \|\| CANOPY_RESAMPLE_ALL_LODS/);
  assert.match(source, /targetFoliageTriangles \/ lod0FoliageTriangles/);
  assert.match(source, /baseMat = canopySource\.material/);
  assert.match(source, /canopySource\.mesh\.geometry/);

  const farSource = readFileSync(new URL("../src/far-vegetation.ts", import.meta.url), "utf8");
  assert.match(farSource, /CANOPY_RESAMPLE_FAR/);
  assert.match(farSource, /lod3FoliageTriangles \/ lod0FoliageTriangles/);
  assert.match(farSource, /sourceMaterial = canopySource\.material/);
  assert.match(farSource, /transformSource = canopySource\.mesh/);
});

test("invalid or undersized draw ranges are ignored safely", () => {
  const source = makeLargeCardGeometry();
  assert.equal(resampleCanopyFoliage(source, 0, 6, new Matrix4(), { seed: 1 }), null);
  const noUv = new BufferGeometry();
  noUv.setAttribute("position", source.attributes.position.clone());
  noUv.setIndex(source.index!.clone());
  assert.equal(resampleCanopyFoliage(noUv, 0, 24, new Matrix4(), { seed: 1 }), null);
});
