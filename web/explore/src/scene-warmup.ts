import type { Camera, InstancedMesh, Mesh, Object3D, Scene, WebGPURenderer } from "three/webgpu";

type SavedNodeState = { node: Object3D; visible: boolean; culled: boolean; count?: number };
type CompileRenderer = Pick<WebGPURenderer, "compileAsync" | "render"> & { _renderTarget?: unknown };

function warmupGeometryKey(mesh: Mesh) {
  const geometry = mesh.geometry;
  const attributes = Object.keys(geometry.attributes).sort().map((name) => {
    const attribute = geometry.attributes[name];
    return `${name}:${attribute.itemSize}:${attribute.normalized ? 1 : 0}:${attribute.array?.constructor?.name ?? "none"}`;
  }).join(",");
  const morphs = Object.keys(geometry.morphAttributes).sort().join(",");
  return `${attributes}|${morphs}|${geometry.morphTargetsRelative ? 1 : 0}|${(mesh as unknown as { isSkinnedMesh?: boolean }).isSkinnedMesh ? 1 : 0}|${(mesh as InstancedMesh).isInstancedMesh ? 1 : 0}`;
}

function overrideForWarmup(root: Object3D) {
  const saved: SavedNodeState[] = [];
  const compiled = new Set<string>();
  root.traverse((node) => {
    if (node.userData.skipWarmup) return;
    const mesh = node as Mesh;
    const instanced = (node as InstancedMesh).isInstancedMesh;
    const state = { node, visible: node.visible, culled: node.frustumCulled, count: instanced ? (node as InstancedMesh).count : undefined };
    saved.push(state);
    if (mesh.isMesh) {
      const material = Array.isArray(mesh.material) ? mesh.material.map((m) => m.uuid).join("+") : mesh.material?.uuid ?? "none";
      // three includes object.uuid in the node cache key of every InstancedMesh, so each one needs its
      // own build; deduplicating them left LOD1/LOD2 parts to build on first sight in flight.
      const key = `${material}|${warmupGeometryKey(mesh)}${instanced || node.userData.warmupUnique ? `|${node.uuid}` : ""}`;
      if (compiled.has(key)) {
        node.visible = false;
        return;
      }
      compiled.add(key);
    }
    node.visible = true;
    if (mesh.isMesh) node.frustumCulled = false;
    if (instanced) (node as InstancedMesh).count = Math.max(1, (node as InstancedMesh).count);
  });
  return saved;
}

function restoreWarmup(saved: SavedNodeState[]) {
  for (const { node, visible, culled, count } of saved) {
    node.visible = visible;
    node.frustumCulled = culled;
    if (count !== undefined) (node as InstancedMesh).count = count;
  }
}

async function compileWithTarget(renderer: CompileRenderer, object: Object3D, camera: Camera, scene: Scene | undefined, renderTarget: unknown) {
  if (!renderTarget) return renderer.compileAsync(object, camera, scene);
  const previous = renderer._renderTarget;
  renderer._renderTarget = renderTarget;
  try {
    return await renderer.compileAsync(object, camera, scene);
  } finally {
    renderer._renderTarget = previous;
  }
}

export interface WarmupOptions {
  /** HDR scene-pass target used by post-processing; compiling against it avoids a second MSAA pipeline variant. */
  renderTarget?: unknown;
  /** True when the real post.render() path is warmed by extraPass; skips the obsolete direct canvas compile/render. */
  skipDirectRender?: boolean;
}

export async function warmScene(
  renderer: CompileRenderer,
  scene: Scene,
  camera: Camera,
  extraPass?: () => void,
  options: WarmupOptions = {},
) {
  const saved = overrideForWarmup(scene);
  try {
    if (!options.skipDirectRender) {
      await compileWithTarget(renderer, scene, camera, undefined, options.renderTarget);
      renderer.render(scene, camera);
    }
    extraPass?.();
  } finally {
    restoreWarmup(saved);
  }
}

/** Compiles exactly one render layer against a specific render target without drawing it. */
export async function compileSceneLayerTarget(
  renderer: CompileRenderer,
  scene: Scene,
  camera: Camera,
  renderTarget: unknown,
  layer: number,
) {
  const targetCamera = camera.clone();
  targetCamera.layers.set(layer);
  targetCamera.updateMatrixWorld(true);
  const saved = overrideForWarmup(scene);
  const previous = renderer._renderTarget;
  renderer._renderTarget = renderTarget;
  try {
    // Pipelines alone are not enough here: reflection-only terrain/proxy geometry is otherwise
    // uploaded on its first visible mirrored draw, which produces the long flight-frame stalls.
    await renderer.compileAsync(scene, targetCamera, undefined);
    renderer.render(scene, targetCamera);
  } finally {
    renderer._renderTarget = previous;
    restoreWarmup(saved);
  }
}

/** Serially precompiles newly loaded subtrees while asset/data loading continues on the main thread. */
export function warmQueue(
  renderer: Pick<WebGPURenderer, "compileAsync">,
  scene: Scene,
  camera: Camera,
  onCompiled?: (name: string, ms: number) => void,
  options: WarmupOptions = {},
) {
  const compileRenderer = renderer as CompileRenderer;
  const warmCamera = camera.clone();
  warmCamera.layers.enableAll();
  warmCamera.position.set(500, 260, 1500);
  warmCamera.lookAt(900, 180, 1900);
  warmCamera.updateMatrixWorld(true);
  let chain: Promise<void> = Promise.resolve();
  let failure: unknown;
  const compile = async (object: Object3D, name: string) => {
    const saved = overrideForWarmup(object);
    const start = performance.now();
    try {
      await compileWithTarget(compileRenderer, object, warmCamera, scene, options.renderTarget);
    } finally {
      restoreWarmup(saved);
    }
    onCompiled?.(name, Math.round(performance.now() - start));
  };
  return {
    add(object: Object3D, name = object.name || object.type) {
      chain = chain.then(() => compile(object, name)).catch((error) => { failure ??= error; });
    },
    async idle() {
      await chain;
      if (failure) throw failure;
    },
  };
}
