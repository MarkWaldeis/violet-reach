import assert from "node:assert/strict";
import test from "node:test";
import { BoxGeometry, Group, InstancedMesh, Mesh, MeshBasicMaterial, PerspectiveCamera, Scene } from "three/webgpu";
import { warmQueue, warmScene } from "../src/scene-warmup.ts";

test("startup compiles hidden and zero-count LODs, then restores culling, visibility and counts", async () => {
  const scene = new Scene(), group = new Group(), mesh = new InstancedMesh(new BoxGeometry(), new MeshBasicMaterial(), 10);
  scene.add(group);
  group.add(mesh);
  group.visible = mesh.visible = false;
  mesh.count = 0;
  let rendered = false;
  const renderer = { render() { rendered = true; assert.equal(mesh.count, 1); }, async compileAsync() {
    assert.equal(group.visible, true);
    assert.equal(mesh.visible, true);
    assert.equal(mesh.frustumCulled, false);
    assert.equal(mesh.count, 1);
  } };
  await warmScene(renderer, scene, new PerspectiveCamera());
  assert.equal(rendered, true);
  assert.equal(group.visible, false);
  assert.equal(mesh.visible, false);
  assert.equal(mesh.frustumCulled, true);
  assert.equal(mesh.count, 0);
  await assert.rejects(warmScene({ render() {}, async compileAsync() { throw Error("compile failed"); } }, scene, new PerspectiveCamera()), /compile failed/);
  assert.equal(group.visible, false);
  assert.equal(mesh.visible, false);
  assert.equal(mesh.count, 0);
  mesh.geometry.dispose();
  mesh.material.dispose();
});

test("an empty scene still completes startup compilation", async () => {
  let called = 0;
  await warmScene({ render() {}, async compileAsync() { called++; } }, new Scene(), new PerspectiveCamera());
  assert.equal(called, 1);
});


test("warm queue compiles subtrees serially against the scene, then restores state and rethrows failures", async () => {
  const scene = new Scene();
  const first = new InstancedMesh(new BoxGeometry(), new MeshBasicMaterial(), 4);
  const second = new Mesh(new BoxGeometry(), new MeshBasicMaterial());
  first.count = 0;
  first.visible = false;
  scene.add(first, second);
  const calls: Array<{ object: unknown; target: unknown; count?: number; visible: boolean; culled: boolean }> = [];
  let active = 0;
  const renderer = { async compileAsync(object: unknown, camera: unknown, target: unknown) {
    active++;
    assert.equal(active, 1);
    const node = object as InstancedMesh;
    calls.push({ object, target, count: node.isInstancedMesh ? node.count : undefined, visible: node.visible, culled: node.frustumCulled });
    await new Promise((resolve) => setTimeout(resolve, 1));
    active--;
    if (object === second) throw new Error("second failed");
  } };
  const queue = warmQueue(renderer, scene, new PerspectiveCamera());
  queue.add(first);
  queue.add(second);
  await assert.rejects(queue.idle(), /second failed/);
  assert.deepEqual(calls, [
    { object: first, target: scene, count: 1, visible: true, culled: false },
    { object: second, target: scene, count: undefined, visible: true, culled: false },
  ]);
  assert.equal(first.count, 0);
  assert.equal(first.visible, false);
  assert.equal(first.frustumCulled, true);
  first.geometry.dispose(); first.material.dispose();
  second.geometry.dispose(); second.material.dispose();
});

test("warmup compiles every InstancedMesh separately even when material and geometry layout match", async () => {
  const scene = new Scene(), material = new MeshBasicMaterial();
  const lod1 = new InstancedMesh(new BoxGeometry(), material, 4), lod2 = new InstancedMesh(new BoxGeometry(), material, 4);
  const plainA = new Mesh(new BoxGeometry(), material), plainB = new Mesh(new BoxGeometry(), material);
  lod1.count = lod2.count = 0;
  scene.add(lod1, lod2, plainA, plainB);
  const seen: string[] = [];
  await warmScene({ render() {}, async compileAsync() {
    for (const [name, node] of [["lod1", lod1], ["lod2", lod2], ["plainA", plainA], ["plainB", plainB]] as const) if (node.visible) seen.push(name);
  } }, scene, new PerspectiveCamera());
  assert.deepEqual(seen, ["lod1", "lod2", "plainA"]);
  for (const node of [lod1, lod2, plainA, plainB]) { assert.equal(node.visible, true); node.geometry.dispose(); }
  material.dispose();
});

test("warmupUnique compiles same-material plain meshes separately when their render wrappers differ", async () => {
  const scene = new Scene(), material = new MeshBasicMaterial();
  const flameA = new Mesh(new BoxGeometry(), material), flameB = new Mesh(new BoxGeometry(), material);
  flameA.userData.warmupUnique = flameB.userData.warmupUnique = true;
  scene.add(flameA, flameB);
  const seen: string[] = [];
  await warmScene({ render() {}, async compileAsync() {
    for (const [name, node] of [["flameA", flameA], ["flameB", flameB]] as const) if (node.visible) seen.push(name);
  } }, scene, new PerspectiveCamera());
  assert.deepEqual(seen, ["flameA", "flameB"]);
  for (const node of [flameA, flameB]) { assert.equal(node.visible, true); node.geometry.dispose(); }
  material.dispose();
});
