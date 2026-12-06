import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { decodeTile, parseManifest } from "../src/heightfield.ts";
import { geometryFromTerrainArrays } from "../src/terrain-geometry.ts";
import { buildTerrainArrays } from "../src/terrain-mesh-core.ts";
import { buildTerrainMesh } from "../src/terrain-mesh.ts";
import { buildRtinTerrainArrays, rtinErrors, TERRAIN_RTIN_TOLERANCE_M } from "../src/terrain-rtin-core.ts";
import { buildRtinTerrainMesh } from "../src/terrain-rtin.ts";

function typedBytes(array: ArrayLike<number>) {
  const typed = array as Float32Array | Uint16Array | Uint32Array;
  return Buffer.from(typed.buffer, typed.byteOffset, typed.byteLength);
}

function assertSameGeometry(arraysGeometry: ReturnType<typeof geometryFromTerrainArrays>, reference: ReturnType<typeof buildTerrainMesh>) {
  for (const name of ["position", "normal"] as const) {
    const actual = arraysGeometry.getAttribute(name).array as Float32Array;
    const expected = reference.getAttribute(name).array as Float32Array;
    assert.equal(actual.length, expected.length, `${name} length`);
    assert.ok(typedBytes(actual).equals(typedBytes(expected)), `${name} bytes`);
  }
  const actualIndex = arraysGeometry.getIndex()!.array as Uint16Array | Uint32Array;
  const expectedIndex = reference.getIndex()!.array as Uint16Array | Uint32Array;
  assert.equal(actualIndex.constructor, expectedIndex.constructor, "index typed-array class");
  assert.equal(actualIndex.length, expectedIndex.length, "index length");
  assert.deepEqual([...actualIndex], [...expectedIndex], "index values");
  assert.deepEqual(arraysGeometry.userData, reference.userData);
  assert.equal(arraysGeometry.name, reference.name);
  assert.ok(arraysGeometry.boundingSphere);
}

test("pure grid and RTIN array builders rehydrate byte-identical geometry for real tiles and all LODs", () => {
  const root = new URL("../../../", import.meta.url);
  const manifest = parseManifest(JSON.parse(readFileSync(new URL("world/terrain/runtime/manifest.json", root), "utf8")));
  for (const key of ["4_10", "7_7"]) {
    const bytes = readFileSync(new URL(`world/terrain/runtime/${key}.r16`, root));
    const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    const heights = decodeTile(buffer, manifest);
    const [x, z] = key.split("_").map(Number);
    const coords = { x, z };
    for (let lod = 0; lod <= 3; lod++) {
      const arrays = buildTerrainArrays(manifest, coords, heights, lod);
      const rehydrated = geometryFromTerrainArrays(arrays);
      const reference = buildTerrainMesh(manifest, coords, heights, lod);
      assertSameGeometry(rehydrated, reference);
      assert.equal(arrays.userData.rtin, undefined);
      rehydrated.dispose();
      reference.dispose();
    }
    const errors = rtinErrors(heights, manifest.samples);
    for (let lod = 1; lod <= 3; lod++) {
      const arrays = buildRtinTerrainArrays(manifest, coords, heights, TERRAIN_RTIN_TOLERANCE_M[lod], errors, lod);
      const rehydrated = geometryFromTerrainArrays(arrays);
      const reference = buildRtinTerrainMesh(manifest, coords, heights, TERRAIN_RTIN_TOLERANCE_M[lod], errors, lod);
      assertSameGeometry(rehydrated, reference);
      assert.equal(arrays.userData.rtin, true);
      assert.equal(arrays.userData.toleranceM, TERRAIN_RTIN_TOLERANCE_M[lod]);
      rehydrated.dispose();
      reference.dispose();
    }
  }
});

test("pure mesh builder modules do not import three", () => {
  for (const file of ["terrain-mesh-core.ts", "terrain-rtin-core.ts", "terrain-worker.ts"]) {
    const source = readFileSync(new URL(`../src/${file}`, import.meta.url), "utf8");
    assert.ok(!source.includes('from "three'), `${file} must stay worker-safe`);
  }
});
