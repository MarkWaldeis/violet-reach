import assert from "node:assert/strict";
import { test } from "node:test";
import { bakeTerrainContacts } from "../src/terrain-contacts.ts";

const bounds = { minX: -100, minZ: 1100, maxX: 900, maxZ: 2100 };

function sample(map: ReturnType<typeof bakeTerrainContacts>, x: number, z: number, resolution: number) {
  const px = Math.min(resolution - 1, Math.max(0, Math.floor(((x - map.minX) / map.sizeX) * resolution)));
  const py = Math.min(resolution - 1, Math.max(0, Math.floor(((z - map.minZ) / map.sizeZ) * resolution)));
  const i = (py * resolution + px) * 4;
  return [...map.texture.image.data.slice(i, i + 4)];
}

test("terrain contact bake creates bounded local occlusion around hard objects", () => {
  const map = bakeTerrainContacts([{ asset: "gate_white_a", x: 522, z: 1510, yaw: -2.356, scale: 1 }], bounds, 128);
  const centre = sample(map, 522, 1510, 128);
  assert.ok(centre[0] > 90, "gate footprint carries visible contact occlusion");
  assert.equal(centre[3], centre[0], "alpha mirrors occlusion for later shader use");

  const far = sample(map, 120, 1150, 128);
  assert.equal(far[0], 0, "far terrain remains untouched");
});

test("terrain contact bake ignores vegetation and unknown assets", () => {
  const map = bakeTerrainContacts([{ asset: "tree_oak_a", x: 522, z: 1510 }, { asset: "trunk_acacia_a", x: 522, z: 1510 }], bounds, 128);
  assert.equal(map.texture.image.width, 128);
  assert.ok(map.texture.image.data.every((v) => v === 0));
});
