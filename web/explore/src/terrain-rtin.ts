import { BufferAttribute, BufferGeometry } from "three/webgpu";
import type { HeightTile, TerrainManifest, TileCoords } from "./heightfield.ts";

/** Shared heightfield-edge simplification tolerance; neighbouring tiles derive the same boundary vertices. */
export const TERRAIN_EDGE_TOLERANCE_M = 0.25;

/** RTIN vertical-error tolerances in metres, indexed by render LOD (LOD0 is the regular walking mesh). */
export const TERRAIN_RTIN_TOLERANCE_M = Object.freeze([0, 0.75, 2, 8]);

export interface EdgeVertexMask {
  /** Edge x = 0, indexed by increasing z sample. */
  x0: Uint8Array;
  /** Edge x = n − 1, indexed by increasing z sample. */
  x1: Uint8Array;
  /** Edge z = 0, indexed by increasing x sample. */
  z0: Uint8Array;
  /** Edge z = n − 1, indexed by increasing x sample. */
  z1: Uint8Array;
}

function assertRtinGrid(n: number) {
  if (!Number.isSafeInteger(n) || n < 3 || ((n - 1) & (n - 2)) !== 0) {
    throw new Error(`RTIN erwartet ein 2^k+1-Höhengitter, nicht ${n}.`);
  }
}

function simplifiedLineMask(values: ArrayLike<number>, toleranceM: number): Uint8Array {
  const n = values.length, active = new Uint8Array(n);
  active[0] = active[n - 1] = 1;
  const visit = (lo: number, hi: number) => {
    if (hi - lo < 2) return;
    const a = values[lo], b = values[hi], span = hi - lo;
    let error = 0;
    for (let i = lo + 1; i < hi; i++) {
      const interpolated = a + (b - a) * (i - lo) / span;
      error = Math.max(error, Math.abs(values[i] - interpolated));
    }
    if (error > toleranceM) {
      const mid = (lo + hi) >> 1;
      active[mid] = 1;
      visit(lo, mid);
      visit(mid, hi);
    }
  };
  visit(0, n - 1);
  return active;
}

/**
 * Dyadic simplified vertex sets for the four tile edges. Masks are indexed in canonical world-axis
 * order, so a right edge and its neighbouring left edge use identical sample order and arithmetic.
 */
export function edgeVertexMask(heights: HeightTile, n: number, toleranceM = TERRAIN_EDGE_TOLERANCE_M): EdgeVertexMask {
  assertRtinGrid(n);
  const z0 = new Float32Array(n), z1 = new Float32Array(n), x0 = new Float32Array(n), x1 = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    z0[i] = heights[i];
    z1[i] = heights[(n - 1) * n + i];
    x0[i] = heights[i * n];
    x1[i] = heights[i * n + n - 1];
  }
  return {
    x0: simplifiedLineMask(x0, toleranceM),
    x1: simplifiedLineMask(x1, toleranceM),
    z0: simplifiedLineMask(z0, toleranceM),
    z1: simplifiedLineMask(z1, toleranceM),
  };
}

interface RtinLayout {
  numTriangles: number;
  numParentTriangles: number;
  coords: Uint16Array;
}

const layouts = new Map<number, RtinLayout>();
const exactErrorCaches = new WeakMap<Float32Array, Map<number, number>>();

function rtinLayout(n: number): RtinLayout {
  assertRtinGrid(n);
  const cached = layouts.get(n);
  if (cached) return cached;
  const tileSize = n - 1;
  const numTriangles = tileSize * tileSize * 2 - 2;
  const numParentTriangles = numTriangles - tileSize * tileSize;
  const coords = new Uint16Array(numTriangles * 4);
  for (let i = 0; i < numTriangles; i++) {
    let id = i + 2;
    let ax = 0, ay = 0, bx = 0, by = 0, cx = 0, cy = 0;
    if (id & 1) {
      bx = by = cx = tileSize;
    } else {
      ax = ay = cy = tileSize;
    }
    while ((id >>= 1) > 1) {
      const mx = (ax + bx) >> 1;
      const my = (ay + by) >> 1;
      if (id & 1) {
        bx = ax; by = ay;
        ax = cx; ay = cy;
      } else {
        ax = bx; ay = by;
        bx = cx; by = cy;
      }
      cx = mx; cy = my;
    }
    const k = i * 4;
    coords[k] = ax;
    coords[k + 1] = ay;
    coords[k + 2] = bx;
    coords[k + 3] = by;
  }
  const layout = { numTriangles, numParentTriangles, coords };
  layouts.set(n, layout);
  return layout;
}

function computeRtinErrors(heights: HeightTile, n: number, seed?: Float32Array): Float32Array {
  const { numTriangles, numParentTriangles, coords } = rtinLayout(n);
  const errors = seed ? new Float32Array(seed) : new Float32Array(n * n);
  for (let i = numTriangles - 1; i >= 0; i--) {
    const k = i * 4;
    const ax = coords[k], ay = coords[k + 1], bx = coords[k + 2], by = coords[k + 3];
    const mx = (ax + bx) >> 1, my = (ay + by) >> 1;
    const cx = mx + my - ay, cy = my + ax - mx;
    const middleIndex = my * n + mx;
    const interpolated = (heights[ay * n + ax] + heights[by * n + bx]) / 2;
    errors[middleIndex] = Math.max(errors[middleIndex], Math.abs(interpolated - heights[middleIndex]));
    if (i < numParentTriangles) {
      const leftChildIndex = ((ay + cy) >> 1) * n + ((ax + cx) >> 1);
      const rightChildIndex = ((by + cy) >> 1) * n + ((bx + cx) >> 1);
      errors[middleIndex] = Math.max(errors[middleIndex], errors[leftChildIndex], errors[rightChildIndex]);
    }
  }
  return errors;
}

/** Standard Martini error pyramid: midpoint vertical error with max-error closure from children. */
export function rtinErrors(heights: HeightTile, n: number): Float32Array {
  return computeRtinErrors(heights, n);
}

function propagateRtinErrorClosure(errors: Float32Array, n: number) {
  const { numTriangles, numParentTriangles, coords } = rtinLayout(n);
  for (let i = numTriangles - 1; i >= 0; i--) {
    if (i >= numParentTriangles) continue;
    const k = i * 4;
    const ax = coords[k], ay = coords[k + 1], bx = coords[k + 2], by = coords[k + 3];
    const mx = (ax + bx) >> 1, my = (ay + by) >> 1;
    const cx = mx + my - ay, cy = my + ax - mx;
    const middleIndex = my * n + mx;
    const leftChildIndex = ((ay + cy) >> 1) * n + ((ax + cx) >> 1);
    const rightChildIndex = ((by + cy) >> 1) * n + ((bx + cx) >> 1);
    errors[middleIndex] = Math.max(errors[middleIndex], errors[leftChildIndex], errors[rightChildIndex]);
  }
}

/**
 * Builds an adaptive RTIN mesh. Active shared-edge vertices are forced through the error pyramid.
 */
export function buildRtinTerrainMesh(
  m: TerrainManifest,
  tile: TileCoords,
  heights: HeightTile,
  toleranceM: number,
  errors = rtinErrors(heights, m.samples),
  lod?: number,
) {
  const n = m.samples, max = n - 1;
  if (heights.length !== n * n) throw new Error(`RTIN erwartet ${n * n} Höhenproben.`);
  if (!Number.isFinite(toleranceM) || toleranceM < 0) throw new Error("RTIN-Toleranz muss eine nicht-negative Zahl sein.");
  if (errors.length !== n * n) throw new Error("RTIN-Fehlerpyramide passt nicht zum Höhengitter.");
  rtinLayout(n);
  const edgeMask = edgeVertexMask(heights, n);
  const forcedErrors = new Float32Array(errors);
  const boundaryActive = (x: number, z: number) =>
    z === 0 ? !!edgeMask.z0[x] :
    z === max ? !!edgeMask.z1[x] :
    x === 0 ? !!edgeMask.x0[z] :
    x === max ? !!edgeMask.x1[z] :
    true;
  for (let z = 0; z < n; z++) for (let x = 0; x < n; x++) {
    if ((x === 0 || x === max || z === 0 || z === max) && boundaryActive(x, z)) forcedErrors[z * n + x] = Infinity;
  }
  propagateRtinErrorClosure(forcedErrors, n);

  const snappedBoundaryHeight = (x: number, z: number) => {
    let mask: Uint8Array, coord: number, heightAtCoord: (at: number) => number;
    if (z === 0) {
      mask = edgeMask.z0; coord = x;
      heightAtCoord = (at) => heights[at];
    } else if (z === max) {
      mask = edgeMask.z1; coord = x;
      heightAtCoord = (at) => heights[max * n + at];
    } else if (x === 0) {
      mask = edgeMask.x0; coord = z;
      heightAtCoord = (at) => heights[at * n];
    } else {
      mask = edgeMask.x1; coord = z;
      heightAtCoord = (at) => heights[at * n + max];
    }
    let lo = coord, hi = coord;
    while (!mask[lo]) lo--;
    while (!mask[hi]) hi++;
    const h0 = heightAtCoord(lo);
    if (lo === hi) return h0;
    const h1 = heightAtCoord(hi);
    return h0 + (h1 - h0) * ((coord - lo) / (hi - lo));
  };
  const renderedVertexHeight = (x: number, z: number) =>
    x === 0 || x === max || z === 0 || z === max ? snappedBoundaryHeight(x, z) : heights[z * n + x];

  // The midpoint-only Martini pyramid can miss steep samples inside a triangle. Exact leaf errors
  // therefore feed the shared midpoint pyramid iteratively, preserving RTIN edge conformity.
  let exactCache = exactErrorCaches.get(errors);
  if (!exactCache) {
    exactCache = new Map();
    exactErrorCaches.set(errors, exactCache);
  }
  const exactTriangleError = (ax: number, ay: number, bx: number, by: number, cx: number, cy: number) => {
    const aIndex = ay * n + ax, bIndex = by * n + bx, cIndex = cy * n + cx;
    const cacheKey = aIndex + bIndex * 131072 + cIndex * 17179869184;
    const cached = exactCache.get(cacheKey);
    if (cached !== undefined) return cached;
    const ha = renderedVertexHeight(ax, ay), hb = renderedVertexHeight(bx, by), hc = renderedVertexHeight(cx, cy);
    const denominator = (by - cy) * (ax - cx) + (cx - bx) * (ay - cy);
    let error = 0;
    for (let z = Math.min(ay, by, cy); z <= Math.max(ay, by, cy); z++) {
      for (let x = Math.min(ax, bx, cx); x <= Math.max(ax, bx, cx); x++) {
        const u = ((by - cy) * (x - cx) + (cx - bx) * (z - cy)) / denominator;
        const v = ((cy - ay) * (x - cx) + (ax - cx) * (z - cy)) / denominator;
        if (u < -1e-9 || v < -1e-9 || u + v > 1 + 1e-9) continue;
        const interpolated = u * ha + v * hb + (1 - u - v) * hc;
        error = Math.max(error, Math.abs(interpolated - heights[z * n + x]));
      }
    }
    exactCache.set(cacheKey, error);
    return error;
  };
  const canSplit = (ax: number, ay: number, cx: number, cy: number) =>
    Math.abs(ax - cx) + Math.abs(ay - cy) > 1;
  const collectTriangles = () => {
    const result: number[] = [];
    const collectTriangle = (ax: number, ay: number, bx: number, by: number, cx: number, cy: number) => {
      const mx = (ax + bx) >> 1, my = (ay + by) >> 1;
      if (canSplit(ax, ay, cx, cy) && forcedErrors[my * n + mx] > toleranceM) {
        collectTriangle(cx, cy, ax, ay, mx, my);
        collectTriangle(bx, by, cx, cy, mx, my);
      } else result.push(ax, ay, bx, by, cx, cy);
    };
    collectTriangle(0, 0, max, max, max, 0);
    collectTriangle(max, max, 0, 0, 0, max);
    return result;
  };

  const maxExactIterations = 32;
  let exactIterations = 0;
  let leaves = collectTriangles();
  for (;;) {
    let raised = false;
    for (let i = 0; i < leaves.length; i += 6) {
      const ax = leaves[i], ay = leaves[i + 1], bx = leaves[i + 2], by = leaves[i + 3], cx = leaves[i + 4], cy = leaves[i + 5];
      const exactError = exactTriangleError(ax, ay, bx, by, cx, cy);
      if (exactError > toleranceM && canSplit(ax, ay, cx, cy)) {
        const mid = ((ay + by) >> 1) * n + ((ax + bx) >> 1);
        if (exactError > forcedErrors[mid]) {
          forcedErrors[mid] = exactError;
          raised = true;
        }
      }
    }
    if (!raised) break;
    exactIterations++;
    if (exactIterations >= maxExactIterations) {
      const message = `RTIN exact-error refinement did not converge after ${maxExactIterations} iterations.`;
      if (typeof window === "undefined") throw new Error(message);
      console.warn(message);
      break;
    }
    propagateRtinErrorClosure(forcedErrors, n);
    leaves = collectTriangles();
  }

  const vertexAt = new Uint32Array(n * n);
  const WRITE_PENDING = 0x80000000;
  const VERTEX_NUMBER = 0x7fffffff;
  let numVertices = 0;
  for (let i = 0; i < leaves.length; i += 6) {
    for (let v = 0; v < 6; v += 2) {
      const at = leaves[i + v + 1] * n + leaves[i + v];
      if (!vertexAt[at]) vertexAt[at] = (++numVertices) | WRITE_PENDING;
    }
  }
  const positions = new Float32Array(numVertices * 3);
  const normals = new Float32Array(numVertices * 3);
  const triangles = new Uint32Array(leaves.length / 2);
  const step = m.tileSize / max;
  let triangleIndex = 0;
  const writeVertex = (index: number, sx: number, sz: number) => {
    const p = index * 3;
    positions[p] = sx * step;
    positions[p + 1] = heights[sz * n + sx];
    positions[p + 2] = sz * step;
    const lx = Math.max(0, sx - 1), hx = Math.min(n - 1, sx + 1);
    const lz = Math.max(0, sz - 1), hz = Math.min(n - 1, sz + 1);
    const dx = (heights[sz * n + hx] - heights[sz * n + lx]) / ((hx - lx) * step);
    const dz = (heights[hz * n + sx] - heights[lz * n + sx]) / ((hz - lz) * step);
    const length = Math.hypot(dx, 1, dz);
    normals[p] = -dx / length;
    normals[p + 1] = 1 / length;
    normals[p + 2] = -dz / length;
  };
  // Shared vertices are referenced by many triangle corners. The high bit marks a numbered vertex
  // whose attributes have not been written yet; the first corner writes and clears it, later corners
  // reuse the same index without rewriting identical positions/normals.
  const vertexIndexAndWrite = (sx: number, sz: number) => {
    const at = sz * n + sx;
    const encoded = vertexAt[at];
    const index = (encoded & VERTEX_NUMBER) - 1;
    if (encoded & WRITE_PENDING) {
      writeVertex(index, sx, sz);
      vertexAt[at] = encoded & VERTEX_NUMBER;
    }
    return index;
  };
  for (let i = 0; i < leaves.length; i += 6) {
    const ax = leaves[i], ay = leaves[i + 1], bx = leaves[i + 2], by = leaves[i + 3], cx = leaves[i + 4], cy = leaves[i + 5];
    const a = vertexIndexAndWrite(ax, ay);
    const b = vertexIndexAndWrite(bx, by);
    const c = vertexIndexAndWrite(cx, cy);
    triangles[triangleIndex++] = a;
    triangles[triangleIndex++] = b;
    triangles[triangleIndex++] = c;
  }

  for (let i = 0; i < numVertices; i++) {
    const p = i * 3;
    const sx = Math.round(positions[p] / step), sz = Math.round(positions[p + 2] / step);
    if ((sx === 0 || sx === max || sz === 0 || sz === max) && !boundaryActive(sx, sz)) {
      positions[p + 1] = snappedBoundaryHeight(sx, sz);
    }
  }

  const geometry = new BufferGeometry();
  geometry.setAttribute("position", new BufferAttribute(positions, 3));
  geometry.setAttribute("normal", new BufferAttribute(normals, 3));
  geometry.setIndex(new BufferAttribute(triangles, 1));
  geometry.userData.tileSize = m.tileSize;
  geometry.userData.rtin = true;
  geometry.userData.toleranceM = toleranceM;
  geometry.userData.rtinIterations = exactIterations;
  geometry.computeBoundingSphere();
  const resolvedLod = lod ?? TERRAIN_RTIN_TOLERANCE_M.indexOf(toleranceM);
  geometry.name = `terrain_${tile.x}_${tile.z}_LOD${resolvedLod > 0 ? resolvedLod : 1}`;
  return geometry;
}
