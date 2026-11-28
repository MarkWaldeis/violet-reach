import assert from "node:assert/strict";
import { test } from "node:test";
import { PerspectiveCamera, Vector3 } from "three/webgpu";
import { chunkVisible } from "../src/instance-lod.ts";
import { HorizontalMirrorFrustum } from "../src/planar-mirror.ts";

function sphereAt(x: number, y: number, z: number, radius = 2) {
  return { centre: new Vector3(x, y, z), radius };
}

test("horizontal mirror camera mirrors position and vertical view direction", () => {
  const camera = new PerspectiveCamera(57, 16 / 9, 0.25, 1000);
  camera.position.set(500, 195, 1500);
  camera.lookAt(520, 180, 1600);
  camera.updateMatrixWorld(true);
  const before = camera.getWorldDirection(new Vector3());

  const mirror = new HorizontalMirrorFrustum();
  mirror.update(camera, 180.03);
  const mirrored = mirror.camera.getWorldDirection(new Vector3());

  assert.equal(mirror.camera.position.x, camera.position.x);
  assert.equal(mirror.camera.position.z, camera.position.z);
  assert.ok(Math.abs(mirror.camera.position.y - (2 * 180.03 - 195)) < 1e-6);
  assert.ok(Math.abs(mirrored.x - before.x) < 1e-6, "horizontale Blickrichtung bleibt erhalten");
  assert.ok(Math.abs(mirrored.z - before.z) < 1e-6);
  assert.ok(Math.abs(mirrored.y + before.y) < 1e-6, "vertikale Blickrichtung ist gespiegelt");
});

test("mirror frustum accepts reflected forward space and rejects lateral invisible geometry", () => {
  const camera = new PerspectiveCamera(57, 16 / 9, 0.25, 1000);
  camera.position.set(500, 190, 1500);
  camera.lookAt(500, 180, 1600);
  camera.updateMatrixWorld(true);
  const mirror = new HorizontalMirrorFrustum();
  const view = mirror.update(camera, 180.03);
  const forward = mirror.camera.getWorldDirection(new Vector3());
  const reflectedForward = mirror.camera.position.clone().add(forward.multiplyScalar(80));

  assert.equal(chunkVisible(sphereAt(reflectedForward.x, reflectedForward.y, reflectedForward.z, 5), camera.position, view.planes, Infinity), true, "Spiegelraum vor der virtuellen Kamera bleibt sichtbar");
  assert.equal(chunkVisible(sphereAt(reflectedForward.x + 500, reflectedForward.y, reflectedForward.z, 5), camera.position, view.planes, Infinity), false, "weit laterale Geometrie wird verworfen");
});

test("mirror frustum test can use conservative radius padding", () => {
  const camera = { x: 0, y: 0, z: 0 };
  const planes = [{ x: 1, y: 0, z: 0, constant: 0 }];
  const sphere = { centre: { x: -2.1, y: 0, z: 0 }, radius: 2 };
  assert.equal(chunkVisible(sphere, camera, planes, Infinity), false);
  assert.equal(chunkVisible(sphere, camera, planes, Infinity, 0.25), true, "Padding kompensiert verzerrte Reflexions-Silhouetten");
});
