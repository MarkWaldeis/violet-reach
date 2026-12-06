import { buildTerrainArrays } from "./terrain-mesh-core.ts";
import { buildRtinTerrainArrays, rtinErrors } from "./terrain-rtin-core.ts";
import type { TerrainBuildRequest } from "./terrain-arrays.ts";

interface BuildMessage extends TerrainBuildRequest { type: "build" }
interface ForgetMessage { type: "forget"; key: string }

const ERROR_CACHE_LIMIT = 64;
const errorCache = new Map<string, Float32Array>();

function rememberErrorCache(key: string, errors: Float32Array) {
  errorCache.delete(key);
  errorCache.set(key, errors);
  while (errorCache.size > ERROR_CACHE_LIMIT) {
    const oldest = errorCache.keys().next().value;
    if (oldest === undefined) break;
    errorCache.delete(oldest);
  }
}

function build(request: BuildMessage) {
  if (request.kind === "grid") return buildTerrainArrays(request.manifest, request.coords, request.heights, request.lod);
  const key = `${request.coords.x}_${request.coords.z}`;
  let errors = errorCache.get(key);
  if (!errors) {
    errors = rtinErrors(request.heights, request.manifest.samples);
    rememberErrorCache(key, errors);
  } else {
    rememberErrorCache(key, errors);
  }
  return buildRtinTerrainArrays(request.manifest, request.coords, request.heights, request.tolerance ?? 0, errors, request.lod);
}

self.addEventListener("message", (event: MessageEvent<BuildMessage | ForgetMessage>) => {
  const message = event.data;
  if (message.type === "forget") {
    errorCache.delete(message.key);
    return;
  }
  try {
    const arrays = build(message);
    const response = { type: "result" as const, id: message.id, arrays };
    (self as unknown as Worker).postMessage(response, [
      arrays.positions.buffer,
      arrays.normals.buffer,
      arrays.index.buffer,
    ]);
  } catch (error) {
    (self as unknown as Worker).postMessage({
      type: "error" as const,
      id: message.id,
      error: error instanceof Error ? error.message : String(error),
    });
  }
});
