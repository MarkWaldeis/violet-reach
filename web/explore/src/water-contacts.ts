import { ClampToEdgeWrapping, DataTexture, LinearFilter, RGBAFormat, UnsignedByteType } from "three/webgpu";

export interface WaterContactMap {
  texture: DataTexture;
  minX: number;
  minZ: number;
  sizeX: number;
  sizeZ: number;
  rangeM: number;
}

export const WATER_CONTACT_REGION = { minX: 440, minZ: 1415, sizeX: 290, sizeZ: 220, rangeM: 12 } as const;
export const WATER_CONTACT_TEXTURE_RESOLUTION = 512;

/** Fetch decodes Content-Encoding: gzip (Vite preview), but a static .gz file
 * served without that header still contains the compressed bytes. */
export async function readWaterContacts(response: Response): Promise<WaterContactMap | undefined> {
  if (!response.ok) return undefined;
  const expected = WATER_CONTACT_TEXTURE_RESOLUTION ** 2 * 4;
  let bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.length !== expected && bytes[0] === 0x1f && bytes[1] === 0x8b && typeof DecompressionStream === "function") {
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
    bytes = new Uint8Array(await new Response(stream).arrayBuffer());
  }
  return bytes.length === expected ? waterContactTextureFromData(bytes) : undefined;
}

/** Wrap exact baked RGBA bytes without image decoding or CPU-distance recomputation. */
export function waterContactTextureFromData(data: Uint8Array, resolution = WATER_CONTACT_TEXTURE_RESOLUTION): WaterContactMap {
  if (data.length !== resolution * resolution * 4) throw new Error(`Invalid water contact texture byte count ${data.length}`);
  const texture = new DataTexture(data, resolution, resolution, RGBAFormat, UnsignedByteType);
  texture.wrapS = ClampToEdgeWrapping;
  texture.wrapT = ClampToEdgeWrapping;
  texture.minFilter = LinearFilter;
  texture.magFilter = LinearFilter;
  texture.generateMipmaps = false;
  texture.flipY = false;
  texture.needsUpdate = true;
  return { texture, ...WATER_CONTACT_REGION };
}

interface ContactShape {
  x: number;
  z: number;
  rx: number;
  rz: number;
  yaw: number;
  strength: number;
}

interface PlacementLike {
  asset: string;
  x: number;
  z: number;
  yaw?: number;
  scale?: number;
}

const rotate = (x: number, z: number, yaw: number) => {
  const c = Math.cos(yaw), s = Math.sin(yaw);
  return [c * x + s * z, -s * x + c * z] as const;
};

function footprint(p: PlacementLike): ContactShape | null {
  const yaw = p.yaw ?? 0;
  const scale = p.scale ?? 1;
  switch (p.asset) {
    case "island_shoal_a": return { x: p.x, z: p.z, rx: 17.5, rz: 13.0, yaw, strength: 1.0 };
    case "bridge_arch_a": return { x: p.x, z: p.z, rx: 15.5, rz: 3.4, yaw, strength: 0.68 };
    case "gate_white_a": return { x: p.x, z: p.z, rx: 7.5, rz: 15.5, yaw, strength: 0.72 };
    case "stair_terrace_a": return { x: p.x, z: p.z, rx: 12.5, rz: 17.5, yaw, strength: 0.55 };
    case "lake_shore_a": return { x: p.x, z: p.z, rx: 20.0, rz: 8.0, yaw, strength: 0.42 };
    case "arch_sandstone_a": return { x: p.x, z: p.z, rx: 12.0, rz: 4.5, yaw, strength: 0.38 };
    case "shore_rocks_wet_a": return { x: p.x, z: p.z, rx: 3.2 * scale, rz: 2.6 * scale, yaw, strength: 0.82 };
    default: return null;
  }
}


export type PackedWaterContactSegment = readonly [number, number, number, number, number, number, number];


/** Validate the compact offline contour artifact. Invalid/missing data intentionally falls back to legacy ellipses. */
export function parseWaterContactSegments(value: unknown): PackedWaterContactSegment[] | undefined {
  if (!value || typeof value !== "object") return undefined;
  const doc = value as { version?: unknown; segments?: unknown };
  if (doc.version !== 1 || !Array.isArray(doc.segments) || !doc.segments.length) return undefined;
  const segments: PackedWaterContactSegment[] = [];
  for (const entry of doc.segments) {
    if (!Array.isArray(entry) || entry.length !== 7 || !entry.every((v) => typeof v === "number" && Number.isFinite(v))) return undefined;
    segments.push([entry[0], entry[1], entry[2], entry[3], entry[4], entry[5], entry[6]]);
  }
  return segments;
}

/** Bake a water-contact map from directed LOD2 contour segments generated offline by tools/waterline/extract-lod2.mjs. */
export function bakeWaterContactSegments(segments: readonly PackedWaterContactSegment[], resolution = 512): WaterContactMap {
  const minX = 440, minZ = 1415, sizeX = 290, sizeZ = 220, rangeM = 12;
  const cell = rangeM;
  const grid = new Map<string, number[]>();
  const cellX = (x: number) => Math.floor(x / cell), cellZ = (z: number) => Math.floor(z / cell);
  const key = (x: number, z: number) => `${x}_${z}`;
  segments.forEach((segment, index) => {
    if (segment.length !== 7 || !segment.every(Number.isFinite)) throw new Error(`Invalid water contact segment ${index}`);
    const [ax, az, bx, bz] = segment;
    for (let cx = cellX(Math.min(ax, bx)); cx <= cellX(Math.max(ax, bx)); cx++) {
      for (let cz = cellZ(Math.min(az, bz)); cz <= cellZ(Math.max(az, bz)); cz++) {
        const k = key(cx, cz);
        const list = grid.get(k);
        if (list) list.push(index);
        else grid.set(k, [index]);
      }
    }
  });
  const data = new Uint8Array(resolution * resolution * 4);
  for (let py = 0; py < resolution; py++) {
    const z = minZ + ((py + 0.5) / resolution) * sizeZ;
    for (let px = 0; px < resolution; px++) {
      const x = minX + ((px + 0.5) / resolution) * sizeX;
      let bestDistance = rangeM;
      let bestNx = 0, bestNz = 0, bestStrength = 0;
      const cx = cellX(x), cz = cellZ(z), seen = new Set<number>();
      for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) {
        for (const index of grid.get(key(cx + dx, cz + dz)) ?? []) {
          if (seen.has(index)) continue;
          seen.add(index);
          const [ax, az, bx, bz, nx, nz, strength] = segments[index];
          const ex = bx - ax, ez = bz - az;
          const t = Math.max(0, Math.min(1, ((x - ax) * ex + (z - az) * ez) / Math.max(1e-8, ex * ex + ez * ez)));
          const qx = ax + ex * t, qz = az + ez * t;
          const distance = Math.hypot(x - qx, z - qz);
          if (distance < bestDistance) {
            bestDistance = distance;
            bestNx = nx;
            bestNz = nz;
            bestStrength = strength;
          }
        }
      }
      const i = (py * resolution + px) * 4;
      data[i] = Math.round(Math.min(1, Math.max(0, bestDistance / rangeM)) * 255);
      data[i + 1] = Math.round((bestNx * 0.5 + 0.5) * 255);
      data[i + 2] = Math.round((bestNz * 0.5 + 0.5) * 255);
      data[i + 3] = bestDistance < rangeM ? Math.round(bestStrength * 255) : 0;
    }
  }
  return waterContactTextureFromData(data, resolution);
}

/**
 * CPU-baked local contact SDF for the south landmark bay. RGBA encodes outward distance
 * (0 at the object waterline), outward normal xz and a per-shape strength. This is not a
 * terrain or hydrology replacement: it only supplies the missing object/water interface.
 */
export function bakeWaterContacts(placements: PlacementLike[], resolution = 512): WaterContactMap {
  const minX = 440, minZ = 1415, sizeX = 290, sizeZ = 220, rangeM = 12;
  const relevant = placements
    .filter((p) => p.x >= minX - 35 && p.x <= minX + sizeX + 35 && p.z >= minZ - 35 && p.z <= minZ + sizeZ + 35)
    .map(footprint)
    .filter((shape): shape is ContactShape => !!shape);
  const data = new Uint8Array(resolution * resolution * 4);
  for (let py = 0; py < resolution; py++) {
    const z = minZ + ((py + 0.5) / resolution) * sizeZ;
    for (let px = 0; px < resolution; px++) {
      const x = minX + ((px + 0.5) / resolution) * sizeX;
      let bestDistance = rangeM;
      let bestNx = 0, bestNz = 0, bestStrength = 0;
      for (const shape of relevant) {
        const [lx, lz] = rotate(x - shape.x, z - shape.z, shape.yaw);
        const ex = lx / shape.rx, ez = lz / shape.rz;
        const ellipse = Math.hypot(ex, ez);
        const distance = (ellipse - 1) * Math.min(shape.rx, shape.rz);
        if (distance < bestDistance) {
          const gradX = lx / (shape.rx * shape.rx), gradZ = lz / (shape.rz * shape.rz);
          const gl = Math.hypot(gradX, gradZ) || 1;
          const c = Math.cos(shape.yaw), s = Math.sin(shape.yaw);
          const nxLocal = gradX / gl, nzLocal = gradZ / gl;
          bestDistance = distance;
          bestNx = c * nxLocal - s * nzLocal;
          bestNz = s * nxLocal + c * nzLocal;
          bestStrength = shape.strength;
        }
      }
      const i = (py * resolution + px) * 4;
      data[i] = Math.round(Math.min(1, Math.max(0, bestDistance / rangeM)) * 255);
      data[i + 1] = Math.round((bestNx * 0.5 + 0.5) * 255);
      data[i + 2] = Math.round((bestNz * 0.5 + 0.5) * 255);
      data[i + 3] = bestDistance < rangeM ? Math.round(bestStrength * 255) : 0;
    }
  }
  return waterContactTextureFromData(data, resolution);
}
