import { Frustum, Matrix4, PerspectiveCamera, Vector3 } from "three/webgpu";

export interface MirrorPlane { x: number; y: number; z: number; constant: number }
export interface HorizontalMirrorView { planes: MirrorPlane[] }

/**
 * Conservative CPU mirror-frustum for a horizontal planar water reflection.
 * The actual reflector still uses its exact oblique projection; omitting that clip plane here
 * only makes the CPU test slightly larger, never smaller, while preserving the important lateral
 * visibility test for reflection-only proxy packing.
 */
export class HorizontalMirrorFrustum implements HorizontalMirrorView {
  readonly camera = new PerspectiveCamera();
  readonly frustum = new Frustum();
  planes: MirrorPlane[] = [];
  #projection = new Matrix4();
  #forward = new Vector3();
  #up = new Vector3();
  #target = new Vector3();

  update(camera: PerspectiveCamera, planeY: number): HorizontalMirrorView {
    if (!Number.isFinite(planeY)) throw new Error("Invalid horizontal mirror plane");
    camera.updateMatrixWorld();
    this.camera.coordinateSystem = camera.coordinateSystem;
    this.camera.position.set(camera.position.x, 2 * planeY - camera.position.y, camera.position.z);
    camera.getWorldDirection(this.#forward);
    this.#forward.y *= -1;
    this.#up.set(0, 1, 0).applyQuaternion(camera.quaternion);
    this.#up.y *= -1;
    this.camera.up.copy(this.#up);
    this.#target.copy(this.camera.position).add(this.#forward);
    this.camera.lookAt(this.#target);
    this.camera.near = camera.near;
    this.camera.far = camera.far;
    this.camera.projectionMatrix.copy(camera.projectionMatrix);
    this.camera.updateMatrixWorld(true);
    this.#projection.multiplyMatrices(this.camera.projectionMatrix, this.camera.matrixWorldInverse);
    this.frustum.setFromProjectionMatrix(this.#projection, camera.coordinateSystem);
    while (this.planes.length < this.frustum.planes.length) this.planes.push({ x: 0, y: 0, z: 0, constant: 0 });
    this.frustum.planes.forEach((plane, index) => {
      const out = this.planes[index];
      out.x = plane.normal.x;
      out.y = plane.normal.y;
      out.z = plane.normal.z;
      out.constant = plane.constant;
    });
    return this;
  }
}
