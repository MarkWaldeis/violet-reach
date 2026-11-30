import { DataTexture, FloatType, LinearFilter, RGBAFormat, Vector2, type Node } from "three/webgpu";
import { texture, uniform } from "three/tsl";
import { waterRowSampler, type WaterRegion } from "./hydrology.ts";
import type { Slice } from "./slice.ts";
import type { TerrainStream } from "./terrain-stream.ts";

/**
 * Water-only heightfield dequantisation. The terrain tiles are uint16; over the full 1.6 km height
 * range one least-significant bit is ~2.5 cm. That is small for rock and grass, but it is several
 * percent of the first optical metre of water and therefore posters the lake shelf into contour
 * terraces. A small symmetric binomial filter removes those encode steps without moving a linear
 * shore slope; it is applied only to a copy consumed by the water shader, never to terrain shading.
 */
export const WATER_SURFACE_HEIGHT_SMOOTHING = Object.freeze({
  centreWeight: 0.40,
  orthogonalWeight: 0.12,
  diagonalWeight: 0.03,
  fullDepthM: 2.5,
  fadeEndDepthM: 6.0,
});

const clamp01 = (v: number) => Math.min(1, Math.max(0, v));
const smoothstep01 = (low: number, high: number, v: number) => {
  const t = clamp01((v - low) / (high - low));
  return t * t * (3 - 2 * t);
};

/**
 * CPU mirror used both for the production texture bake and tests. `waterHeights` confines the
 * filter to actual/near water; dry bank heights remain bit-identical so the shoreline cannot creep.
 */
export function smoothWaterHeightSamples(
  heights: Float32Array,
  waterHeights: Float64Array,
  width: number,
  height: number,
  tuning = WATER_SURFACE_HEIGHT_SMOOTHING,
): Float32Array {
  if (heights.length !== width * height || waterHeights.length !== width * height) {
    throw new Error("smoothWaterHeightSamples: Arraygrößen passen nicht zum Surface-Gitter");
  }
  const kernelWeight = tuning.centreWeight + 4 * tuning.orthogonalWeight + 4 * tuning.diagonalWeight;
  if (Math.abs(kernelWeight - 1) > 1e-6) throw new Error("smoothWaterHeightSamples: Kernel muss auf 1 normiert sein");
  const out = new Float32Array(heights);
  const at = (x: number, z: number) => heights[Math.min(height - 1, Math.max(0, z)) * width + Math.min(width - 1, Math.max(0, x))];
  for (let z = 0; z < height; z++) {
    for (let x = 0; x < width; x++) {
      const index = z * width + x;
      const depth = waterHeights[index] - heights[index];
      const waterWeight = clamp01(depth / 0.02) * (1 - smoothstep01(tuning.fullDepthM, tuning.fadeEndDepthM, depth));
      if (waterWeight <= 0) continue;
      let filtered = at(x, z) * tuning.centreWeight;
      filtered += (at(x - 1, z) + at(x + 1, z) + at(x, z - 1) + at(x, z + 1)) * tuning.orthogonalWeight;
      filtered += (at(x - 1, z - 1) + at(x + 1, z - 1) + at(x - 1, z + 1) + at(x + 1, z + 1)) * tuning.diagonalWeight;
      out[index] = heights[index] + (filtered - heights[index]) * waterWeight;
    }
  }
  return out;
}

export async function surfaceData(region: WaterRegion, slice: Slice, terrain: TerrainStream, preload?: Promise<void>) {
  const b = region.bounds;
  const heightsReady = preload ?? terrain.preloadHeights(b);
  heightsReady.catch(() => {});
  const width = Math.ceil((b.maxX - b.minX) / 4) + 1, height = Math.ceil((b.maxZ - b.minZ) / 4) + 1;
  const data = new Float32Array(width * height * 4);
  const waterData = new Float64Array(width * height * 3);
  const sampler = waterRowSampler(region);
  for (let j = 0; j < height; j++) {
    const z = b.minZ + j / (height - 1) * (b.maxZ - b.minZ);
    const sampleRow = sampler.row(z);
    for (let i = 0; i < width; i++) {
      const x = b.minX + i / (width - 1) * (b.maxX - b.minX);
      const water = sampleRow(x), at = 3 * (j * width + i);
      waterData[at] = water.height;
      waterData[at + 1] = water.distance;
      waterData[at + 2] = water.lakeDistance;
    }
  }
  await heightsReady;
  const groundHeights = new Float32Array(width * height);
  const waterPlaneHeights = new Float64Array(width * height);
  for (let j = 0; j < height; j++) {
    const z = b.minZ + j / (height - 1) * (b.maxZ - b.minZ);
    for (let i = 0; i < width; i++) {
      const x = b.minX + i / (width - 1) * (b.maxX - b.minX), at = j * width + i;
      const ground = terrain.fullHeightAt(x, z);
      if (ground === undefined) throw new Error("Oberflächendaten: Höhenkachel fehlt");
      groundHeights[at] = ground;
      waterPlaneHeights[at] = waterData[3 * at];
      data.set([ground, waterData[3 * at], Math.min(waterData[3 * at + 1], 10000), Math.min(waterData[3 * at + 2], 10000)], 4 * at);
    }
  }
  const waterDataSmoothed = new Float32Array(data);
  const smoothedHeights = smoothWaterHeightSamples(groundHeights, waterPlaneHeights, width, height);
  for (let at = 0; at < width * height; at++) waterDataSmoothed[4 * at] = smoothedHeights[at];
  const makeMap = (bytes: Float32Array) => {
    const map = new DataTexture(bytes, width, height, RGBAFormat, FloatType);
    map.minFilter = map.magFilter = LinearFilter;
    map.needsUpdate = true;
    return map;
  };
  const map = makeMap(data);
  const waterMap = makeMap(waterDataSmoothed);
  const origin = uniform(new Vector2(b.minX, b.minZ)), size = uniform(new Vector2(b.maxX - b.minX, b.maxZ - b.minZ));
  const dimensions = uniform(new Vector2(width, height));
  const uvFor = (xz: Node<"vec2">) => xz.sub(origin).div(size).mul(dimensions.sub(1)).add(0.5).div(dimensions);
  return {
    map,
    waterMap,
    paths: slice.paths ?? [],
    sample: (xz: Node<"vec2">) => texture(map, uvFor(xz)),
    sampleWater: (xz: Node<"vec2">) => texture(waterMap, uvFor(xz)),
    origin, size,
  };
}
export type SurfaceData = Awaited<ReturnType<typeof surfaceData>>;
