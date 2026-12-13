import assert from "node:assert/strict";
import { test } from "node:test";
import { PerspectiveCamera, Texture, Vector3, WebGPUCoordinateSystem, type WebGPURenderer } from "three/webgpu";
import { texture } from "three/tsl";
import { highSceneScale, temporalResolve } from "../src/temporal-resolve.ts";

test("native QHD stays native and the UHD grid visits every output pixel centre", () => {
  assert.equal(highSceneScale(1920, 1080), 1);
  assert.equal(highSceneScale(2560, 1440), 1);
  const width = 3840, height = 2160;
  const scale = highSceneScale(width, height);
  const renderer = {
    coordinateSystem: WebGPUCoordinateSystem,
    domElement: { width, height },
    initRenderTarget() {},
  } as unknown as WebGPURenderer;
  const camera = new PerspectiveCamera(57, width / height, 0.25, 10000);
  const reference = camera.clone();
  reference.coordinateSystem = WebGPUCoordinateSystem;
  reference.updateProjectionMatrix();
  const resolve = temporalResolve(renderer, camera, texture(new Texture()), texture(new Texture()));
  const samples = new Set<string>();
  for (let i = 0; i < 9; i++) {
    resolve.render(scale, () => {
      const p = new Vector3(0, 0, -1).project(camera);
      const x = Math.round(p.x * width * scale * 3);
      const y = Math.round(-p.y * height * scale * 3);
      samples.add(`${(x + 6) % 6},${(y + 6) % 6}`);
    });
    assert.ok(camera.projectionMatrix.equals(reference.projectionMatrix));
  }
  assert.equal(samples.size, 9);
  assert.throws(() => resolve.render(scale, () => { throw new Error("interrupted pass"); }), /interrupted/);
  assert.ok(camera.projectionMatrix.equals(reference.projectionMatrix));
  assert.ok(camera.projectionMatrixInverse.equals(reference.projectionMatrixInverse));
  resolve.dispose();
});
