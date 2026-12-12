import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { segmentSample } from "../src/hydrology.ts";
import { bakePathDistances, PATH_INFLUENCE_M, PATH_MIN_M } from "../src/path-distance.ts";
import type { Slice } from "../src/slice.ts";

test("packed trail distances preserve the junctions, shoulders and remote trail without spanning the whole map", () => {
  const { paths } = JSON.parse(readFileSync(new URL("../../../world/slice.json", import.meta.url), "utf8")) as Slice;
  const atlas = bakePathDistances(paths!);
  assert.ok(atlas);
  const { map, regions, metres, width, height } = atlas;
  assert.ok(width * height <= 4 * 1024 ** 2);
  assert.equal(map.image.data[0], 255);
  for (const { polyline } of paths!) {
    for (const [x, z] of polyline) {
      const region = regions.find(r => x >= r.minX && x <= r.maxX && z >= r.minZ && z <= r.maxZ);
      assert.ok(region);
      for (const dz of [-4, -1, 0, 2, 5]) {
        const col = Math.floor((x - region.minX) / metres);
        const row = Math.floor((z + dz - region.minZ) / metres);
        const sampleX = region.minX + (col + 0.5) * metres;
        const sampleZ = region.minZ + (row + 0.5) * metres;
        let exact = PATH_INFLUENCE_M;
        for (const path of paths!) for (let j = 1; j < path.polyline.length; j++) {
          const distance = segmentSample(sampleX, sampleZ, path.polyline[j - 1], path.polyline[j]).distance;
          exact = Math.min(exact, distance - path.width / 2);
        }
        const value = map.image.data[row * width + region.start + col];
        const decoded = PATH_MIN_M + value * (PATH_INFLUENCE_M - PATH_MIN_M) / 255;
        assert.ok(Math.abs(decoded - exact) < 0.012, `trail at ${x},${z + dz}: ${decoded} vs ${exact}`);
      }
    }
  }
  map.dispose();
});
