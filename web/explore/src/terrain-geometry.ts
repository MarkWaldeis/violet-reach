import { BufferAttribute, BufferGeometry } from "three/webgpu";
import type { TerrainArrays } from "./terrain-arrays.ts";

/** Rehydrate worker-transferable mesh arrays into renderable geometry. */
export function geometryFromTerrainArrays(arrays: TerrainArrays): BufferGeometry {
  const geometry = new BufferGeometry();
  geometry.setAttribute("position", new BufferAttribute(arrays.positions, 3));
  geometry.setAttribute("normal", new BufferAttribute(arrays.normals, 3));
  geometry.setIndex(new BufferAttribute(arrays.index, 1));
  Object.assign(geometry.userData, arrays.userData);
  geometry.computeBoundingSphere();
  geometry.name = arrays.name;
  return geometry;
}
