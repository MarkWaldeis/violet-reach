import * as THREE from "three/webgpu";
import { attribute, texture, uniform, uv, vec2, vec3, exp } from "three/tsl";

const { smoothstep } = THREE.MathUtils;
const WAKE_SAMPLES = 48;
const WAKE_LIFE = 0.29;

function buffer(count: number, size: number) {
  return new THREE.BufferAttribute(new Float32Array(count * size), size).setUsage(THREE.DynamicDrawUsage);
}

/** Sample the actual path through the air, rather than stretching sprites behind the current heading. */
export class Vortex {
  private readonly phase = uniform(0);
  private readonly live = new THREE.MeshBasicNodeMaterial({
    transparent: true, side: THREE.DoubleSide, depthWrite: false, fog: false, blending: THREE.AdditiveBlending,
  });
  private readonly points = Array.from({ length: WAKE_SAMPLES }, () => ({
    origin: new THREE.Vector3(), direction: new THREE.Vector3(), center: new THREE.Vector3(), born: -1, power: 0,
  }));
  private readonly tangent = new THREE.Vector3();
  private readonly sight = new THREE.Vector3();
  private readonly span = new THREE.Vector3();
  private readonly position = buffer(WAKE_SAMPLES * 2, 3);
  private readonly uv = buffer(WAKE_SAMPLES * 2, 2);
  private readonly alpha = buffer(WAKE_SAMPLES * 2, 1);
  private cursor = 0;
  private last = -1;
  private lastEmission = -1;
  readonly mesh: THREE.Mesh;

  constructor(flow: THREE.Texture) {
    const geometry = new THREE.BufferGeometry();
    const indices = [];
    for (let i = 0; i < (WAKE_SAMPLES - 1) * 2; i += 2) indices.push(i, i + 1, i + 2, i + 1, i + 3, i + 2);
    geometry.setIndex(indices);
    geometry.setAttribute("position", this.position);
    geometry.setAttribute("uv", this.uv);
    geometry.setAttribute("strength", this.alpha);
    const grain = texture(flow, vec2(uv().x.mul(0.14), uv().y.mul(0.43).sub(this.phase))).r;
    const x = uv().x.add(grain.sub(0.5).mul(0.14));
    this.live.colorNode = vec3(0.66, 0.9, 1.65);
    this.live.opacityNode = exp(x.mul(x).mul(-5.1)).mul(grain.mul(0.86).add(0.21)).mul(attribute("strength", "float"));
    this.live.forceSinglePass = true;
    this.mesh = new THREE.Mesh(geometry, this.live);
    this.mesh.name = "vfx_wake";
    this.mesh.userData.warmupUnique = true;
    this.mesh.renderOrder = 30;
    this.mesh.frustumCulled = false;
    this.mesh.visible = false;
  }

  update(socket: THREE.Object3D, side: number, time: number, strength: number, eye: THREE.Vector3) {
    if (strength > 0.001) this.lastEmission = time;
    if (time - this.lastEmission > WAKE_LIFE) {
      this.mesh.visible = false;
      return;
    }
    const points = this.points;
    if (time - this.last >= 1 / 80) {
      this.cursor = (this.cursor + 1) % points.length;
      this.last = time;
    }
    const head = points[this.cursor];
    head.origin.set(0.018, 0.056 * side, -0.19).applyMatrix4(socket.matrixWorld);
    head.direction.set(0, 0, -1).transformDirection(socket.matrixWorld);
    head.born = time;
    head.power = strength;
    let n = 0;
    for (; n < points.length; n++) {
      const point = points[(this.cursor - n + points.length) % points.length];
      const t = (time - point.born) / WAKE_LIFE;
      if (t > 1) break;
      // The hot wake first moves with the jet, then slows in the surrounding air.
      point.center.copy(point.origin).addScaledVector(point.direction, 2.55 * (1 - Math.exp(-9 * t)));
      point.center.y += t * t * 0.24 + Math.sin(point.born * 23 + side) * t * 0.052;
    }
    let visible = false;
    for (let k = 0; k < n; k++) {
      const index = (this.cursor - k + points.length) % points.length;
      const point = points[index];
      const t = (time - point.born) / WAKE_LIFE;
      const c = point.center;
      // Face each ribbon section to the eye, and dissolve tangent-on views before they fold.
      const next = k + 1 < n ? points[(index - 1 + points.length) % points.length] : point;
      const previous = k ? points[(index + 1) % points.length] : head;
      this.tangent.subVectors(next.center, previous.center).normalize();
      this.sight.subVectors(eye, c);
      const distance = this.sight.length();
      const s = this.span.crossVectors(this.sight.normalize(), this.tangent);
      const fade = smoothstep(s.lengthSq(), 0.002, 0.044) * smoothstep(distance, 2, 5);
      s.normalize();
      const width = 0.083 + t * 0.51;
      const alpha = point.power * fade * smoothstep(t, 0, 0.095) * (1 - smoothstep(t, 0.13, 1));
      if (alpha > 0.003) visible = true;
      for (let i = 0; i < 2; i++) {
        const j = k * 2 + i;
        const w = i === 0 ? -width : width;
        this.position.setXYZ(j, c.x + s.x * w, c.y + s.y * w, c.z + s.z * w);
        this.uv.setXY(j, i === 0 ? -1 : 1, t);
        this.alpha.setX(j, alpha);
      }
    }
    this.mesh.visible = visible;
    if (!visible) return;
    this.phase.value = time * 0.55;
    this.mesh.geometry.setDrawRange(0, (n - 1) * 6);
    this.position.needsUpdate = this.uv.needsUpdate = this.alpha.needsUpdate = true;
  }

  reset() {
    for (const p of this.points) p.born = -1;
    this.last = this.lastEmission = -1;
    this.mesh.visible = false;
  }

  dispose() {
    this.mesh.geometry.dispose();
    this.live.dispose();
  }
}
