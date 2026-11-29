import { DataTexture, FloatType, LinearFilter, RGBAFormat, Vector2, type Node } from "three/webgpu";
import { texture, uniform } from "three/tsl";
import { waterRowSampler, type WaterRegion } from "./hydrology.ts";
import type { Slice } from "./slice.ts";
import type { TerrainStream } from "./terrain-stream.ts";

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
  for (let j = 0; j < height; j++) {
    const z = b.minZ + j / (height - 1) * (b.maxZ - b.minZ);
    for (let i = 0; i < width; i++) {
      const x = b.minX + i / (width - 1) * (b.maxX - b.minX), at = j * width + i;
      const ground = terrain.fullHeightAt(x, z);
      if (ground === undefined) throw new Error("Oberflächendaten: Höhenkachel fehlt");
      data.set([ground, waterData[3 * at], Math.min(waterData[3 * at + 1], 10000), Math.min(waterData[3 * at + 2], 10000)], 4 * at);
    }
  }
  const map = new DataTexture(data, width, height, RGBAFormat, FloatType);
  map.minFilter = map.magFilter = LinearFilter;
  map.needsUpdate = true;
  const origin = uniform(new Vector2(b.minX, b.minZ)), size = uniform(new Vector2(b.maxX - b.minX, b.maxZ - b.minZ));
  const dimensions = uniform(new Vector2(width, height));
  return {
    map,
    paths: slice.paths ?? [],
    sample: (xz: Node<"vec2">) => texture(map, xz.sub(origin).div(size).mul(dimensions.sub(1)).add(0.5).div(dimensions)),
    origin, size,
  };
}
export type SurfaceData = Awaited<ReturnType<typeof surfaceData>>;
