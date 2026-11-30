import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { BufferAttribute, BufferGeometry, Matrix4, Vector3 } from "three/webgpu";
import { canopyHash01, canopyResampleOptionsForAsset, resampleCanopyFoliage } from "../src/canopy-resample.ts";

function makeLargeCardGeometry() {
  // One authored 3x3 leaf-card shell: eight triangles, stem/high-v at y=5 and
  // leaf-tip/low-v at y=7, with a shallow cup so the UV frame is non-degenerate.
  const positions: number[] = [];
  const uvs: number[] = [];
  for (let iv = 0; iv < 3; iv++) {
    const w = iv / 2;
    for (let iu = 0; iu < 3; iu++) {
      const u = iu / 2;
      positions.push((u - 0.5) * 2, 5 + w * 2, Math.sin(Math.PI * u) * Math.sin(Math.PI * w) * 0.12);
      uvs.push(0.008 + u * 0.484, 0.992 - w * 0.484);
    }
  }
  const indices: number[] = [];
  for (let iv = 0; iv < 2; iv++) {
    for (let iu = 0; iu < 2; iu++) {
      const a = iv * 3 + iu;
      const b = a + 1;
      const c = a + 3;
      const d = c + 1;
      indices.push(a, b, d, a, d, c);
    }
  }
  const geometry = new BufferGeometry();
  geometry.setAttribute("position", new BufferAttribute(new Float32Array(positions), 3));
  geometry.setAttribute("uv", new BufferAttribute(new Float32Array(uvs), 2));
  geometry.setIndex(new BufferAttribute(new Uint16Array(indices), 1));
  return geometry;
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
  const result = resampleCanopyFoliage(source, 0, source.index!.count, new Matrix4(), {
    seed: 9101,
    widthRange: [0.58, 0.82],
    lengthRange: [0.72, 1.02],
  })!;

  assert.equal(result.stats.sourceTriangles, 8);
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
  assert.ok(ratio > 0.68 && ratio < 1.12, `generated/source geometric area ratio ${ratio}`);
  assert.ok(result.stats.meanWidth > 0.5 && result.stats.meanWidth < 1.1, `mean width ${result.stats.meanWidth}`);
  assert.ok(result.stats.meanLength > 0.6 && result.stats.meanLength < 1.3, `mean length ${result.stats.meanLength}`);
});

test("resampled cards are finite, stem-oriented, softly normed and inside a bounded crown expansion", () => {
  const source = makeLargeCardGeometry();
  const result = resampleCanopyFoliage(source, 0, source.index!.count, new Matrix4(), { seed: 9101 })!;
  const position = result.geometry.attributes.position;
  const normal = result.geometry.attributes.normal;
  const uv = result.geometry.attributes.uv;
  const color = result.geometry.attributes.color;

  for (let i = 0; i < position.count; i++) {
    assert.ok(Number.isFinite(position.getX(i)) && Number.isFinite(position.getY(i)) && Number.isFinite(position.getZ(i)));
    const len = Math.hypot(normal.getX(i), normal.getY(i), normal.getZ(i));
    assert.ok(Math.abs(len - 1) < 1e-4, `normal length ${len}`);
    assert.deepEqual([color.getX(i), color.getY(i), color.getZ(i), color.getW(i)], [1, 1, 1, 1]);
  }

  for (let card = 0; card < result.stats.generatedCards; card++) {
    const base = card * 4;
    // High-v stem at the base row, low-v leafy tip at the far row.
    assert.ok(uv.getY(base) > uv.getY(base + 3), "left edge stem-to-tip v direction");
    assert.ok(uv.getY(base + 1) > uv.getY(base + 2), "right edge stem-to-tip v direction");
    for (let corner = 0; corner < 4; corner++) {
      assert.ok(uv.getX(base + corner) >= 0.007 && uv.getX(base + corner) <= 0.993);
      assert.ok(uv.getY(base + corner) >= 0.007 && uv.getY(base + corner) <= 0.993);
    }
  }

  const box = result.geometry.boundingBox!;
  assert.ok(box.min.x > -2.25 && box.max.x < 2.25, `x expansion ${box.min.x}..${box.max.x}`);
  assert.ok(box.min.y > 3.7 && box.max.y < 8.4, `y expansion ${box.min.y}..${box.max.y}`);
  assert.ok(box.min.z > -1.4 && box.max.z < 1.4, `z expansion ${box.min.z}..${box.max.z}`);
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
  assert.ok(box.max.y < 1.0 && box.min.y > 0.2, `local y bounds ${box.min.y}..${box.max.y}`);
  const worldY0 = (box.min.y * 10), worldY1 = (box.max.y * 10);
  assert.ok(worldY0 > 3.7 && worldY1 < 8.4, `world y bounds ${worldY0}..${worldY1}`);
});

test("species tuning is explicit and conservative", () => {
  const oak = canopyResampleOptionsForAsset("tree_oak_a")!;
  const beech = canopyResampleOptionsForAsset("tree_beech_a")!;
  assert.equal(oak.seed, 9101);
  assert.equal(beech.seed, 9201);
  assert.ok((oak.coverage ?? 1) < 1 && (beech.coverage ?? 1) < 1);
  assert.ok((oak.widthRange?.[1] ?? 2) <= 0.82);
  assert.ok((beech.lengthRange?.[1] ?? 2) <= 0.96);
  assert.equal(canopyResampleOptionsForAsset("tree_ancient_a"), null);
  assert.equal(canopyResampleOptionsForAsset("bush_lush_a"), null);
});

test("runtime canopy resampling is opt-in until the atlas duplication is fixed", () => {
  const source = readFileSync(new URL("../src/instance-assets.ts", import.meta.url), "utf8");
  assert.match(source, /canopyresample/);
  assert.match(source, /CANOPY_RESAMPLE_EXPERIMENT && level === ordered\[0\]|CANOPY_RESAMPLE_EXPERIMENT && level === ordered\(0\)|CANOPY_RESAMPLE_EXPERIMENT && level === ordered\[0\]/);
});

test("invalid or undersized draw ranges are ignored safely", () => {
  const source = makeLargeCardGeometry();
  assert.equal(resampleCanopyFoliage(source, 0, 6, new Matrix4(), { seed: 1 }), null);
  const noUv = new BufferGeometry();
  noUv.setAttribute("position", source.attributes.position.clone());
  noUv.setIndex(source.index!.clone());
  assert.equal(resampleCanopyFoliage(noUv, 0, 24, new Matrix4(), { seed: 1 }), null);
});
