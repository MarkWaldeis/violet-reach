import type { TerrainArrays, TerrainBuildRequest, TerrainMeshBuilder } from "./terrain-arrays.ts";

interface QueuedBuild {
  request: TerrainBuildRequest;
  resolve: (arrays: TerrainArrays) => void;
  reject: (error: Error) => void;
}

/**
 * Main-thread proxy for terrain-worker.ts. Only one request is outstanding so later,
 * higher-priority tile/LOD switches can jump ahead of queued background prewarm work.
 */
export class WorkerTerrainMeshBuilder implements TerrainMeshBuilder {
  #worker: Worker;
  #next = new Map<number, QueuedBuild>();
  #queue: QueuedBuild[] = [];
  #running?: QueuedBuild;

  constructor(worker = new Worker(new URL("./terrain-worker.ts", import.meta.url), { type: "module" })) {
    this.#worker = worker;
    this.#worker.addEventListener("message", (event: MessageEvent) => {
      const message = event.data as { type: string; id: number; arrays?: TerrainArrays; error?: string };
      const build = this.#next.get(message.id) ?? this.#running;
      if (!build || build.request.id !== message.id) return;
      this.#next.delete(message.id);
      if (this.#running === build) this.#running = undefined;
      if (message.type === "result" && message.arrays) build.resolve(message.arrays);
      else build.reject(new Error(message.error ?? "Gelände-Worker fehlgeschlagen"));
      this.#pump();
    });
    this.#worker.addEventListener("error", (event) => {
      if (!this.#running) return;
      const build = this.#running;
      this.#running = undefined;
      this.#next.delete(build.request.id);
      build.reject(new Error(event.message || "Gelände-Worker fehlgeschlagen"));
      this.#pump();
    });
  }

  build(request: TerrainBuildRequest): Promise<TerrainArrays> {
    return new Promise((resolve, reject) => {
      const heights = request.heights.slice();
      const build: QueuedBuild = { request: { ...request, heights }, resolve, reject };
      this.#next.set(request.id, build);
      this.#queue.push(build);
      this.#pump();
    });
  }

  prioritize(id: number, priority: number): void {
    const build = this.#next.get(id);
    if (!build || build === this.#running) return;
    build.request.priority = Math.max(build.request.priority ?? 0, priority);
  }

  forget(tileKey: string): void {
    for (let i = this.#queue.length - 1; i >= 0; i--) {
      const build = this.#queue[i];
      if (`${build.request.coords.x}_${build.request.coords.z}` !== tileKey) continue;
      this.#queue.splice(i, 1);
      this.#next.delete(build.request.id);
      build.reject(new Error(`Geländekachel ${tileKey} wurde verworfen`));
    }
    this.#worker.postMessage({ type: "forget", key: tileKey });
  }

  dispose() {
    this.#worker.terminate();
    for (const build of [this.#running, ...this.#queue]) {
      if (!build) continue;
      this.#next.delete(build.request.id);
      build.reject(new Error("Gelände-Worker wurde beendet"));
    }
    this.#queue.length = 0;
    this.#running = undefined;
  }

  #pump() {
    if (this.#running) return;
    this.#queue.sort((a, b) => (b.request.priority ?? 0) - (a.request.priority ?? 0) || a.request.id - b.request.id);
    const build = this.#queue.shift();
    if (!build) return;
    this.#running = build;
    this.#worker.postMessage({ type: "build", ...build.request }, [build.request.heights.buffer]);
  }
}
