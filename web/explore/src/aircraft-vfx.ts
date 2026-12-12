import {
  Color, DoubleSide, Group, InstancedBufferAttribute, InstancedMesh, MathUtils, MeshBasicNodeMaterial,
  Vector3, type Node, type Object3D,
} from "three/webgpu";
import { attribute, cameraWorldMatrix, cos, exp, mix, positionGeometry, sin, smoothstep, texture, uv, vec3, vec4 } from "three/tsl";
import {
  AIRCRAFT_BOOST_SPEED, AIRCRAFT_CONTACT_TIME, AIRCRAFT_TAKEOFF_DURATION, AIRCRAFT_SCALE,
  type AircraftState, type GroundSampler, type WaterSampler,
} from "./aircraft-controller.ts";
import { createEngine, createInserts, type FlightPlates } from "./aircraft-plasma.ts";
import { createVfxPool, vfxHash01, vfxPoolClear, vfxPoolSpawn, vfxPoolStep } from "./aircraft-particles.ts";
import { Vortex } from "./aircraft-wake.ts";
import { footprints, jetContact } from "./aircraft-wash.ts";
import { QUALITY_NAMES, type QualityName } from "./quality.ts";

export interface AircraftVfxTelemetry {
  state: AircraftState;
  inAircraft: boolean;
  roll: number;
  speed: number;
  verticalSpeed: number;
  agl: number | null;
  forwardInput: number;
  verticalInput: number;
  boostInput: boolean;
  stateTime: number;
  landingTime: number;
  power: number;
  tilt: number;
  boost: number;
  ignition: number;
}

export interface AircraftVfxOptions {
  visual: Object3D;
  quality?: QualityName;
  plates: FlightPlates;
  groundAt: GroundSampler;
  waterLevelAt: WaterSampler;
}

export interface AircraftVfxStats {
  activeSmoke: number;
  activeDust: number;
  activeSpray: number;
  activeTrail: number;
  /** Smoothed thruster power, 0 .. ~1.25. */
  thrusterIntensity: number;
  /** Downwash/touchdown dust demand, 0..1+. */
  dustIntensity: number;
  /** Speed/boost trail demand, 0..1+. */
  trailIntensity: number;
  drawCalls: number;
  triangles: number;
  takeoffBursts: number;
  landingBursts: number;
  jetLength: number;
  portDown: number;
  starboardDown: number;
}

// ---------------------------------------------------------------------------
// Budgets and tuning (exported for tests and QA)
// ---------------------------------------------------------------------------

export const AIRCRAFT_VFX_MAX_PARTICLES = 256;
export const AIRCRAFT_VFX_DRAW_CALL_LIMIT = 6;
/** Dust/downwash fades out above this AGL (m). */
export const AIRCRAFT_VFX_DUST_MAX_AGL = 11;
/** Wisps start appearing above this horizontal speed (m/s). */
export const AIRCRAFT_VFX_TRAIL_MIN_SPEED = 36;

export interface AircraftVfxBudget {
  smoke: number;
  dust: number;
  samples: number;
}

/**
 * Per-quality pool capacities. Total stays <= 256 on every tier.
 * Exhaust integration steps scale separately from the shared particle budget.
 */
export const AIRCRAFT_VFX_BUDGETS: Readonly<Record<QualityName, Readonly<AircraftVfxBudget>>> = {
  low: { smoke: 8, dust: 48, samples: 7 },
  medium: { smoke: 12, dust: 96, samples: 9 },
  high: { smoke: 16, dust: 192, samples: 11 },
  ultra: { smoke: 20, dust: 224, samples: 18 },
};

export function vfxBudgetFor(quality: QualityName = "high"): Readonly<AircraftVfxBudget> {
  if (!QUALITY_NAMES.includes(quality)) {
    throw new Error(`quality: ${QUALITY_NAMES.join("|")} erwartet`);
  }
  return AIRCRAFT_VFX_BUDGETS[quality];
}

export function vfxBudgetTotal(budget: Readonly<AircraftVfxBudget>): number {
  return budget.smoke + budget.dust;
}


// ---------------------------------------------------------------------------
// Pure intensity mapping (kept free of three.js scene state for unit tests)
// ---------------------------------------------------------------------------

/** Downwash dust demand 0..1: only near the ground and only while powered. */
export function dustIntensityTarget(t: AircraftVfxTelemetry, power: number): number {
  if (!t.inAircraft || t.agl === null || !Number.isFinite(t.agl)) return 0;
  const agl = Math.max(0, t.agl);
  if (agl >= AIRCRAFT_VFX_DUST_MAX_AGL) return 0;
  const proximity = 1 - agl / AIRCRAFT_VFX_DUST_MAX_AGL;
  let stateWeight = 0;
  if (t.state === "takingOff") stateWeight = 1.0;
  else if (t.state === "landing") stateWeight = 0.9;
  else if (t.state === "flying") stateWeight = 0.75;
  // grounded: 0 — a parked/idle transporter must not keep emitting dust;
  // the damped level drains below the emission gate in ~1 s and the last
  // particles age out on their own (smooth fadeout, no hard cut).
  const descentKick = Math.min(Math.max(-t.verticalSpeed, 0) / 6, 1) * 0.25;
  return Math.min(proximity * (stateWeight + descentKick) * Math.min(Math.max(power, 0), 1.2), 1.25);
}

/** High-speed / boost wisp demand 0..~1.3. */
export function trailIntensityTarget(t: AircraftVfxTelemetry): number {
  if (!t.inAircraft || (t.state !== "flying" && t.state !== "landing")) return 0;
  const speedNorm = MathUtils.smoothstep(t.speed, AIRCRAFT_VFX_TRAIL_MIN_SPEED, AIRCRAFT_BOOST_SPEED * 0.8);
  return speedNorm * (0.17 + 0.15 * t.boost + Math.abs(t.roll) * 0.26);
}

// Billboard centres are already in world space. The custom position node replaces
// Three's instance transform, so no per-puff matrices or lookAt calls are needed.
function createMist(plates: FlightPlates, capacity: number) {
  const geometry = plates.dust.geometry;
  const origin = new InstancedBufferAttribute(new Float32Array(capacity * 4), 4);
  const motion = new InstancedBufferAttribute(new Float32Array(capacity * 4), 4);
  const style = new InstancedBufferAttribute(new Float32Array(capacity * 4), 4);
  geometry.setAttribute("puffOrigin", origin);
  geometry.setAttribute("puffMotion", motion);
  geometry.setAttribute("puffStyle", style);
  const pos = attribute("puffOrigin", "vec4") as Node<"vec4">;
  const data = attribute("puffMotion", "vec4") as Node<"vec4">;
  const tint = attribute("puffStyle", "vec4") as Node<"vec4">;
  const cosA = cos(data.x), sinA = sin(data.x);
  const x = positionGeometry.x.mul(cosA).sub(positionGeometry.y.mul(sinA)).mul(pos.w);
  const y = positionGeometry.y.mul(cosA).add(positionGeometry.x.mul(sinA)).mul(pos.w).mul(data.y);
  const offset = cameraWorldMatrix.mul(vec4(x, y, 0, 0)).xyz;
  const material = new MeshBasicNodeMaterial({ transparent: true, depthWrite: false, fog: false, side: DoubleSide });
  material.forceSinglePass = true;
  material.positionNode = pos.xyz.add(offset);
  const smoke = texture(plates.dust.map, uv()).r;
  const radial = exp(positionGeometry.xy.dot(positionGeometry.xy).mul(-25));
  const ash = mix(vec3(0.18, 0.12, 0.085), vec3(0.62, 0.46, 0.33), smoke);
  const cloud = mix(ash, vec3(0.62, 0.82, 1.03), tint.x).add(vec3(0.06, 0.21, 0.61).mul(tint.y));
  material.colorNode = mix(cloud, vec3(0.3, 0.62, 2.9), tint.z);
  material.opacityNode = mix(smoke.sub(0.016).max(0), radial, tint.z)
    .mul(data.z).mul(smoothstep(0, 0.19, pos.y.add(offset.y).sub(data.w))).clamp(0, 1);
  const mesh = new InstancedMesh(geometry, material, capacity);
  mesh.name = "vfx_downwash";
  mesh.frustumCulled = false;
  mesh.renderOrder = 31;
  mesh.count = 0;
  mesh.visible = false;
  return { mesh, origin, motion, style };
}

export class AircraftVfxSystem {
  readonly group = new Group();
  readonly #options: AircraftVfxOptions;
  readonly #engines;
  readonly #inserts;
  readonly #mist;
  readonly #dust;
  readonly #smoke;
  readonly #color = new Color();
  readonly #center = new Vector3();
  readonly #last = new Vector3(Infinity, 0, 0);
  #time = 0;
  #power = 0;
  #dustLevel = 0;
  #trail = 0;
  #launch = false;
  #contact = false;
  #takeoffs = 0;
  #landings = 0;
  #spray = 0;
  #dustCount = 0;
  #smokeCount = 0;

  constructor(options: AircraftVfxOptions) {
    this.#options = options;
    const budget = vfxBudgetFor(options.quality);
    const { visual, plates } = options;
    this.group.name = "aircraft_vfx";
    this.#engines = [true, false].map((port) => ({
      ...createEngine(visual, port, plates.flow, budget.samples),
      wake: new Vortex(plates.flow.map), hit: new Vector3(), dust: 0, smoke: 0,
    }));
    this.#inserts = createInserts(plates.aperture);
    this.#inserts.setColorAt(0, this.#color.setScalar(0));
    this.#inserts.visible = false;
    this.#mist = createMist(plates, vfxBudgetTotal(budget) + 2);
    this.#dust = createVfxPool(budget.dust);
    this.#smoke = createVfxPool(budget.smoke);
    this.group.add(this.#inserts, this.#mist.mesh, ...this.#engines.map((e) => e.wake.mesh));
  }

  update(dt: number, t: AircraftVfxTelemetry, eye: Vector3) {
    dt = MathUtils.clamp(dt, 0, 0.05);
    this.#time += dt;
    this.#power = t.power;
    this.#trail = trailIntensityTarget(t);
    const launch = t.state === "takingOff" && t.stateTime >= 0.11 * AIRCRAFT_TAKEOFF_DURATION;
    const contact = t.state === "landing" && t.landingTime >= AIRCRAFT_CONTACT_TIME;
    const burst = (launch && !this.#launch) || (contact && !this.#contact);
    if (launch && !this.#launch) this.#takeoffs++;
    if (contact && !this.#contact) this.#landings++;
    this.#launch = launch;
    this.#contact = contact;
    this.#dustLevel = 0;
    const { groundAt, waterLevelAt } = this.#options;
    const { mesh, origin, motion, style } = this.#mist;
    let n = 0;
    for (let i = 0; i < 2; i++) {
      const e = this.#engines[i];
      e.refresh();
      if (i === 0) {
        if (this.#last.distanceToSquared(e.pos) > 400) this.#clearParticles();
        this.#last.copy(e.pos);
      }
      const ripple = Math.sin(26 * this.#time + e.side) * 0.017 + Math.sin(43 * this.#time + e.side * 2) * 0.014;
      const power = this.#power * (1 + ripple + e.side * t.roll * 0.055) + 0.17 * t.ignition;
      const distance = t.agl !== null && t.agl < 14 && power > 0.12
        ? jetContact(e.pos, e.axis, groundAt, waterLevelAt, e.hit) : Infinity;
      e.setThrust(dt, power, t.boost, t.tilt, distance);
      this.#inserts.setMatrixAt(i, e.disk.matrixWorld);
      this.#inserts.setMatrixAt(i + 2, e.turbine.matrixWorld);
      this.#inserts.setColorAt(i, this.#color.setScalar(0.018 + power * 2.2));
      this.#inserts.setColorAt(i + 2, this.#color.setRGB(0.01 + power * 0.06, 0.012 + power * 0.2, 0.02 + power * 0.74));
      e.wake.update(e.socket, e.side, this.#time, this.#trail, eye);
      const wash = dustIntensityTarget(t, power) * MathUtils.smoothstep(-e.axis.y, 0.35, 0.94)
        * (1 - MathUtils.smoothstep(distance, 2.5, 10));
      const wet = wash > 0 && (waterLevelAt(e.hit.x, e.hit.z) ?? -Infinity) >= e.hit.y - 0.02;
      footprints[i].value.set(e.hit.x, e.hit.y, e.hit.z, wet ? 0 : wash);
      this.#dustLevel = Math.max(this.#dustLevel, wash);
      if (wash > 0.01) {
        const scale = this.#dust.capacity / 192;
        e.dust += wash * dt * 66 * scale;
        const count = Math.floor(e.dust);
        e.dust -= count;
        this.#emit(e.hit, count + (burst ? Math.round((contact ? 26 : 19) * scale) : 0), wash, wet, burst);
      }
      if (power > 0.12) {
        this.#center.copy(e.pos).addScaledVector(e.axis, 0.34);
        origin.setXYZW(n, this.#center.x, this.#center.y, this.#center.z, 2.4 + power * 1.6 + 0.89 * t.ignition);
        motion.setXYZW(n, 0, 1, power * 0.29, this.#center.y - 3);
        style.setXYZW(n++, 0, 0, 1, 0);
      }
      // At speed the paired ribbons replace the slow rotor mist. Otherwise
      // fading billboards cross the chase camera and fill the screen behind it.
      if (power > 0.5 && t.inAircraft && distance > 2.7 && t.speed < AIRCRAFT_VFX_TRAIL_MIN_SPEED) {
        e.smoke += power * dt * 10 * (1 - MathUtils.smoothstep(t.speed, 12, AIRCRAFT_VFX_TRAIL_MIN_SPEED));
        if (e.smoke >= 1) {
          e.smoke--;
          this.#center.copy(e.pos).addScaledVector(e.axis, 1.2);
          vfxPoolSpawn(this.#smoke, this.#center.x, this.#center.y, this.#center.z,
            e.axis.x * 4, e.axis.y * 4, e.axis.z * 4, 0.52, 0.65, 1.3, 0.11, 0.4, 0, 0);
        }
      }
    }
    this.#inserts.visible = this.#power > 0.01;
    this.#inserts.instanceMatrix.needsUpdate = this.#inserts.instanceColor!.needsUpdate = true;
    vfxPoolStep(this.#dust, dt, 1.65, 0, 0);
    vfxPoolStep(this.#smoke, dt, 1.2, 0.5, 0.1);
    this.#spray = 0;
    this.#dustCount = this.#writePuffs(n, true);
    n += this.#dustCount;
    this.#smokeCount = this.#writePuffs(n, false);
    mesh.count = n + this.#smokeCount;
    mesh.visible = mesh.count > 0;
    if (mesh.visible) origin.needsUpdate = motion.needsUpdate = style.needsUpdate = true;
  }

  #emit(hit: Vector3, count: number, wash: number, wet: boolean, burst: boolean) {
    const p = this.#dust;
    for (let i = 0; i < count; i++) {
      const seed = 8 * p.spawnedTotal;
      const angle = vfxHash01(seed) * Math.PI * 2;
      const x = Math.cos(angle), z = Math.sin(angle);
      const speed = (2.8 + 3.4 * vfxHash01(seed + 1)) * (burst ? 1.55 : 1);
      const size = 2.1 + 2.1 * vfxHash01(seed + 2);
      const lift = (0.31 + vfxHash01(seed + 3) * 0.73) * (burst ? 1.32 : 1);
      const alpha = (0.38 + vfxHash01(seed + 4) * 0.22) * (burst ? 1.15 : 0.55 + 0.45 * wash);
      vfxPoolSpawn(p, hit.x + x * 0.16, hit.y, hit.z + z * 0.16, speed * x, 0, speed * z,
        0.86 + vfxHash01(seed + 5) * 0.79, size * 0.44, size * 1.23, alpha,
        vfxHash01(seed + 6) * 1.3 - 0.65, lift, wet ? 1 : 0);
    }
  }

  #writePuffs(start: number, surface: boolean) {
    const p = surface ? this.#dust : this.#smoke;
    const { origin, style, motion } = this.#mist;
    let n = start;
    for (let i = 0; i < p.capacity; i++) {
      if (p.age[i] >= p.life[i]) continue;
      const j = i * 3;
      const age = p.age[i] / p.life[i];
      const h = 0.09 + p.aux[j + 1] * Math.sin(age * 2.45);
      const alpha = p.alpha0[i] * MathUtils.smoothstep(age, 0, 0.09) * (1 - MathUtils.smoothstep(age, 0.12, 1));
      const y = p.pos[j + 1];
      origin.setXYZW(n, p.pos[j], surface ? y + h : y, p.pos[j + 2], p.size0[i] + age * p.auxSize[i]);
      motion.setXYZW(n, (p.seed[i] - 0.5) * 0.68 + p.aux[j] * age, surface ? 0.46 + 0.27 * p.seed[i] : 1,
        alpha, surface ? y : y - 3);
      style.setXYZW(n++, surface ? p.aux[j + 2] : 1, Math.exp(-8 * age), 0, 0);
      if (surface && p.aux[j + 2]) this.#spray++;
    }
    return n - start;
  }

  #clearParticles() {
    vfxPoolClear(this.#smoke);
    vfxPoolClear(this.#dust);
    this.#dustCount = this.#smokeCount = this.#spray = 0;
    for (const e of this.#engines) {
      e.wake.reset();
      e.dust = e.smoke = 0;
    }
  }

  reset() {
    this.#clearParticles();
    this.#power = this.#trail = this.#dustLevel = this.#time = 0;
    this.#takeoffs = this.#landings = 0;
    this.#launch = this.#contact = false;
    for (const foot of footprints) foot.value.w = 0;
    for (const e of this.#engines) e.jet.visible = false;
    this.#inserts.visible = this.#mist.mesh.visible = false;
  }

  stats(): AircraftVfxStats {
    let activeTrail = 0, drawCalls = 0, triangles = 0;
    for (const e of this.#engines) {
      if (e.jet.visible) {
        drawCalls++;
        triangles += e.jet.geometry.index!.count / 3;
      }
      if (e.wake.mesh.visible) {
        activeTrail++;
        drawCalls++;
        triangles += e.wake.mesh.geometry.drawRange.count / 3;
      }
    }
    if (this.#mist.mesh.visible) { drawCalls++; triangles += 2 * this.#mist.mesh.count; }
    if (this.#inserts.visible) { drawCalls++; triangles += 4 * this.#inserts.geometry.index!.count / 3; }
    return {
      activeDust: this.#dustCount - this.#spray, activeSpray: this.#spray, activeSmoke: this.#smokeCount, activeTrail,
      thrusterIntensity: this.#power, dustIntensity: this.#dustLevel, trailIntensity: this.#trail, drawCalls, triangles,
      takeoffBursts: this.#takeoffs, landingBursts: this.#landings,
      jetLength: this.#engines[0].jet.visible ? this.#engines[0].jet.scale.z * AIRCRAFT_SCALE : 0,
      portDown: -this.#engines[0].axis.y, starboardDown: -this.#engines[1].axis.y,
    };
  }

  dispose() {
    this.reset();
    this.group.removeFromParent();
    for (const e of this.#engines) {
      e.wake.dispose();
      e.dispose();
    }
    for (const mesh of [this.#inserts, this.#mist.mesh]) {
      mesh.dispose();
      mesh.material.dispose();
    }
    for (const plate of Object.values(this.#options.plates)) {
      plate.map.dispose();
      plate.geometry.dispose();
    }
  }
}
