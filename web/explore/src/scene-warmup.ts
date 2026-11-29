import type { Camera, InstancedMesh, Mesh, Object3D, Scene, WebGPURenderer } from "three/webgpu";

type SavedNodeState = { node: Object3D; visible: boolean; culled: boolean; count?: number };

function overrideForWarmup(root: Object3D) {
  const saved: SavedNodeState[] = [];
  root.traverse((node) => {
    const instanced = (node as InstancedMesh).isInstancedMesh;
    saved.push({ node, visible: node.visible, culled: node.frustumCulled, count: instanced ? (node as InstancedMesh).count : undefined });
    node.visible = true;
    if ((node as Mesh).isMesh) node.frustumCulled = false;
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

export async function warmScene(
  renderer: Pick<WebGPURenderer, "compileAsync" | "render">,
  scene: Scene,
  camera: Camera,
  extraPass?: () => void,
) {
  const saved = overrideForWarmup(scene);
  try {
    await renderer.compileAsync(scene, camera);
    renderer.render(scene, camera);
    extraPass?.();
  } finally {
    restoreWarmup(saved);
  }
}

/** Serially precompiles newly loaded subtrees while asset/data loading continues on the main thread. */
export function warmQueue(
  renderer: Pick<WebGPURenderer, "compileAsync">,
  scene: Scene,
  camera: Camera,
  onCompiled?: (name: string, ms: number) => void,
) {
  const warmCamera = camera.clone();
  warmCamera.position.set(500, 260, 1500);
  warmCamera.lookAt(900, 180, 1900);
  warmCamera.updateMatrixWorld(true);
  let chain: Promise<void> = Promise.resolve();
  let failure: unknown;
  const compile = async (object: Object3D, name: string) => {
    const saved = overrideForWarmup(object);
    const start = performance.now();
    try {
      await renderer.compileAsync(object, warmCamera, scene);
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
