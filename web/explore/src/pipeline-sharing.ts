// three r186 packs small instanceMatrix arrays into uniform buffers named per node (`NodeBuffer_<id>`),
// giving every InstancedMesh a distinct vertex shader and GPU pipeline (and defeating Chrome's
// persistent shader cache, because node ids differ between page loads). A zero uniform-buffer
// limit selects the instanced-attribute path, whose shader text is shared across batches.
// Meshes with a one-matrix placeholder buffer (grass slots, landmark effects: they position via
// positionNode and draw more instances than the buffer holds) must keep the uniform path, since a
// vertex buffer smaller than the instance range fails WebGPU validation and voids the whole frame.
// Their placeholder uniform buffer gets a fixed WGSL name instead of the per-node id, so pooled
// slots share one program and stay cacheable across page loads.

interface InstancedLike { isInstancedMesh?: boolean; instanceMatrix?: { count: number } }
interface BuilderLike {
  getUniformBufferLimit(): number;
  getUniformFromNode(node: unknown, type: string, shaderStage: string, name?: string | null): unknown;
}
interface BackendLike { createNodeBuilder(object: unknown, renderer: unknown): BuilderLike }

export function sharesInstancedPipeline(object: unknown): boolean {
  const mesh = object as InstancedLike | null;
  return !!mesh?.isInstancedMesh && (mesh.instanceMatrix?.count ?? 0) > 1;
}

export function shareInstancedPipelines(renderer: { backend: unknown }) {
  const backend = renderer.backend as Partial<BackendLike>;
  if (typeof backend.createNodeBuilder !== "function") throw new Error("Renderer backend createNodeBuilder unavailable");
  const create = backend.createNodeBuilder.bind(backend);
  backend.createNodeBuilder = (object, owner) => {
    const builder = create(object, owner);
    const mesh = object as InstancedLike & { instanceMatrix?: { array?: unknown } } | null;
    if (sharesInstancedPipeline(object)) builder.getUniformBufferLimit = () => 0;
    else if (mesh?.isInstancedMesh && mesh.instanceMatrix?.array) {
      const placeholder = mesh.instanceMatrix.array;
      const getUniform = builder.getUniformFromNode.bind(builder);
      builder.getUniformFromNode = (node, type, shaderStage, name) => {
        const own = (node as { isBufferNode?: boolean; value?: unknown }).isBufferNode && (node as { value?: unknown }).value === placeholder;
        return getUniform(node, type, shaderStage, name || (own ? "instanceMatrixPlaceholder" : name));
      };
    }
    return builder;
  };
}
