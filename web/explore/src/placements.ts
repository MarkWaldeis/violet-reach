export interface SinglePlacement {
  asset: string; x: number; z: number; yaw: number; scale: number; y_offset?: number; pitch?: number; roll?: number;
}
export interface ScatterPlacement {
  asset: string;
  scatter: {
    seed: number; count: number;
    rect?: { minX: number; minZ: number; maxX: number; maxZ: number };
    polygon?: [number, number][];
    min_spacing: number;
    max_slope: number;
    min_height_above_water: number;
    max_height_above_water: number;
    scale: [number, number];
    align_to_slope?: boolean;
    surface?: "meadow" | "land" | "shore";
    path_clearance?: number;
  };
}
export type Placement = SinglePlacement | ScatterPlacement;
export interface GroundSample { height: number; slope: number; normal: [number, number, number] }
export interface InstancePlacement extends SinglePlacement { y: number; normal?: [number, number, number] }
export interface ExpandPlacementOptions {
  /** Default true: wide flat rock singles partly drape to the measured terrain normal. */
  singleSlopeAlign?: boolean;
}

/**
 * Wide, thin rock slabs read as floating cards when kept horizontal on the 20-35 deg chalk slopes.
 * They are sedimentary plates and should mostly drape the slope, but not exactly mirror every 2 m
 * terrain undulation. This partial normal blend preserves authored pitch/roll character while
 * removing the systematic downhill air gap. Compact boulders are deliberately excluded: their deep
 * burial rims already compensate the smaller footprint.
 */
export const SINGLE_SLOPE_ALIGNMENT = Object.freeze({
  // 0.85 is the measured minimum with margin: at the steepest shipped slab slope (~31.6 deg) the
  // residual mismatch is ~4.6 deg, or ~0.18 m over a 2.2 m half-width, below the 0.25 m burial offset.
  rock_slab_a: 0.85,
  // Trellis M1 flat talus/ruin pieces are broad enough to inherit most of the measured slope.
  // Architectural rubble keeps a weaker blend so authored fallen orientations remain visible.
  scree_pile_b: 0.78,
  paving_broken_a: 0.58,
  lintel_fallen_a: 0.55,
  ruin_blocks_d: 0.5,
  column_broken_b: 0.45,
  capital_fallen_a: 0.45,
} as Record<string, number>);

/** Normalise the linear blend of world-up and a terrain normal; amount 0 = upright, 1 = terrain-aligned. */
export function partialSlopeNormal(normal: readonly [number, number, number], amount: number): [number, number, number] | undefined {
  const a = Math.min(1, Math.max(0, amount));
  if (a <= 0) return undefined;
  const length = Math.hypot(normal[0], normal[1], normal[2]);
  if (!Number.isFinite(length) || length < 1e-6) return undefined;
  const x = normal[0] / length * a, y = 1 + (normal[1] / length - 1) * a, z = normal[2] / length * a;
  const outLength = Math.hypot(x, y, z);
  return outLength < 1e-6 ? undefined : [x / outLength, y / outLength, z / outLength];
}

export function singleSlopeAlignmentNormal(asset: string, groundNormal: readonly [number, number, number]): [number, number, number] | undefined {
  const amount = SINGLE_SLOPE_ALIGNMENT[asset] ?? 0;
  return amount > 0 ? partialSlopeNormal(groundNormal, amount) : undefined;
}

function inside(x: number, z: number, polygon: [number, number][]) {
  let result = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const a = polygon[i], b = polygon[j];
    if ((a[1] > z) !== (b[1] > z) && x < (b[0] - a[0]) * (z - a[1]) / (b[1] - a[1]) + a[0]) result = !result;
  }
  return result;
}

/** Ground uses metres and slope degrees. Water height may vary along rivers.
 * Missing ground is an error: expand only after all required tiles are loaded.
 */
export function expandPlacements(
  entries: Placement[], groundAt: (x: number, z: number) => GroundSample | undefined,
  waterAt: (x: number, z: number) => number,
  acceptPosition: (x: number, z: number) => boolean = () => true,
  acceptScatter: (entry: ScatterPlacement, ground: GroundSample, x: number, z: number, aboveWater: number) => boolean = () => true,
  options: ExpandPlacementOptions = {},
): InstancePlacement[] {
  const result: InstancePlacement[] = [];
  for (const entry of entries) {
    if (!("scatter" in entry)) {
      if (!acceptPosition(entry.x, entry.z)) continue;
      const ground = groundAt(entry.x, entry.z);
      if (!ground) throw new Error(`Missing placement terrain: ${entry.asset}`);
      const aligned = options.singleSlopeAlign === false ? undefined : singleSlopeAlignmentNormal(entry.asset, ground.normal);
      result.push({ ...entry, y: ground.height + (entry.y_offset ?? 0), ...(aligned ? { normal: aligned } : {}) });
      continue;
    }
    const s = entry.scatter;
    let state = s.seed >>> 0;
    const random = () => {
      state = (state + 0x6d2b79f5) | 0;
      let t = Math.imul(state ^ state >>> 15, 1 | state);
      t ^= t + Math.imul(t ^ t >>> 7, 61 | t);
      return ((t ^ t >>> 14) >>> 0) / 4294967296;
    };
    const polygon = s.polygon;
    const r = s.rect ?? { minX: Infinity, maxX: -Infinity, minZ: Infinity, maxZ: -Infinity };
    if (!s.rect) for (const [x, z] of polygon!) {
      r.minX = Math.min(r.minX, x); r.maxX = Math.max(r.maxX, x);
      r.minZ = Math.min(r.minZ, z); r.maxZ = Math.max(r.maxZ, z);
    }
    const accepted: InstancePlacement[] = [];
    const cells = new Map<string, InstancePlacement[]>();
    const cellSize = Math.max(s.min_spacing, 1);
    for (let attempt = 0; accepted.length < s.count && attempt < Math.max(100, s.count * 100); attempt++) {
      const x = r.minX + random() * (r.maxX - r.minX), z = r.minZ + random() * (r.maxZ - r.minZ);
      if (!acceptPosition(x, z)) continue;
      if (polygon && !inside(x, z, polygon)) continue;
      const ground = groundAt(x, z);
      if (!ground) throw new Error(`Missing scatter terrain: ${entry.asset}`);
      const above = ground.height - waterAt(x, z);
      if (ground.slope > s.max_slope || above < s.min_height_above_water || above > s.max_height_above_water) continue;
      if (!acceptScatter(entry, ground, x, z, above)) continue;
      const cx = Math.floor(x / cellSize), cz = Math.floor(z / cellSize);
      let crowded = false;
      for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) {
        if (cells.get(`${cx + dx}_${cz + dz}`)?.some((p) => Math.hypot(p.x - x, p.z - z) < s.min_spacing)) crowded = true;
      }
      if (crowded) continue;
      const instance: InstancePlacement = {
        asset: entry.asset, x, z, y: ground.height, yaw: random() * 2 * Math.PI,
        scale: s.scale[0] + random() * (s.scale[1] - s.scale[0]),
        ...(s.align_to_slope ? { normal: ground.normal } : {}),
      };
      accepted.push(instance);
      const key = `${cx}_${cz}`;
      if (!cells.has(key)) cells.set(key, []);
      cells.get(key)!.push(instance);
    }
    if (accepted.length !== s.count) throw new Error(`Scatter ${entry.asset}: placed ${accepted.length}/${s.count}; constraints exhausted`);
    for (const instance of accepted) result.push(instance);
  }
  return result;
}
