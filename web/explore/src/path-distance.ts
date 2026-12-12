import { DataTexture, LinearFilter, RedFormat, UnsignedByteType } from "three/webgpu";
import type { Bounds, Slice } from "./slice.ts";

type Trail = NonNullable<Slice["paths"]>[number];
type Patch = Bounds & { paths: Trail[] };

// The widest shoulder ends at 3 m, plus at most 1.06 m of shader edge breakup.
export const PATH_INFLUENCE_M = 4.5;
export const PATH_MIN_M = -1.5;

/** Merge overlapping trail bounds, but don't allocate the empty kilometres between regions. */
function pathPatches(paths: Trail[]): Patch[] {
  const patches: Patch[] = [];
  for (const path of paths) {
    if (path.polyline.length < 2) continue;
    const pad = path.width / 2 + PATH_INFLUENCE_M + 1;
    const box: Patch = { minX: Infinity, minZ: Infinity, maxX: -Infinity, maxZ: -Infinity, paths: [path] };
    for (const [x, z] of path.polyline) {
      box.minX = Math.min(box.minX, x - pad);
      box.minZ = Math.min(box.minZ, z - pad);
      box.maxX = Math.max(box.maxX, x + pad);
      box.maxZ = Math.max(box.maxZ, z + pad);
    }
    for (let i = 0; i < patches.length;) {
      const p = patches[i];
      if (p.maxX < box.minX || p.maxZ < box.minZ || p.minX > box.maxX || p.minZ > box.maxZ) {
        i++;
        continue;
      }
      box.minX = Math.min(box.minX, p.minX);
      box.minZ = Math.min(box.minZ, p.minZ);
      box.maxX = Math.max(box.maxX, p.maxX);
      box.maxZ = Math.max(box.maxZ, p.maxZ);
      box.paths.push(...p.paths);
      patches.splice(i, 1);
      i = 0;
    }
    patches.push(box);
  }
  return patches;
}

/** Bounded R8 signed distances in metres. Only rasterise each segment's apron, once at load. */
export function bakePathDistances(paths: Trail[]) {
  const patches = pathPatches(paths);
  if (!patches.length) return;
  const span = patches.reduce((sum, p) => sum + p.maxX - p.minX, 0);
  const metres = Math.max(0.20, span / (4096 - patches.length), ...patches.map(p => (p.maxZ - p.minZ) / 4096));
  const height = Math.max(...patches.map(p => Math.ceil((p.maxZ - p.minZ) / metres)));
  let width = 0;
  const regions = patches.map(({ minX, minZ, maxX, maxZ }) => {
    const start = width;
    width += Math.ceil((maxX - minX) / metres);
    return { minX, minZ, maxX, maxZ, start };
  });
  const data = new Uint8Array(width * height).fill(255);
  const scale = 255 / (PATH_INFLUENCE_M - PATH_MIN_M);
  for (const [index, patch] of patches.entries()) {
    const { minX, minZ, start } = regions[index];
    for (const { polyline, width: trailWidth } of patch.paths) {
      const radius = trailWidth * 0.5, pad = radius + PATH_INFLUENCE_M;
      for (let i = 1; i < polyline.length; i++) {
        const [ax, az] = polyline[i - 1], [bx, bz] = polyline[i];
        const dx = bx - ax, dz = bz - az, inv = 1 / (dx * dx + dz * dz || 1);
        const x0 = Math.floor((Math.min(ax, bx) - pad - minX) / metres);
        const z0 = Math.floor((Math.min(az, bz) - pad - minZ) / metres);
        const x1 = Math.ceil((Math.max(ax, bx) + pad - minX) / metres);
        const z1 = Math.ceil((Math.max(az, bz) + pad - minZ) / metres);
        for (let row = z0; row < z1; row++) {
          const z = minZ + (row + 0.5) * metres - az;
          for (let col = x0; col < x1; col++) {
            const x = minX + (col + 0.5) * metres - ax;
            const t = Math.min(1, Math.max(0, (x * dx + z * dz) * inv));
            const u = x - t * dx, v = z - t * dz;
            const d = Math.sqrt(u * u + v * v) - radius;
            const offset = row * width + start + col;
            data[offset] = Math.min(data[offset], Math.max(0, Math.round((d - PATH_MIN_M) * scale)));
          }
        }
      }
    }
  }
  const map = new DataTexture(data, width, height, RedFormat, UnsignedByteType);
  map.minFilter = map.magFilter = LinearFilter;
  map.needsUpdate = true;
  return { map, regions, metres, width, height };
}
