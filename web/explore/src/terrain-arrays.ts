import type { HeightTile, TerrainManifest, TileCoords } from "./heightfield.ts";

/** Transferable output of the pure terrain mesh builders. */
export interface TerrainArrays {
  positions: Float32Array;
  normals: Float32Array;
  index: Uint16Array | Uint32Array;
  userData: {
    tileSize: number;
    coreIndices?: number;
    strideMetres?: number;
    rtin?: boolean;
    toleranceM?: number;
    rtinIterations?: number;
  };
  name: string;
}

export interface TerrainBuildRequest {
  id: number;
  kind: "grid" | "rtin";
  manifest: TerrainManifest;
  coords: TileCoords;
  heights: HeightTile;
  lod: number;
  tolerance?: number;
  /** Larger values are dispatched first by the main-thread worker proxy. */
  priority?: number;
}

export interface TerrainMeshBuilder {
  build(request: TerrainBuildRequest): Promise<TerrainArrays>;
  forget(tileKey: string): void;
  /** Raise the priority of a still-queued request; running requests cannot be reprioritised. */
  prioritize?(id: number, priority: number): void;
}
