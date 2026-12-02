import { ClampToEdgeWrapping, DataTexture, LinearFilter, RGBAFormat, UnsignedByteType } from "three/webgpu";

export interface TerrainContactMap {
  texture: DataTexture;
  minX: number;
  minZ: number;
  sizeX: number;
  sizeZ: number;
}

interface ContactShape {
  x: number;
  z: number;
  rx: number;
  rz: number;
  yaw: number;
  strength: number;
  range: number;
}

interface PlacementLike {
  asset: string;
  x?: number;
  z?: number;
  yaw?: number;
  scale?: number;
}

const rotate = (x: number, z: number, yaw: number) => {
  const c = Math.cos(yaw), s = Math.sin(yaw);
  return [c * x + s * z, -s * x + c * z] as const;
};

function footprint(p: PlacementLike): ContactShape | null {
  if (!Number.isFinite(p.x) || !Number.isFinite(p.z)) return null;
  const x = p.x as number, z = p.z as number;
  const yaw = p.yaw ?? 0;
  const scale = p.scale ?? 1;
  switch (p.asset) {
    // South-bay masonry. These are deliberately tighter than the overall asset dimensions:
    // open arches should receive a plausible shaded underside, not a solid black footprint.
    case "bridge_arch_a": return { x, z, rx: 15.5, rz: 3.4, yaw, strength: 0.58, range: 2.4 };
    case "gate_white_a": return { x, z, rx: 7.5, rz: 15.5, yaw, strength: 0.46, range: 2.1 };
    case "stair_terrace_a": return { x, z, rx: 10.5, rz: 7.0, yaw, strength: 0.38, range: 1.9 };
    case "lake_shore_a": return { x, z, rx: 10.0, rz: 4.0, yaw, strength: 0.28, range: 1.4 };
    case "arch_sandstone_a": return { x, z, rx: 12.0, rz: 4.5, yaw, strength: 0.30, range: 1.7 };
    case "column_white_a": return { x, z, rx: 2.15 * scale, rz: 2.05 * scale, yaw, strength: 0.48, range: 1.2 };
    case "ruin_wall_a": return { x, z, rx: 3.1 * scale, rz: 0.62 * scale, yaw, strength: 0.42, range: 0.9 };
    // The Trellis pilot arch is open masonry: keep the fallback footprint slightly inside
    // its 8 x 2 m extent and weaker than a solid wall rather than painting a black ellipse.
    case "ruin_arch_a": return { x, z, rx: 3.75 * scale, rz: 0.82 * scale, yaw, strength: 0.34, range: 1.0 };
    case "monument_split_disc_a": return { x, z, rx: 10.0 * scale, rz: 7.0 * scale, yaw, strength: 0.30, range: 2.2 };

    // Hard rock/mineral contact objects. Tree trunks, logs, stumps and huge cliff modules are
    // intentionally excluded here: the former need a different vegetation treatment, the latter
    // would turn into massive visible ellipses rather than local contact shading.
    case "shore_rocks_wet_a": return { x, z, rx: 1.45 * scale, rz: 1.25 * scale, yaw, strength: 0.56, range: 0.85 };
    case "boulder_chalk_a": return { x, z, rx: 1.25 * scale, rz: 0.85 * scale, yaw, strength: 0.48, range: 0.75 };
    case "boulder_chalk_b": return { x, z, rx: 1.0 * scale, rz: 1.2 * scale, yaw, strength: 0.48, range: 0.75 };
    case "boulder_chalk_c": return { x, z, rx: 1.05 * scale, rz: 0.62 * scale, yaw, strength: 0.48, range: 0.70 };
    case "rock_slab_a": return { x, z, rx: 1.95 * scale, rz: 1.65 * scale, yaw, strength: 0.40, range: 0.70 };
    case "rock_pillar_chalk_a": return { x, z, rx: 5.2 * scale, rz: 3.8 * scale, yaw, strength: 0.34, range: 1.8 };
    case "scree_pile_a": return { x, z, rx: 1.75 * scale, rz: 1.70 * scale, yaw, strength: 0.30, range: 0.55 };
    case "crystal_cluster_b": return { x, z, rx: 1.65 * scale, rz: 1.35 * scale, yaw, strength: 0.46, range: 0.85 };
    case "crystal_spire_a": return { x, z, rx: 1.70 * scale, rz: 1.45 * scale, yaw, strength: 0.48, range: 0.85 };
    // The giant crystal has a broad but mineral-solid foot; keep the ellipse inside the
    // published 6.3 x 6.6 m extent so sloped edges do not become a large dark stain.
    case "crystal_giant_a": return { x, z, rx: 2.65 * scale, rz: 2.75 * scale, yaw, strength: 0.44, range: 1.0 };
    default: return null;
  }
}

/**
 * CPU-baked whole-slice contact occlusion for hard terrain objects. Only the red channel is
 * meaningful: 0 means no contact darkening, higher values are a bounded occlusion strength.
 * The bake is shape-centric rather than pixel-centric, so sparse placements cost only their
 * local footprint plus falloff range instead of one full-map test per object.
 */
export function bakeTerrainContacts(
  placements: PlacementLike[],
  bounds: { minX: number; minZ: number; maxX: number; maxZ: number },
  resolution = 1024,
): TerrainContactMap {
  const minX = bounds.minX, minZ = bounds.minZ;
  const sizeX = bounds.maxX - bounds.minX, sizeZ = bounds.maxZ - bounds.minZ;
  const data = new Uint8Array(resolution * resolution * 4);
  const shapes = placements.map(footprint).filter((shape): shape is ContactShape => !!shape);
  for (const shape of shapes) {
    const range = shape.range * 1.35;
    const reach = Math.max(shape.rx, shape.rz) + range;
    const px0 = Math.max(0, Math.floor(((shape.x - reach - minX) / sizeX) * resolution));
    const px1 = Math.min(resolution - 1, Math.ceil(((shape.x + reach - minX) / sizeX) * resolution));
    const py0 = Math.max(0, Math.floor(((shape.z - reach - minZ) / sizeZ) * resolution));
    const py1 = Math.min(resolution - 1, Math.ceil(((shape.z + reach - minZ) / sizeZ) * resolution));
    if (px1 < px0 || py1 < py0) continue;
    for (let py = py0; py <= py1; py++) {
      const z = minZ + ((py + 0.5) / resolution) * sizeZ;
      for (let px = px0; px <= px1; px++) {
        const x = minX + ((px + 0.5) / resolution) * sizeX;
        const [lx, lz] = rotate(x - shape.x, z - shape.z, shape.yaw);
        const ellipse = Math.hypot(lx / shape.rx, lz / shape.rz);
        const distance = (ellipse - 1) * Math.min(shape.rx, shape.rz);
        if (distance >= range) continue;
        const t = Math.min(1, Math.max(0, 1 - distance / range));
        const smooth = t * t * (3 - 2 * t);
        const value = Math.round(shape.strength * smooth * 255);
        const i = (py * resolution + px) * 4;
        if (value > data[i]) {
          data[i] = value;
          data[i + 3] = value;
        }
      }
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
  return { texture, minX, minZ, sizeX, sizeZ };
}
