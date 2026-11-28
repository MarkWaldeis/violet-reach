import { ClampToEdgeWrapping, DataTexture, LinearFilter, RGBAFormat, UnsignedByteType } from "three/webgpu";

export interface WaterContactMap {
  texture: DataTexture;
  minX: number;
  minZ: number;
  sizeX: number;
  sizeZ: number;
  rangeM: number;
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
  const texture = new DataTexture(data, resolution, resolution, RGBAFormat, UnsignedByteType);
  texture.wrapS = ClampToEdgeWrapping;
  texture.wrapT = ClampToEdgeWrapping;
  texture.minFilter = LinearFilter;
  texture.magFilter = LinearFilter;
  texture.generateMipmaps = false;
  texture.flipY = false;
  texture.needsUpdate = true;
  return { texture, minX, minZ, sizeX, sizeZ, rangeM };
}
