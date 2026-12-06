import type { BufferGeometry } from "three/webgpu";
import { geometryFromTerrainArrays } from "./terrain-geometry.ts";
import { buildTerrainArrays } from "./terrain-mesh-core.ts";
import { sampleTile, type HeightTile, type TerrainManifest, type TileCoords } from "./heightfield.ts";

/** Planar-mirror LOD: angular error budget (rad) seen for a shore viewer `view` m from the lake centre. */
export const REFLECTION_LOD = { x: 900, z: 1900, waterY: 178, tolerance: 0.0045, view: 600, lod1Radius: 1200 };

/**
 * Bounded direct-view relief refinement. The 8 km backdrop is deliberately LOD3, but a 32 m grid
 * aliases the authored 30-80 m escarpment transitions into single vertical curtain planes. Tiles
 * whose full-res height field cannot be represented by LOD3 within `minErrorM` are refined one step
 * to a 16 m grid inside `maxDistanceM`. Where even that residual error is extreme, a second bounded
 * step to an 8 m grid is allowed inside the smaller `extremeMaxDistanceM` radius.
 *
 * Runtime terrain scan at the F4 bookmark (16 m/8 m grid triangle deltas are exact: +1472 for
 * LOD3→2, +7488 for LOD3→1): this tuning refines seven LOD3 tiles in total, five of them only to
 * LOD2 and two extreme tiles (4_10/4_11, residual LOD2 error 116/115 m) to LOD1. Worst-case added
 * direct-view terrain is therefore 5×1472 + 2×7488 = 22,336 triangles before frustum/shadowing,
 * versus 8,832 with the r5 one-step tuning (+13,504). Ordinary rough hills remain coarse.
 * `?reliefrefine=0` is the clean A/B switch.
 */
export const TERRAIN_RELIEF_REFINE = Object.freeze({
  errorLOD: 3,
  minErrorM: 60,
  maxDistanceM: 3200,
  hysteresisM: 160,
  targetLOD: 2,
  extremeErrorM: 100,
  extremeMaxDistanceM: 2800,
  extremeHysteresisM: 120,
  extremeTargetLOD: 1,
});

export function lodStride(m: TerrainManifest, lod: number) {
  return Math.max(1, (m.samples - 1) / 128) * 2 ** lod;
}

/** Slice tiles near the lake that rise above the water line enter the planar-mirror pass. */
export function reflectsTile(m: TerrainManifest, tile: TileCoords, heights: HeightTile) {
  const cx = m.originX + (tile.x + 0.5) * m.tileSize, cz = m.originZ + (tile.z + 0.5) * m.tileSize;
  return Math.hypot(cx - 812, cz - 2025) <= 2800 && heights.some((h) => h > REFLECTION_LOD.waterY);
}

/** Max vertical error (m) of LOD 1..3 against full-res samples above the water line; index = LOD. */
export function reflectionErrors(m: TerrainManifest, heights: HeightTile, waterY: number) {
  const n = m.samples, step = Math.max(1, (n - 1) / 128), errors = [0, 0, 0, 0];
  for (let lod = 1; lod <= 3; lod++) {
    const stride = lodStride(m, lod);
    for (let z = 0; z < n; z += step) for (let x = 0; x < n; x += step) {
      const h = heights[z * n + x];
      if (h > waterY) errors[lod] = Math.max(errors[lod], Math.abs(h - sampleTile(heights, n, stride, x / (n - 1), z / (n - 1))));
    }
  }
  return errors;
}

/** Max vertical error (m) of one render LOD against full-res samples, regardless of water height. */
export function heightLODError(m: TerrainManifest, heights: HeightTile, lod: number) {
  const n = m.samples, step = Math.max(1, (n - 1) / 128), stride = lodStride(m, lod);
  let error = 0;
  for (let z = 0; z < n; z += step) for (let x = 0; x < n; x += step) {
    const h = heights[z * n + x];
    error = Math.max(error, Math.abs(h - sampleTile(heights, n, stride, x / (n - 1), z / (n - 1))));
  }
  return error;
}

/**
 * Data-dependent direct-view refinement for coarse tiles with unrepresentable high relief.
 * `targetErrorM` is the residual full-res error at `targetLOD`; only when that remains extreme is
 * the bounded second step to `extremeTargetLOD` taken. Hysteresis applies only while a tile is
 * already refined, so the boundary cannot oscillate every streaming tick.
 */
export function reliefRefinedLOD(
  baseLOD: number,
  errorM: number,
  distanceM: number,
  currentLOD?: number,
  tuning = TERRAIN_RELIEF_REFINE,
  targetErrorM = 0,
) {
  if (baseLOD !== tuning.errorLOD) return baseLOD;
  const refinedAlready = currentLOD !== undefined && currentLOD <= tuning.targetLOD;
  const distanceHysteresis = refinedAlready ? tuning.hysteresisM : 0;
  const refine = errorM >= tuning.minErrorM && distanceM <= tuning.maxDistanceM + distanceHysteresis;
  if (!refine) return baseLOD;
  const extremeHysteresis = currentLOD === tuning.extremeTargetLOD ? tuning.extremeHysteresisM : 0;
  return targetErrorM >= tuning.extremeErrorM && distanceM <= tuning.extremeMaxDistanceM + extremeHysteresis
    ? tuning.extremeTargetLOD
    : tuning.targetLOD;
}

/** Coarsest reflection LOD whose error stays within the angular budget; cliffs no LOD can fix stay LOD3. */
export function reflectionLOD(errors: readonly number[], lakeDistance: number, p = REFLECTION_LOD) {
  const limit = p.tolerance * (lakeDistance + p.view), floor = lakeDistance <= p.lod1Radius ? 1 : 2;
  let lod = 3;
  if (errors[1] <= limit) while (lod > floor && errors[lod] > limit) lod--;
  return lod;
}

export function reflectionTileLOD(m: TerrainManifest, tile: TileCoords, heights: HeightTile, p = REFLECTION_LOD) {
  const x0 = m.originX + tile.x * m.tileSize, z0 = m.originZ + tile.z * m.tileSize;
  const dx = Math.max(x0 - p.x, 0, p.x - x0 - m.tileSize), dz = Math.max(z0 - p.z, 0, p.z - z0 - m.tileSize);
  return reflectionLOD(reflectionErrors(m, heights, p.waterY), Math.hypot(dx, dz), p);
}

export function buildTerrainMesh(m: TerrainManifest, tile: TileCoords, heights: HeightTile, lod: number) {
  return geometryFromTerrainArrays(buildTerrainArrays(m, tile, heights, lod));
}

export function stitchedHeight(geometry: BufferGeometry, x: number, z: number): number | undefined {
  const { tileSize, strideMetres, coreIndices, rtin } = geometry.userData;
  if (rtin) return undefined;
  if (x >= strideMetres && z >= strideMetres && x <= tileSize - strideMetres && z <= tileSize - strideMetres) return undefined;
  const index = geometry.index!, p = geometry.attributes.position;
  for (let i = coreIndices; i < index.count; i += 3) {
    const a = index.getX(i), b = index.getX(i + 1), c = index.getX(i + 2);
    const ax = p.getX(a), az = p.getZ(a), bx = p.getX(b), bz = p.getZ(b), cx = p.getX(c), cz = p.getZ(c);
    const d = (bz - cz) * (ax - cx) + (cx - bx) * (az - cz);
    if (Math.abs(d) < 1e-8) continue;
    const u = ((bz - cz) * (x - cx) + (cx - bx) * (z - cz)) / d;
    const v = ((cz - az) * (x - cx) + (ax - cx) * (z - cz)) / d;
    if (u >= -1e-6 && v >= -1e-6 && u + v <= 1 + 1e-6) return u * p.getY(a) + v * p.getY(b) + (1 - u - v) * p.getY(c);
  }
  return undefined;
}
