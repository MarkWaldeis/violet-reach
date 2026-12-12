import type { HeightTile, TerrainManifest, TileCoords } from "./heightfield.ts";
import type { TerrainArrays } from "./terrain-arrays.ts";
import { edgeVertexMask, TERRAIN_EDGE_TOLERANCE_M } from "./terrain-rtin-core.ts";

function lodStride(m: TerrainManifest, lod: number) {
  return Math.max(1, (m.samples - 1) / 128) * 2 ** lod;
}

export function buildTerrainArrays(m: TerrainManifest, tile: TileCoords, heights: HeightTile, lod: number): TerrainArrays {
  const stride = lodStride(m, lod), n = m.samples;
  const width = (n - 1) / stride + 1;
  const positions: number[] = [], normals: number[] = [], indices: number[] = [];
  const step = m.tileSize / (n - 1);
  const add = (sx: number, sz: number) => {
    const i = positions.length / 3;
    positions.push(sx * step, heights[sz * n + sx], sz * step);
    const lx = Math.max(0, sx - 1), hx = Math.min(n - 1, sx + 1);
    const lz = Math.max(0, sz - 1), hz = Math.min(n - 1, sz + 1);
    const dx = (heights[sz * n + hx] - heights[sz * n + lx]) / ((hx - lx) * step);
    const dz = (heights[hz * n + sx] - heights[lz * n + sx]) / ((hz - lz) * step);
    const length = Math.hypot(dx, 1, dz);
    normals.push(-dx / length, 1 / length, -dz / length);
    return i;
  };
  for (let z = 0; z < width; z++) for (let x = 0; x < width; x++) add(x * stride, z * stride);
  for (let z = 1; z < width - 2; z++) for (let x = 1; x < width - 2; x++) {
    const a = z * width + x, b = a + 1, c = a + width;
    indices.push(a, c, b, b, c, c + 1);
  }
  const coreIndices = indices.length;
  // Every LOD shares the same simplified boundary. Zipper strips replace skirts.
  const edges = [
    (v: number, inset: number) => [v, inset],
    (v: number, inset: number) => [n - 1 - inset, v],
    (v: number, inset: number) => [n - 1 - v, n - 1 - inset],
    (v: number, inset: number) => [inset, n - 1 - v],
  ];
  const sharedMask = edgeVertexMask(heights, n, TERRAIN_EDGE_TOLERANCE_M);
  const reversed = (mask: Uint8Array) => Uint8Array.from({ length: n }, (_, i) => mask[n - 1 - i]);
  const edgeMasks = [sharedMask.z0, sharedMask.x1, reversed(sharedMask.z1), reversed(sharedMask.x0)];
  for (const [edgeIndex, edge] of edges.entries()) {
    const active = edgeMasks[edgeIndex];
    const outer: number[] = [];
    const samples: number[] = [];
    for (let i = 0; i < n; i++) if (active[i]) {
      const [x, z] = edge(i, 0);
      samples.push(i);
      outer.push(add(x, z));
    }
    const inner = Array.from({ length: width - 2 }, (_, i) => {
      const [x, z] = edge((i + 1) * stride, stride);
      return z / stride * width + x / stride;
    });
    let a = 0, b = 0;
    while (a < outer.length - 1 || b < inner.length - 1) {
      // Advance whichever segment has the nearer midpoint along the edge.
      // Vertex counts are not a distance: long flat runs may have no outer samples.
      if (b === inner.length - 1 || (a < outer.length - 1 && samples[a] + samples[a + 1] <= (2 * b + 3) * stride)) {
        indices.push(outer[a], inner[b], outer[a + 1]); a++;
      } else {
        indices.push(outer[a], inner[b], inner[b + 1]); b++;
      }
    }
  }
  return {
    positions: new Float32Array(positions),
    normals: new Float32Array(normals),
    index: (positions.length / 3 > 65536 ? Uint32Array.from(indices) : Uint16Array.from(indices)),
    userData: {
      coreIndices,
      strideMetres: stride * step,
      tileSize: m.tileSize,
    },
    name: `terrain_${tile.x}_${tile.z}_LOD${lod}`,
  };
}
