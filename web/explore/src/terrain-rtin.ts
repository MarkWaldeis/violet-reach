import type { BufferGeometry } from "three/webgpu";
import type { HeightTile, TerrainManifest, TileCoords } from "./heightfield.ts";
import { geometryFromTerrainArrays } from "./terrain-geometry.ts";
import { buildRtinTerrainArrays, rtinErrors } from "./terrain-rtin-core.ts";

export {
  edgeVertexMask,
  rtinErrors,
  TERRAIN_EDGE_TOLERANCE_M,
  TERRAIN_RTIN_TOLERANCE_M,
  type EdgeVertexMask,
} from "./terrain-rtin-core.ts";

/** Builds an adaptive RTIN mesh. Active shared-edge vertices are forced through the error pyramid. */
export function buildRtinTerrainMesh(
  m: TerrainManifest,
  tile: TileCoords,
  heights: HeightTile,
  toleranceM: number,
  errors = rtinErrors(heights, m.samples),
  lod?: number,
): BufferGeometry {
  return geometryFromTerrainArrays(buildRtinTerrainArrays(m, tile, heights, toleranceM, errors, lod));
}
