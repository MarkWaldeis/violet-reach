import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { bakeWaterContactSegments, bakeWaterContacts, WATER_CONTACT_TEXTURE_RESOLUTION, waterContactTextureFromData } from "../src/water-contacts.ts";

function sample128(map: ReturnType<typeof bakeWaterContacts>, x: number, z: number) {
  const px = Math.min(127, Math.max(0, Math.floor(((x - map.minX) / map.sizeX) * 128)));
  const py = Math.min(127, Math.max(0, Math.floor(((z - map.minZ) / map.sizeZ) * 128)));
  const i = (py * 128 + px) * 4;
  return [...map.texture.image.data.slice(i, i + 4)];
}

test("baked water contact map encodes distance, outward normal and bounded strength", () => {
  const map = bakeWaterContacts([{ asset: "island_shoal_a", x: 680, z: 1561, yaw: 0.79, scale: 3 }], 128);
  const sample = (x: number, z: number) => sample128(map, x, z);

  const centre = sample(680, 1561);
  assert.equal(centre[0], 0, "inside the island footprint starts at the contact distance zero");
  assert.ok(centre[3] > 200, "island contact is strong");

  const far = sample(450, 1425);
  assert.equal(far[0], 255, "far outside the footprint saturates the distance range");
  assert.equal(far[3], 0, "far outside the footprint has no contact strength");

  let strongestNormal: number[] | null = null;
  for (let x = 690; x < 715; x += 1) {
    const v = sample(x, 1561);
    if (v[3] > 0 && v[0] > 0 && v[0] < 255) strongestNormal = v;
  }
  assert.ok(strongestNormal, "east-side water has a sampled contact ring");
  assert.ok(strongestNormal![1] > 128, "east-side outward normal points positive x");
});

test("Trellis hardscape pilots receive exact moderate fallback water contacts", () => {
  for (const [asset, minimum] of [
    ["boulder_chalk_b", 140],
    ["ruin_arch_a", 80],
    ["crystal_giant_a", 130],
  ] as const) {
    const map = bakeWaterContacts([{ asset, x: 680, z: 1561, yaw: 0.2, scale: 1 }], 128);
    const centre = sample128(map, 680, 1561);
    assert.ok(centre[0] < 40, `${asset} centre remains inside or immediately beside its coarse waterline footprint, got red=${centre[0]}`);
    assert.ok(centre[3] >= minimum, `${asset} centre carries contact strength, got ${centre[3]}`);
    assert.equal(sample128(map, 450, 1425)[3], 0, `${asset} stays local`);
  }
});

test("water contact bake ignores vegetation, huge cliffs, airborne assets and unrelated assets", () => {
  const map = bakeWaterContacts([
    { asset: "tree_oak_a", x: 680, z: 1561 },
    { asset: "stump_roots_b", x: 680, z: 1561 },
    { asset: "trunk_broadleaf_a", x: 680, z: 1561 },
    { asset: "cliff_chalk_wall_c", x: 680, z: 1561 },
    { asset: "airship_white_violet_a", x: 680, z: 1561 },
  ], 128);
  assert.equal(map.texture.image.width, 128);
  assert.equal(map.texture.image.height, 128);
  assert.ok(map.texture.image.data.every((v, i) => (i % 4 === 0 ? v === 255 : i % 4 === 3 ? v === 0 : v === 128)));
});

test("LOD2 contour contact bake uses exact segment distance and outward normals", () => {
  // 20 m square around (680,1561), wound so the east edge runs +z and its right normal points +x.
  const x0 = 670, x1 = 690, z0 = 1551, z1 = 1571;
  const pts = [[x0, z0], [x1, z0], [x1, z1], [x0, z1]] as const;
  const segments = pts.map((a, i) => {
    const b = pts[(i + 1) % pts.length];
    const dx = b[0] - a[0], dz = b[1] - a[1], len = Math.hypot(dx, dz);
    return [a[0], a[1], b[0], b[1], dz / len, -dx / len, 0.8] as const;
  });
  const map = bakeWaterContactSegments(segments, 128);
  const sample = (x: number, z: number) => {
    const px = Math.min(127, Math.max(0, Math.floor(((x - map.minX) / map.sizeX) * 128)));
    const py = Math.min(127, Math.max(0, Math.floor(((z - map.minZ) / map.sizeZ) * 128)));
    const i = (py * 128 + px) * 4;
    return [...map.texture.image.data.slice(i, i + 4)];
  };
  const nearEast = sample(692, 1561);
  assert.ok(nearEast[0] > 0 && nearEast[0] < 80, `east water distance should be small, got ${nearEast[0]}`);
  assert.ok(nearEast[1] > 180, `east outward normal should point +x, got ${nearEast[1]}`);
  assert.ok(nearEast[3] > 150, "segment strength is preserved");
  const far = sample(450, 1425);
  assert.equal(far[0], 255);
  assert.equal(far[3], 0);
});

test("LOD2 contour contact bake rejects malformed segments", () => {
  assert.throws(() => bakeWaterContactSegments([[0, 0, 1, Number.NaN, 0, 1, 1]], 16), /Invalid water contact segment/);
});

test("production LOD2 waterline artifact decompresses to exact RGBA texture data", () => {
  const packed = readFileSync(new URL("../public/water/waterline-contacts.rgba.gz", import.meta.url));
  const data = new Uint8Array(gunzipSync(packed));
  assert.equal(data.length, WATER_CONTACT_TEXTURE_RESOLUTION * WATER_CONTACT_TEXTURE_RESOLUTION * 4);
  const map = waterContactTextureFromData(data);
  assert.equal(map.texture.image.width, WATER_CONTACT_TEXTURE_RESOLUTION);
  assert.equal(map.texture.image.height, WATER_CONTACT_TEXTURE_RESOLUTION);
  assert.ok(data.some((_, i) => i % 4 === 3 && data[i] > 0), "baked map contains contact strength");
});
