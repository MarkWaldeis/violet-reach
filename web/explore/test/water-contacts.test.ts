import assert from "node:assert/strict";
import { test } from "node:test";
import { bakeWaterContacts } from "../src/water-contacts.ts";

test("baked water contact map encodes distance, outward normal and bounded strength", () => {
  const map = bakeWaterContacts([{ asset: "island_shoal_a", x: 680, z: 1561, yaw: 0.79, scale: 3 }], 128);
  const sample = (x: number, z: number) => {
    const px = Math.min(127, Math.max(0, Math.floor(((x - map.minX) / map.sizeX) * 128)));
    const py = Math.min(127, Math.max(0, Math.floor(((z - map.minZ) / map.sizeZ) * 128)));
    const i = (py * 128 + px) * 4;
    return [...map.texture.image.data.slice(i, i + 4)];
  };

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

test("water contact bake ignores unrelated assets and stays compact", () => {
  const map = bakeWaterContacts([{ asset: "tree_oak_a", x: 680, z: 1561 }], 128);
  assert.equal(map.texture.image.width, 128);
  assert.equal(map.texture.image.height, 128);
  assert.ok(map.texture.image.data.every((v, i) => (i % 4 === 0 ? v === 255 : i % 4 === 3 ? v === 0 : v === 128)));
});
