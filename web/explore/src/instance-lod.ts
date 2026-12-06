export interface Point3 { x: number; y: number; z: number }
export interface Plane extends Point3 { constant: number }
export interface Chunk<T> { centre: Point3; radius: number; items: T[] }
export interface AssetRenderOptions { maxDistance?: number; lodScale?: number; lodRatio?: number; aerialLODScale?: number; tintVariation?: number; shadowLODs?: number; maxLOD?: number; distanceScale?: number }

export function assetRenderOptions(size: number, global: AssetRenderOptions = {}, asset: AssetRenderOptions = {}) {
  // distanceScale (quality level) scales per-asset/default distances; an explicit global maxDistance wins.
  const distanceScale = global.distanceScale ?? 1;
  if (!Number.isFinite(distanceScale) || distanceScale <= 0) throw new Error("Invalid asset distance, LOD or shadow settings");
  const maxDistance = global.maxDistance ?? (asset.maxDistance ?? size * 40) * distanceScale;
  const lodScale = global.lodScale ?? asset.lodScale ?? 1;
  const lodRatio = global.lodRatio ?? asset.lodRatio ?? 3;
  const aerialLODScale = global.aerialLODScale ?? asset.aerialLODScale ?? 1;
  const tintVariation = global.tintVariation ?? asset.tintVariation ?? 0;
  const shadowLODs = global.shadowLODs ?? asset.shadowLODs ?? 2;
  const maxLOD = global.maxLOD ?? asset.maxLOD ?? Number.MAX_SAFE_INTEGER;
  if (![size, maxDistance, lodScale, aerialLODScale].every((n) => Number.isFinite(n) && n > 0) || !Number.isFinite(lodRatio) || lodRatio < 1 || !Number.isFinite(tintVariation) || tintVariation < 0 || tintVariation > 1 || !Number.isSafeInteger(shadowLODs) || shadowLODs < 0 || !Number.isSafeInteger(maxLOD) || maxLOD < 0) {
    throw new Error("Invalid asset distance, LOD or shadow settings");
  }
  return { maxDistance, lodScale, lodRatio, aerialLODScale, tintVariation, shadowLODs, maxLOD };
}

export function lodDistances(size: number, levels: number, viewportHeight: number, fov: number, maxDistance = size * 40, ratio = 3) {
  const focalLength = viewportHeight / (2 * Math.tan(fov * Math.PI / 360));
  return Array.from({ length: levels }, (_, i) => i === levels - 1 ? maxDistance : Math.min(maxDistance, size * focalLength / (180 / ratio ** i)));
}

export function aerialLODDistances(distances: number[], heightAboveGround: number, scale = 1) {
  if (!Number.isFinite(heightAboveGround) || !Number.isFinite(scale) || scale <= 0) throw new Error("Invalid aerial LOD settings");
  const t = Math.max(0, Math.min(1, (heightAboveGround - 40) / 100));
  const factor = 1 + t * t * (3 - 2 * t) * (scale - 1);
  return distances.map((d, i) => i === 0 || i === distances.length - 1 ? d : Math.max(distances[0], Math.min(distances.at(-1)!, d * factor)));
}

export function instanceTint(x: number, z: number, variation = 0): [number, number, number] {
  if (![x, z, variation].every(Number.isFinite) || variation < 0 || variation > 1) throw new Error("Invalid instance tint");
  const noise = (v: number) => { const n = Math.sin(x * 12.9898 + z * 78.233 + v) * 43758.5453; return (n - Math.floor(n)) * 2 - 1; };
  const value = noise(0) * variation, hue = noise(31.7) * variation * 0.35;
  return [Math.max(0, 1 + value - hue), Math.max(0, 1 + value), Math.max(0, 1 + value + hue)];
}


/** Deterministic non-uniform vegetation shape variation. Hardscape returns null because
 * architectural/rock silhouettes must remain dimensionally stable. */
export function vegetationInstanceShape(asset: string, x: number, z: number) {
  if (![x, z].every(Number.isFinite)) throw new Error("Invalid vegetation shape position");
  let xz = 0, y = 0, tilt = 0;
  if (/^tree_/.test(asset)) { xz = 0.10; y = 0.06; tilt = 1.5 * Math.PI / 180; }
  else if (/^(bush_lush_|fern_)/.test(asset)) { xz = 0.14; y = 0.10; tilt = 4 * Math.PI / 180; }
  else if (/^reed_/.test(asset)) { xz = 0.08; y = 0.14; tilt = 6 * Math.PI / 180; }
  else return null;
  const hash = (seed: number) => {
    const n = Math.sin(x * 12.9898 + z * 78.233 + seed * 37.719) * 43758.5453;
    return n - Math.floor(n);
  };
  const sx = 1 + (hash(1) * 2 - 1) * xz;
  const sy = 1 + (hash(2) * 2 - 1) * y;
  const sz = 1 + (hash(3) * 2 - 1) * xz;
  const pitch = (hash(4) * 2 - 1) * tilt;
  const roll = (hash(5) * 2 - 1) * tilt;
  return { scale: [sx, sy, sz] as const, pitch, roll, maxScale: Math.max(sx, sy, sz) };
}

export const INSTANCE_LOD_DISTANCE_JITTER = 0.10;

/** Stable per-instance LOD/cutoff distance factor in [1-jitter, 1+jitter]; prevents synchronized cluster popping. */
export function instanceLODDistanceFactor(x: number, z: number, jitter = INSTANCE_LOD_DISTANCE_JITTER) {
  if (![x, z, jitter].every(Number.isFinite) || jitter < 0 || jitter > 0.5) throw new Error("Invalid instance LOD distance jitter");
  const ix = Math.round(x * 1000) | 0;
  const iz = Math.round(z * 1000) | 0;
  let h = Math.imul(ix, 0x27D4EB2D) ^ Math.imul(iz, 0x165667B1) ^ 0x9E3779B9;
  h ^= h >>> 15;
  h = Math.imul(h, 0x85EBCA6B);
  h ^= h >>> 13;
  h = Math.imul(h, 0xC2B2AE35);
  h ^= h >>> 16;
  const u = (h >>> 0) / 0x100000000;
  return 1 - jitter + 2 * jitter * u;
}

/**
 * levels.length means culled. Distances grow/shrink by 12% before switching.
 * The optional per-instance scale and jitter are applied lazily so hot callers do not have to
 * materialise a scaled copy of the shared distance table for every instance. Entries exactly at
 * maxDistance are the culling sentinel and remain unscaled, matching the historic materialised form.
 */
export function instanceLOD(
  distance: number,
  distances: number[],
  previous = -1,
  lodSizeScale = 1,
  lodDistanceFactor = 1,
  maxDistance = Infinity,
) {
  let lod = previous < 0 ? 0 : Math.min(previous, distances.length);
  const margin = previous < 0 ? 0 : 0.12;
  while (lod < distances.length) {
    const d = distances[lod];
    const scaled = (d === maxDistance ? d : Math.min(maxDistance, d * lodSizeScale)) * lodDistanceFactor;
    if (!(distance > scaled * (1 + margin))) break;
    lod++;
  }
  while (lod > 0) {
    const d = distances[lod - 1];
    const scaled = (d === maxDistance ? d : Math.min(maxDistance, d * lodSizeScale)) * lodDistanceFactor;
    if (!(distance < scaled * (1 - margin))) break;
    lod--;
  }
  return lod;
}

export function spatialChunks<T extends Point3>(items: T[], padding: (item: T) => number, cellSize = 64): Chunk<T>[] {
  const cells = new Map<string, T[]>();
  for (const item of items) {
    const key = `${Math.floor(item.x / cellSize)}_${Math.floor(item.z / cellSize)}`;
    if (!cells.has(key)) cells.set(key, []);
    cells.get(key)!.push(item);
  }
  return [...cells.values()].map((items) => {
    let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    for (const p of items) {
      const r = padding(p);
      minX = Math.min(minX, p.x - r); maxX = Math.max(maxX, p.x + r);
      minY = Math.min(minY, p.y - r); maxY = Math.max(maxY, p.y + r);
      minZ = Math.min(minZ, p.z - r); maxZ = Math.max(maxZ, p.z + r);
    }
    return { centre: { x: (minX + maxX) / 2, y: (minY + maxY) / 2, z: (minZ + maxZ) / 2 }, radius: Math.hypot(maxX - minX, maxY - minY, maxZ - minZ) / 2, items };
  });
}

export function chunkVisibleScalars(centreX: number, centreY: number, centreZ: number, radius: number, cameraX: number, cameraY: number, cameraZ: number, planes: Plane[], maxDistance: number, radiusPadding = 0) {
  const r = radius + radiusPadding;
  const dx = centreX - cameraX, dy = centreY - cameraY, dz = centreZ - cameraZ;
  if (Math.sqrt(dx * dx + dy * dy + dz * dz) > maxDistance + r) return false;
  for (let i = 0; i < planes.length; i++) {
    const p = planes[i];
    if (p.x * centreX + p.y * centreY + p.z * centreZ + p.constant < -r) return false;
  }
  return true;
}

export function chunkVisible(chunk: Pick<Chunk<unknown>, "centre" | "radius">, camera: Point3, planes: Plane[], maxDistance: number, radiusPadding = 0) {
  const c = chunk.centre;
  return chunkVisibleScalars(c.x, c.y, c.z, chunk.radius, camera.x, camera.y, camera.z, planes, maxDistance, radiusPadding);
}
