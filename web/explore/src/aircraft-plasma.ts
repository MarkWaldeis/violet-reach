import {
  BufferGeometry, Group, InstancedMesh, Mesh, MeshBasicNodeMaterial, MeshStandardMaterial,
  NoColorSpace, RepeatWrapping, Texture, Vector3, type Object3D,
} from "three/webgpu";
import {
  Fn, Loop, abs, cameraPosition, cos, dot, exp, float, length, mix, modelWorldMatrixInverse,
  positionGeometry, select, smoothstep, sqrt, texture, uniform, vec2, vec3, vec4, vertexStage,
} from "three/tsl";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { AIRCRAFT_SCALE } from "./aircraft-controller.ts";

type Plate = { geometry: BufferGeometry; map: Texture };
export type FlightPlates = { aperture: Plate; flow: Plate; dust: Plate };

/** The three original Blender inserts and maps, without Testwelt's sky and meadow. */
export async function loadFlightPlates(): Promise<FlightPlates> {
  const { scene } = await new GLTFLoader().loadAsync(new URL("./player/flight-fx.glb", location.href).href);
  function plate(name: string): Plate {
    const part = scene.getObjectByName(name) as Mesh<BufferGeometry, MeshStandardMaterial>;
    if (!part?.material.map) throw new Error(`Transporter VFX: ${name} fehlt`);
    return { geometry: part.geometry, map: part.material.map };
  }
  const aperture = plate("Aperture"), flow = plate("Flow"), dust = plate("Dust");
  flow.map.colorSpace = dust.map.colorSpace = NoColorSpace;
  flow.map.wrapS = flow.map.wrapT = RepeatWrapping;
  return { aperture, flow, dust };
}

// Port of the Testwelt volume to TSL. Integrate in the oval socket's own coordinates:
// the ray ends at the nearer of the wall (radius 1.65) and the cap (z = 0 or -1).
function plasmaMaterial(map: Texture, samples: number) {
  const phase = uniform(0), boost = uniform(0), power = uniform(0);
  const material = new MeshBasicNodeMaterial({ transparent: true, depthWrite: false, fog: false });
  const field = texture(map);
  const eye = vertexStage(modelWorldMatrixInverse.mul(vec4(cameraPosition, 1)).xyz);
  material.fragmentNode = Fn(() => {
    const ray = positionGeometry.sub(eye).normalize().toVar();
    const a = dot(ray.xy, ray.xy).max(1e-6);
    const b = dot(positionGeometry.xy, ray.xy);
    const c = dot(positionGeometry.xy, positionGeometry.xy).sub(1.65 * 1.65).min(0);
    const wall = sqrt(b.mul(b).sub(a.mul(c))).sub(b).div(a);
    const z = positionGeometry.z;
    const cap = select(ray.z.greaterThan(0), z.negate(), z.add(1)).div(abs(ray.z).max(1e-6));
    // Keep the full sample density near the hot core. At glancing angles the
    // proxy is much wider than the luminous gas, so skip empty wall fragments.
    const span = wall.min(cap).max(0).toVar();
    const nearest = b.negate().div(a).clamp(0, span);
    const radius = length(positionGeometry.xy.add(ray.xy.mul(nearest)));
    radius.greaterThan(1.54).discard();
    const stride = span.div(samples).toVar();
    const step = ray.mul(stride).toVar();
    const p = positionGeometry.add(step.mul(0.5)).toVar();
    const radiance = vec3(0).toVar();
    const density = float(0).toVar();
    Loop(samples, () => {
      const t = p.z.negate().clamp(0, 1).toVar();
      const eddy = field.sample(vec2(p.x.mul(0.28).add(p.y.mul(0.13)), t.mul(0.85).sub(phase))).level(float(1.45)).r.toVar();
      const wisp = field.sample(vec2(p.y.mul(0.37).sub(p.x.mul(0.15)), t.mul(1.21).sub(phase.mul(1.37)))).level(float(1.15)).r.toVar();
      const noise = eddy.add(wisp).sub(1).toVar();
      const cell = cos(t.mul(boost.mul(1.6).add(3.1).add(t)).add(noise.mul(0.07)).mul(Math.PI * 2)).toVar();
      const width = float(0.86).sub(t.mul(0.52)).mul(cell.mul(0.12).add(1).add(t.mul(0.45).add(0.1).mul(noise)));
      const r = length(p.xy.add(vec2(eddy, wisp).sub(0.5).mul(t).mul(0.31))).div(width.max(0.18)).toVar();
      const core = exp(r.mul(r).mul(-6.1)).mul(cell.negate().max(0).mul(1.48).add(0.84)).mul(t.oneMinus()).toVar();
      const sheath = exp(r.mul(r).mul(-1.9)).mul(noise.mul(0.8).add(0.84)).toVar();
      const fringe = exp(abs(r.sub(0.94)).mul(-5)).mul(wisp.mul(0.92).add(0.21)).toVar();
      const lace = eddy.mul(eddy).mul(eddy).mul(exp(abs(r.sub(1.06)).mul(-5))).mul(t);
      const hot = mix(vec3(0.67, 1.88, 2.1), vec3(0.24, 0.72, 1.8), t);
      const cold = mix(vec3(0.018, 0.53, 1.48), vec3(0.58, 0.035, 1.46), smoothstep(0.06, 0.68, t));
      const weight = smoothstep(0.11, 1, t).oneMinus().mul(smoothstep(1.12, 1.57, length(p.xy)).oneMinus());
      radiance.addAssign(hot.mul(core).add(cold.mul(sheath)).add(vec3(0.34, 0.1, 0.76).mul(fringe))
        .add(vec3(0.62, 0.9, 1.6).mul(lace)).mul(weight));
      density.addAssign(core.add(sheath.mul(0.72)).add(fringe.mul(0.43)).mul(weight));
      p.addAssign(step);
    });
    // Unlike Testwelt the main scene is linear HDR, with ACES and bloom after blending.
    const gain = stride.mul(power).mul(boost.mul(0.13).add(1.44));
    const alpha = exp(density.mul(gain).negate()).oneMinus().mul(0.9);
    const light = radiance.mul(gain);
    return vec4(light.mul(light.mul(0.42).add(0.66)).div(alpha.max(0.001)), alpha);
  })();
  return { material, phase, boost, power };
}

export function createEngine(visual: Object3D, port: boolean, flow: Plate, samples: number) {
  const name = port ? "port" : "starboard";
  const side = port ? -1 : 1;
  const bone = visual.getObjectByName(`nacelle_${name}`);
  if (!bone) throw new Error(`Transporter VFX: nacelle_${name} fehlt`);
  const socket = new Group();
  socket.name = `vfx_socket_${name}`;
  socket.position.set(0.016, side * 0.228, -0.264);
  const shader = plasmaMaterial(flow.map, samples);
  const jet = new Mesh(flow.geometry, shader.material);
  jet.name = `vfx_jet_${name}`;
  jet.userData.warmupUnique = true;
  jet.renderOrder = 32;
  jet.visible = false;
  jet.scale.set(0.105, 0.061, 0.01);
  const disk = new Group(), turbine = new Group();
  disk.scale.set(0.106, 0.063, 0.15);
  turbine.position.set(0.236, side * 0.128, 0.176);
  turbine.scale.setScalar(0.057);
  turbine.rotation.y = -Math.PI / 2;
  bone.add(socket, turbine);
  socket.add(jet, disk);
  const pos = new Vector3(), axis = new Vector3();
  let phase = side * 0.37;
  return {
    socket, pos, axis, side, jet, disk, turbine,
    refresh() {
      socket.updateWorldMatrix(true, false);
      pos.setFromMatrixPosition(socket.matrixWorld);
      axis.set(0, 0, -1).transformDirection(socket.matrixWorld);
    },
    setThrust(dt: number, power: number, boost: number, tilt: number, distance: number) {
      phase += dt * (0.24 + power * 0.76);
      shader.phase.value = phase;
      shader.power.value = power;
      shader.boost.value = boost;
      const len = 0.21 + power * (2.95 + tilt * 1.24 + boost * 1.35);
      jet.scale.z = Math.max(0.01, Math.min(distance * 1.32, len) / AIRCRAFT_SCALE);
      jet.visible = power > 0.025;
      turbine.rotateZ(dt * power * side * 2);
      turbine.updateWorldMatrix(false, false);
      disk.updateWorldMatrix(false, false);
    },
    dispose() {
      socket.removeFromParent();
      turbine.removeFromParent();
      shader.material.dispose();
    },
  };
}

/** Reuse the same concave mesh for both ion cores and the smaller VTOL intakes. */
export function createInserts(aperture: Plate) {
  const mesh = new InstancedMesh(aperture.geometry, new MeshBasicNodeMaterial({ map: aperture.map, fog: false }), 4);
  mesh.frustumCulled = false;
  mesh.name = "vfx_iris";
  return mesh;
}
