import type { Bounds, Slice } from "./slice.ts";

export interface Lake { name: string; water_y: number; outline: [number, number][] }
export interface River { name: string; polyline: [number, number, number, number][] }
export interface Hydrology { lakes: Lake[]; rivers: River[] }
export interface WaterSegment { a: number[]; b: number[] }
export interface WaterRegion { lakes: Lake[]; segments: WaterSegment[]; bounds: Bounds }

export function segmentSample(x: number, z: number, a: number[], b: number[], out = { distance: 0, t: 0 }) {
  const dx = b[0] - a[0], dz = b[1] - a[1];
  const t = Math.max(0, Math.min(1, ((x - a[0]) * dx + (z - a[1]) * dz) / (dx * dx + dz * dz || 1)));
  out.distance = Math.hypot(x - a[0] - t * dx, z - a[1] - t * dz);
  out.t = t;
  return out;
}

export function polygonDistance(x: number, z: number, polygon: number[][]) {
  let inside = false, distance = Infinity;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const a = polygon[i], b = polygon[j];
    if ((a[1] > z) !== (b[1] > z) && x < (b[0] - a[0]) * (z - a[1]) / (b[1] - a[1]) + a[0]) inside = !inside;
    const dx = b[0] - a[0], dz = b[1] - a[1];
    const t = Math.max(0, Math.min(1, ((x - a[0]) * dx + (z - a[1]) * dz) / (dx * dx + dz * dz || 1)));
    distance = Math.min(distance, Math.hypot(x - a[0] - t * dx, z - a[1] - t * dz));
  }
  return inside ? -distance : distance;
}

export function boundsOf(points: number[][]): Bounds {
  return { minX: Math.min(...points.map((p) => p[0])), minZ: Math.min(...points.map((p) => p[1])), maxX: Math.max(...points.map((p) => p[0])), maxZ: Math.max(...points.map((p) => p[1])) };
}
const intersects = (a: Bounds, b: Bounds) => a.minX <= b.maxX && a.maxX >= b.minX && a.minZ <= b.maxZ && a.maxZ >= b.minZ;

export function selectWater(hydrology: Hydrology, slice: Bounds): WaterRegion {
  const lakes = hydrology.lakes.filter((lake) => lake.name === "Spiegelsee" || intersects(boundsOf(lake.outline), slice));
  const b = boundsOf([[slice.minX, slice.minZ], [slice.maxX, slice.maxZ], ...lakes.flatMap((lake) => lake.outline)]);
  const bounds = { minX: b.minX - 100, minZ: b.minZ - 100, maxX: b.maxX + 100, maxZ: b.maxZ + 100 };
  const segments: WaterSegment[] = [];
  for (const river of hydrology.rivers) for (let i = 1; i < river.polyline.length; i++) {
    const a = river.polyline[i - 1], b = river.polyline[i];
    if (intersects(boundsOf([a, b]), bounds)) segments.push({ a, b });
  }
  const full = boundsOf([[bounds.minX, bounds.minZ], [bounds.maxX, bounds.maxZ], ...segments.flatMap(({ a, b }) => [
    [a[0] - a[3] / 2, a[1] - a[3] / 2], [a[0] + a[3] / 2, a[1] + a[3] / 2],
    [b[0] - b[3] / 2, b[1] - b[3] / 2], [b[0] + b[3] / 2, b[1] + b[3] / 2],
  ])]);
  return { lakes, segments, bounds: full };
}

export function waterSample(region: Pick<WaterRegion, "lakes" | "segments">, x: number, z: number) {
  let distance = Infinity, height = 0, lakeDistance = Infinity;
  for (const lake of region.lakes) {
    const shore = polygonDistance(x, z, lake.outline);
    lakeDistance = Math.min(lakeDistance, shore);
    const d = shore + 3;
    if (d < distance) { distance = d; height = lake.water_y; }
  }
  for (const { a, b } of region.segments) {
    const sample = segmentSample(x, z, a, b);
    const d = sample.distance - (a[3] + sample.t * (b[3] - a[3])) / 2;
    if (d < distance) { distance = d; height = a[2] + sample.t * (b[2] - a[2]); }
  }
  return { distance, height, lakeDistance };
}

/** Exact waterSample with bounding-box pruning; lower bounds only skip entries that cannot change the result. */
export function waterSampler(region: Pick<WaterRegion, "lakes" | "segments">) {
  const lakeCount = region.lakes.length;
  const lakeBounds = new Float64Array(lakeCount * 4);
  const lakeHeights = new Float64Array(lakeCount);
  const lakeOutlines: Float64Array[] = [];
  for (let i = 0; i < lakeCount; i++) {
    const lake = region.lakes[i], bounds = boundsOf(lake.outline);
    lakeBounds[i * 4] = bounds.minX;
    lakeBounds[i * 4 + 1] = bounds.maxX;
    lakeBounds[i * 4 + 2] = bounds.minZ;
    lakeBounds[i * 4 + 3] = bounds.maxZ;
    lakeHeights[i] = lake.water_y;
    const outline = new Float64Array(lake.outline.length * 2);
    for (let j = 0; j < lake.outline.length; j++) {
      outline[j * 2] = lake.outline[j][0];
      outline[j * 2 + 1] = lake.outline[j][1];
    }
    lakeOutlines.push(outline);
  }

  const segmentCount = region.segments.length;
  const segmentValues = new Float64Array(segmentCount * 8);
  const segmentBounds = new Float64Array(segmentCount * 4);
  const segmentRadii = new Float64Array(segmentCount);
  for (let i = 0; i < segmentCount; i++) {
    const { a, b } = region.segments[i], bounds = boundsOf([a, b]);
    for (let j = 0; j < 4; j++) {
      segmentValues[i * 8 + j] = a[j];
      segmentValues[i * 8 + 4 + j] = b[j];
    }
    segmentBounds[i * 4] = bounds.minX;
    segmentBounds[i * 4 + 1] = bounds.maxX;
    segmentBounds[i * 4 + 2] = bounds.minZ;
    segmentBounds[i * 4 + 3] = bounds.maxZ;
    segmentRadii[i] = Math.max(a[3], b[3]) / 2;
  }

  return (x: number, z: number, out?: { distance: number; height: number; lakeDistance: number }): { distance: number; height: number; lakeDistance: number } => {
    let distance = Infinity, height = 0, lakeDistance = Infinity;
    for (let i = 0; i < lakeCount; i++) {
      const bi = i * 4;
      const lower = Math.max(lakeBounds[bi] - x, x - lakeBounds[bi + 1], lakeBounds[bi + 2] - z, z - lakeBounds[bi + 3]);
      if (lower + 3 >= distance && lower >= lakeDistance) continue;
      const outline = lakeOutlines[i], points = outline.length / 2;
      let inside = false, shoreDistance = Infinity;
      for (let point = 0, previous = points - 1; point < points; previous = point++) {
        const ai = point * 2, bi2 = previous * 2;
        const ax = outline[ai], az = outline[ai + 1], bx = outline[bi2], bz = outline[bi2 + 1];
        if ((az > z) !== (bz > z) && x < (bx - ax) * (z - az) / (bz - az) + ax) inside = !inside;
        const dx = bx - ax, dz = bz - az;
        const t = Math.max(0, Math.min(1, ((x - ax) * dx + (z - az) * dz) / (dx * dx + dz * dz || 1)));
        shoreDistance = Math.min(shoreDistance, Math.hypot(x - ax - t * dx, z - az - t * dz));
      }
      const shore = inside ? -shoreDistance : shoreDistance;
      lakeDistance = Math.min(lakeDistance, shore);
      const d = shore + 3;
      if (d < distance) { distance = d; height = lakeHeights[i]; }
    }
    for (let i = 0; i < segmentCount; i++) {
      const bi = i * 4;
      const lower = Math.max(segmentBounds[bi] - x, x - segmentBounds[bi + 1], segmentBounds[bi + 2] - z, z - segmentBounds[bi + 3]);
      if (lower - segmentRadii[i] >= distance) continue;
      const vi = i * 8;
      const ax = segmentValues[vi], az = segmentValues[vi + 1], ay = segmentValues[vi + 2], aw = segmentValues[vi + 3];
      const bx = segmentValues[vi + 4], bz = segmentValues[vi + 5], by = segmentValues[vi + 6], bw = segmentValues[vi + 7];
      const dx = bx - ax, dz = bz - az;
      const t = Math.max(0, Math.min(1, ((x - ax) * dx + (z - az) * dz) / (dx * dx + dz * dz || 1)));
      const sampleDistance = Math.hypot(x - ax - t * dx, z - az - t * dz);
      const d = sampleDistance - (aw + t * (bw - aw)) / 2;
      if (d < distance) { distance = d; height = ay + t * (by - ay); }
    }
    const result = out ?? { distance: 0, height: 0, lakeDistance: 0 };
    result.distance = distance;
    result.height = height;
    result.lakeDistance = lakeDistance;
    return result;
  };
}

interface PreparedLakeEdge { a: number[]; b: number[]; minX: number; maxX: number; minZ: number; maxZ: number }
interface PreparedLakeNode {
  minX: number; maxX: number; minZ: number; maxZ: number;
  left?: PreparedLakeNode; right?: PreparedLakeNode; indices?: number[];
}

const WATER_PRUNE_EPSILON = 1e-6;

function preparedLakeEdges(outline: number[][]): PreparedLakeEdge[] {
  const edges: PreparedLakeEdge[] = [];
  for (let i = 0, j = outline.length - 1; i < outline.length; j = i++) {
    const a = outline[i], b = outline[j];
    edges.push({ a, b, minX: Math.min(a[0], b[0]), maxX: Math.max(a[0], b[0]), minZ: Math.min(a[1], b[1]), maxZ: Math.max(a[1], b[1]) });
  }
  return edges;
}

function buildLakeEdgeTree(edges: PreparedLakeEdge[]): PreparedLakeNode {
  const build = (indices: number[]): PreparedLakeNode => {
    const node: PreparedLakeNode = { minX: Infinity, maxX: -Infinity, minZ: Infinity, maxZ: -Infinity };
    for (const index of indices) {
      const edge = edges[index];
      node.minX = Math.min(node.minX, edge.minX);
      node.maxX = Math.max(node.maxX, edge.maxX);
      node.minZ = Math.min(node.minZ, edge.minZ);
      node.maxZ = Math.max(node.maxZ, edge.maxZ);
    }
    if (indices.length <= 8) {
      node.indices = indices;
      return node;
    }
    const splitX = node.maxX - node.minX >= node.maxZ - node.minZ;
    indices.sort((p, q) => splitX
      ? (edges[p].minX + edges[p].maxX) - (edges[q].minX + edges[q].maxX)
      : (edges[p].minZ + edges[p].maxZ) - (edges[q].minZ + edges[q].maxZ));
    const middle = indices.length >> 1;
    node.left = build(indices.slice(0, middle));
    node.right = build(indices.slice(middle));
    return node;
  };
  return build(edges.map((_, index) => index));
}

function boxLowerSq(box: Pick<PreparedLakeNode, "minX" | "maxX" | "minZ" | "maxZ">, x: number, z: number) {
  const dx = x < box.minX ? box.minX - x : x > box.maxX ? x - box.maxX : 0;
  const dz = z < box.minZ ? box.minZ - z : z > box.maxZ ? z - box.maxZ : 0;
  return dx * dx + dz * dz;
}

function pruneLimitSq(distance: number) {
  const limit = distance + WATER_PRUNE_EPSILON;
  return limit * limit;
}

interface PreparedRiverSegment { a: number[]; b: number[]; bounds: Bounds; radius: number; index: number }
interface PreparedRiverNode {
  minX: number; maxX: number; minZ: number; maxZ: number; radius: number;
  left?: PreparedRiverNode; right?: PreparedRiverNode; indices?: number[];
}

function buildRiverTree(segments: PreparedRiverSegment[]): PreparedRiverNode {
  const build = (indices: number[]): PreparedRiverNode => {
    const node: PreparedRiverNode = { minX: Infinity, maxX: -Infinity, minZ: Infinity, maxZ: -Infinity, radius: 0 };
    for (const index of indices) {
      const segment = segments[index];
      node.minX = Math.min(node.minX, segment.bounds.minX);
      node.maxX = Math.max(node.maxX, segment.bounds.maxX);
      node.minZ = Math.min(node.minZ, segment.bounds.minZ);
      node.maxZ = Math.max(node.maxZ, segment.bounds.maxZ);
      node.radius = Math.max(node.radius, segment.radius);
    }
    if (indices.length <= 6) {
      node.indices = indices;
      return node;
    }
    const splitX = node.maxX - node.minX >= node.maxZ - node.minZ;
    indices.sort((p, q) => splitX
      ? (segments[p].bounds.minX + segments[p].bounds.maxX) - (segments[q].bounds.minX + segments[q].bounds.maxX)
      : (segments[p].bounds.minZ + segments[p].bounds.maxZ) - (segments[q].bounds.minZ + segments[q].bounds.maxZ));
    const middle = indices.length >> 1;
    node.left = build(indices.slice(0, middle));
    node.right = build(indices.slice(middle));
    return node;
  };
  return build(segments.map((_, index) => index));
}

function chebyshevLower(box: Bounds | PreparedRiverNode, x: number, z: number) {
  return Math.max(box.minX - x, x - box.maxX, box.minZ - z, z - box.maxZ);
}

// The winner index preserves the brute-force first river when exact floating-point distances tie.
function searchRiverSegments(node: PreparedRiverNode, segments: PreparedRiverSegment[], x: number, z: number, state: { best: number; height: number; winner: number }) {
  if (chebyshevLower(node, x, z) - node.radius >= state.best + WATER_PRUNE_EPSILON) return;
  if (node.indices) {
    for (const segmentIndex of node.indices) {
      const segment = segments[segmentIndex];
      if (chebyshevLower(segment.bounds, x, z) - segment.radius >= state.best + WATER_PRUNE_EPSILON) continue;
      const a = segment.a, b = segment.b;
      const sample = segmentSample(x, z, a, b);
      const d = sample.distance - (a[3] + sample.t * (b[3] - a[3])) / 2;
      if (d < state.best || (d === state.best && state.winner >= 0 && segment.index < state.winner)) {
        state.best = d;
        state.height = a[2] + sample.t * (b[2] - a[2]);
        state.winner = segment.index;
      }
    }
    return;
  }
  const left = node.left!, right = node.right!;
  const leftLower = chebyshevLower(left, x, z) - left.radius, rightLower = chebyshevLower(right, x, z) - right.radius;
  if (leftLower < rightLower) {
    searchRiverSegments(left, segments, x, z, state);
    searchRiverSegments(right, segments, x, z, state);
  } else {
    searchRiverSegments(right, segments, x, z, state);
    searchRiverSegments(left, segments, x, z, state);
  }
}

function searchLakeEdges(node: PreparedLakeNode, edges: PreparedLakeEdge[], x: number, z: number, state: { best: number; limitSq: number; winner: number; skip: number }) {
  if (boxLowerSq(node, x, z) > state.limitSq) return;
  if (node.indices) {
    for (const edgeIndex of node.indices) {
      if (edgeIndex === state.skip) continue;
      const edge = edges[edgeIndex];
      if (boxLowerSq(edge, x, z) > state.limitSq) continue;
      const a = edge.a, b = edge.b;
      const dx = b[0] - a[0], dz = b[1] - a[1];
      const t = Math.max(0, Math.min(1, ((x - a[0]) * dx + (z - a[1]) * dz) / (dx * dx + dz * dz || 1)));
      const rx = x - a[0] - t * dx, rz = z - a[1] - t * dz;
      if (rx * rx + rz * rz > state.limitSq) continue;
      const distance = segmentSample(x, z, a, b).distance;
      if (distance < state.best) {
        state.best = distance;
        state.limitSq = pruneLimitSq(distance);
        state.winner = edgeIndex;
      }
    }
    return;
  }
  const left = node.left!, right = node.right!;
  const leftLower = boxLowerSq(left, x, z), rightLower = boxLowerSq(right, x, z);
  if (leftLower < rightLower) {
    searchLakeEdges(left, edges, x, z, state);
    searchLakeEdges(right, edges, x, z, state);
  } else {
    searchLakeEdges(right, edges, x, z, state);
    searchLakeEdges(left, edges, x, z, state);
  }
}

/**
 * Row-scanning exact water sampler. Lake-edge evaluation order need not match the brute-force
 * order because only the minimum distance value is used; pruning is conservative, and every edge
 * that can beat the current best is still evaluated with the exact same segmentSample arithmetic.
 */
export function waterRowSampler(region: Pick<WaterRegion, "lakes" | "segments">) {
  const lakes = region.lakes.map((lake) => {
    const edges = preparedLakeEdges(lake.outline);
    return { lake, bounds: boundsOf(lake.outline), edges, tree: buildLakeEdgeTree(edges) };
  });
  const segments = region.segments.map(({ a, b }, index) => ({ a, b, bounds: boundsOf([a, b]), radius: Math.max(a[3], b[3]) / 2, index }));
  const riverTree = buildRiverTree(segments);
  const lowerBound = (b: Bounds, x: number, z: number) => Math.max(b.minX - x, x - b.maxX, b.minZ - z, z - b.maxZ);
  return {
    row(z: number) {
      const rows = lakes.map((prepared) => {
        const crossings: number[] = [];
        for (const edge of prepared.edges) {
          const a = edge.a, b = edge.b;
          if ((a[1] > z) !== (b[1] > z)) crossings.push((b[0] - a[0]) * (z - a[1]) / (b[1] - a[1]) + a[0]);
        }
        crossings.sort((p, q) => p - q);
        return { prepared, crossings, winner: -1, state: { best: Infinity, limitSq: Infinity, winner: -1, skip: -1 } };
      });
      return (x: number) => {
        let distance = Infinity, height = 0, lakeDistance = Infinity;
        for (const row of rows) {
          const lower = lowerBound(row.prepared.bounds, x, z);
          if (lower + 3 >= distance && lower >= lakeDistance) continue;
          const state = row.state;
          state.best = Infinity;
          state.limitSq = Infinity;
          state.winner = -1;
          state.skip = row.winner;
          if (row.winner >= 0) {
            const edge = row.prepared.edges[row.winner];
            state.best = segmentSample(x, z, edge.a, edge.b).distance;
            state.limitSq = pruneLimitSq(state.best);
            state.winner = row.winner;
          }
          searchLakeEdges(row.prepared.tree, row.prepared.edges, x, z, state);
          row.winner = state.winner;
          let lo = 0, hi = row.crossings.length;
          while (lo < hi) {
            const mid = (lo + hi) >> 1;
            if (row.crossings[mid] > x) hi = mid;
            else lo = mid + 1;
          }
          const inside = ((row.crossings.length - lo) & 1) !== 0;
          const shore = inside ? -state.best : state.best;
          lakeDistance = Math.min(lakeDistance, shore);
          const dLake = shore + 3;
          if (dLake < distance) { distance = dLake; height = row.prepared.lake.water_y; }
        }
        const rivers = { best: distance, height, winner: -1 };
        searchRiverSegments(riverTree, segments, x, z, rivers);
        return { distance: rivers.best, height: rivers.height, lakeDistance };
      };
    },
  };
}

export function placementWaterAt(hydrology: Hydrology) {
  const lakes = hydrology.lakes.map((lake) => ({ lake, bounds: boundsOf(lake.outline) }));
  const segments = hydrology.rivers.flatMap((river) => river.polyline.slice(1).map((b, i) => {
    const a = river.polyline[i];
    return { a, b, bounds: boundsOf([a, b]), radius: Math.max(a[3], b[3]) / 2 };
  }));
  const lowerBound = (b: Bounds, x: number, z: number) => Math.max(b.minX - x, x - b.maxX, b.minZ - z, z - b.maxZ);
  return (x: number, z: number) => {
    let distance = Infinity, height = 0;
    for (const { lake, bounds } of lakes) {
      if (lowerBound(bounds, x, z) + 3 >= distance) continue;
      const d = polygonDistance(x, z, lake.outline) + 3;
      if (d < distance) { distance = d; height = lake.water_y; }
    }
    for (const { a, b, bounds, radius } of segments) {
      if (lowerBound(bounds, x, z) - radius >= distance) continue;
      const sample = segmentSample(x, z, a, b);
      const d = sample.distance - (a[3] + sample.t * (b[3] - a[3])) / 2;
      if (d < distance) { distance = d; height = a[2] + sample.t * (b[2] - a[2]); }
    }
    return height;
  };
}

export function pathMask(paths: Slice["paths"], x: number, z: number) {
  let distance = Infinity;
  for (const path of paths ?? []) for (let i = 1; i < path.polyline.length; i++) {
    distance = Math.min(distance, segmentSample(x, z, path.polyline[i - 1], path.polyline[i]).distance - path.width / 2);
  }
  const t = Math.max(0, Math.min(1, (distance + 0.4) / 1.6));
  return 1 - t * t * (3 - 2 * t);
}
