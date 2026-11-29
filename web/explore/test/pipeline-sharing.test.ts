import assert from "node:assert/strict";
import { test } from "node:test";
import { shareInstancedPipelines, sharesInstancedPipeline } from "../src/pipeline-sharing.ts";

test("instanced meshes with real matrix buffers use the shared attribute path", () => {
  const backend = { createNodeBuilder: () => ({ getUniformBufferLimit: () => 65536, getUniformFromNode: (_node: unknown, _type: string, _stage: string, name?: string | null) => name ?? null }) };
  shareInstancedPipelines({ backend });
  const full = { isInstancedMesh: true, instanceMatrix: { count: 40 } };
  const placeholder = { isInstancedMesh: true, instanceMatrix: { count: 1 } };
  assert.equal(backend.createNodeBuilder(full, null).getUniformBufferLimit(), 0);
  assert.equal(backend.createNodeBuilder(placeholder, null).getUniformBufferLimit(), 65536);
  assert.equal(backend.createNodeBuilder({ isMesh: true }, null).getUniformBufferLimit(), 65536);
  assert.equal(backend.createNodeBuilder(null, null).getUniformBufferLimit(), 65536);
  const array = new Float32Array(16);
  const pooled = backend.createNodeBuilder({ isInstancedMesh: true, instanceMatrix: { count: 1, array } }, null);
  assert.equal(pooled.getUniformFromNode({ isBufferNode: true, value: array }, "buffer", "vertex", null), "instanceMatrixPlaceholder");
  assert.equal(pooled.getUniformFromNode({ isBufferNode: true, value: new Float32Array(16) }, "buffer", "vertex", null), null);
  assert.equal(pooled.getUniformFromNode({ isBufferNode: true, value: array }, "buffer", "vertex", "custom"), "custom");
  assert.equal(sharesInstancedPipeline(full), true);
  assert.equal(sharesInstancedPipeline(placeholder), false);
  assert.throws(() => shareInstancedPipelines({ backend: {} }), /createNodeBuilder unavailable/);
});
