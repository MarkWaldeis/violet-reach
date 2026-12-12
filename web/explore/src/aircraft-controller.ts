import {
  AnimationAction,
  AnimationClip,
  AnimationMixer,
  Group,
  LoopOnce,
  LoopRepeat,
  MathUtils,
  Matrix4,
  Mesh,
  MeshStandardMaterial,
  Quaternion,
  Texture,
  Vector3,
  type WebGPURenderer,
} from "three/webgpu";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import type { Bounds } from "./slice.ts";
import { createFlightAudio } from "./aircraft-audio.ts";

export const AIRCRAFT_SCALE = 5.0;
export const AIRCRAFT_INTERACT_DISTANCE = 8.5;
export const AIRCRAFT_TAKEOFF_DURATION = 3.2;
export const AIRCRAFT_LANDING_DURATION = 3.2;
// The skids touch at frame 104 of 120. The remainder of the clip is suspension travel.
export const AIRCRAFT_CONTACT_TIME = AIRCRAFT_LANDING_DURATION * 104 / 120;
export const AIRCRAFT_CRUISE_SPEED = 52.0;
export const AIRCRAFT_BOOST_SPEED = 96.0;
export const AIRCRAFT_REVERSE_SPEED = -10.0;
export const AIRCRAFT_STRAFE_SPEED = 11.0;
export const AIRCRAFT_MAX_LANDING_SLOPE_DEG = 22.0;
export const AIRCRAFT_MAX_LANDING_AGL = 42.0;
export const AIRCRAFT_MAX_LANDING_SPEED = 42.0;
export const AIRCRAFT_MIN_WATER_CLEARANCE = 0.30;

export type AircraftState = "grounded" | "takingOff" | "flying" | "landing";
export type GroundSampler = (x: number, z: number) => number | undefined;
export type WaterSampler = (x: number, z: number) => number | undefined;

export interface GroundAttitude {
  valid: boolean;
  height: number;
  pitch: number;
  roll: number;
  slopeDeg: number;
}

export interface LandingEvaluation {
  ok: boolean;
  reason?: "missing_terrain" | "over_water" | "too_steep";
  attitude: GroundAttitude;
}

export interface AircraftSnapshot {
  state: AircraftState;
  inAircraft: boolean;
  position: [number, number, number];
  velocity: [number, number, number];
  yaw: number;
  pitch: number;
  roll: number;
  speed: number;
  verticalSpeed: number;
  agl: number | null;
  action: string;
  canLand: boolean;
  hint: string;
  forwardInput: number;
  verticalInput: number;
  boostInput: boolean;
  stateTime: number;
}

export interface AircraftControlInput {
  forwardInput: number;
  turnOrStrafeInput: number;
  verticalInput: number;
  boostInput: boolean;
}

export function smooth01(value: number): number {
  const t = MathUtils.clamp(value, 0, 1);
  return t * t * (3 - 2 * t);
}

export function shortestAngleDelta(from: number, to: number): number {
  return Math.atan2(Math.sin(to - from), Math.cos(to - from));
}

/** Shared drive for pod emission, downwash and sound. The clip is authored at 30 Hz. */
export function thrusterIntensityTarget(t: Pick<TransporterAircraft, "state" | "inAircraft" | "stateTime" | "landingTime" |
  "speed" | "verticalSpeed" | "roll" | "forwardInput" | "boost">) {
  if (t.state === "grounded") return t.inAircraft ? 0.055 : 0;
  if (t.state === "takingOff") {
    const time = t.stateTime * 4 / AIRCRAFT_TAKEOFF_DURATION;
    return MathUtils.smoothstep(time, 0.04, 0.55) * (0.98 - 0.37 * MathUtils.smoothstep(time, 0.9, 2.8));
  }
  if (t.state === "landing") {
    const time = t.landingTime * 4 / AIRCRAFT_LANDING_DURATION;
    const flare = MathUtils.smoothstep(time, 1.75, 3.22) * (1 - MathUtils.smoothstep(time, 3.42, 3.88));
    return 0.055 + (0.405 + 0.41 * flare) * (1 - MathUtils.smoothstep(time, 104 / 30, 3.92));
  }
  const lift = MathUtils.clamp(t.verticalSpeed * 0.011, -0.15, 0.21);
  const drive = t.forwardInput > 0 ? 0.13 + 0.23 * t.boost : -0.19 * smooth01(t.speed / 45);
  return MathUtils.clamp(0.56 + lift + Math.abs(t.roll) * 0.15 + drive, 0.25, 1.1);
}

/**
 * Map raw KeyboardEvent.code values to Transporter control axes.
 * forwardInput: +1 = W/ArrowUp, -1 = S/ArrowDown.
 * turnOrStrafeInput: +1 = A/ArrowLeft (left), -1 = D/ArrowRight (right).
 * verticalInput: +1 = Space, -1 = KeyC/KeyQ/either Control.
 * boostInput: either Shift. Conflicting key pairs cancel to neutral.
 */
export function aircraftControlInputs(keys: ReadonlySet<string>, target?: AircraftControlInput): AircraftControlInput {
  const out = target ?? { forwardInput: 0, turnOrStrafeInput: 0, verticalInput: 0, boostInput: false };
  const wDown = keys.has("KeyW") || keys.has("ArrowUp");
  const sDown = keys.has("KeyS") || keys.has("ArrowDown");
  const aDown = keys.has("KeyA") || keys.has("ArrowLeft");
  const dDown = keys.has("KeyD") || keys.has("ArrowRight");
  const spaceDown = keys.has("Space");
  const downHeld = keys.has("KeyC") || keys.has("ControlLeft") || keys.has("ControlRight") || keys.has("KeyQ");
  const boostHeld = keys.has("ShiftLeft") || keys.has("ShiftRight");
  out.forwardInput = (wDown ? 1 : 0) - (sDown ? 1 : 0);
  out.turnOrStrafeInput = (aDown ? 1 : 0) - (dDown ? 1 : 0);
  out.verticalInput = (spaceDown ? 1 : 0) - (downHeld ? 1 : 0);
  out.boostInput = boostHeld;
  return out;
}


/** Position-keyed AGL cache; samplers are consulted once per distinct aircraft position. */
export class AircraftAglCache {
  #value: number | null = null;
  #x = NaN;
  #y = NaN;
  #z = NaN;

  read(x: number, y: number, z: number, groundAt: GroundSampler, waterLevelAt: WaterSampler): number | null {
    if (x !== this.#x || y !== this.#y || z !== this.#z) this.refresh(x, y, z, groundAt, waterLevelAt);
    return this.#value;
  }

  refresh(x: number, y: number, z: number, groundAt: GroundSampler, waterLevelAt: WaterSampler) {
    const ground = groundAt(x, z);
    this.#value = ground === undefined ? null : y - Math.max(ground, waterLevelAt(x, z) ?? -Infinity);
    this.#x = x;
    this.#y = y;
    this.#z = z;
  }
}

/** Time, movement and yaw envelope for reusing the expensive landing-surface evaluation. */
export function landingSpotCacheValid(ageSeconds: number, dx: number, dz: number, yawDelta: number): boolean {
  return ageSeconds < 0.1 && dx * dx + dz * dz <= 1 && Math.abs(yawDelta) < 0.02;
}

/**
 * Sample terrain height under the nose & rear landing pads to seat the Transporter
 * naturally on gentle hills and valleys without floating or buried skids.
 */
export function computeGroundAttitude(x: number, z: number, yaw: number, groundAt: GroundSampler): GroundAttitude {
  const hc = groundAt(x, z);
  if (hc === undefined) {
    return { valid: false, height: 0, pitch: 0, roll: 0, slopeDeg: 90 };
  }
  const fx = -Math.sin(yaw);
  const fz = -Math.cos(yaw);
  const rx = Math.cos(yaw);
  const rz = -Math.sin(yaw);

  const hn = groundAt(x + fx * 3.2, z + fz * 3.2);
  const hl = groundAt(x - fx * 2.8 - rx * 2.5, z - fz * 2.8 - rz * 2.5);
  const hr = groundAt(x - fx * 2.8 + rx * 2.5, z - fz * 2.8 + rz * 2.5);
  if (hn === undefined || hl === undefined || hr === undefined) {
    return { valid: false, height: hc, pitch: 0, roll: 0, slopeDeg: 90 };
  }
  const hRear = 0.5 * (hl + hr);

  const pitch = MathUtils.clamp(Math.atan2(hn - hRear, 6.0), -0.26, 0.26);
  const roll = MathUtils.clamp(Math.atan2(hr - hl, 5.0), -0.26, 0.26);
  const padAvg = (hn + hl + hr) / 3;
  const height = Math.max(hc, padAvg - 0.04);

  const hxp = groundAt(x + 2, z) ?? hc;
  const hxm = groundAt(x - 2, z) ?? hc;
  const hzp = groundAt(x, z + 2) ?? hc;
  const hzm = groundAt(x, z - 2) ?? hc;
  const slopeLocalDeg = Math.atan(Math.hypot((hxp - hxm) / 4, (hzp - hzm) / 4)) * (180 / Math.PI);
  const slopePadsDeg = Math.atan(Math.hypot((hn - hRear) / 6, (hr - hl) / 5)) * (180 / Math.PI);

  return {
    valid: true,
    height,
    pitch,
    roll,
    slopeDeg: Math.max(slopeLocalDeg, slopePadsDeg),
  };
}

/** Check whether the current XZ location is dry and gentle enough to touch down safely. */
export function evaluateLandingSpot(
  x: number,
  z: number,
  yaw: number,
  groundAt: GroundSampler,
  waterLevelAt: WaterSampler,
): LandingEvaluation {
  const attitude = computeGroundAttitude(x, z, yaw, groundAt);
  if (!attitude.valid) return { ok: false, reason: "missing_terrain", attitude };

  const s = Math.sin(yaw), c = Math.cos(yaw);
  const wet = (px: number, pz: number) => {
    const water = waterLevelAt(px, pz);
    return water !== undefined && (groundAt(px, pz) ?? -Infinity) < water + AIRCRAFT_MIN_WATER_CLEARANCE;
  };
  if (wet(x, z) || wet(x - s * 3.2, z - c * 3.2)
    || wet(x + s * 2.8 - c * 2.5, z + c * 2.8 + s * 2.5)
    || wet(x + s * 2.8 + c * 2.5, z + c * 2.8 - s * 2.5)) {
    return { ok: false, reason: "over_water", attitude };
  }
  if (attitude.slopeDeg > AIRCRAFT_MAX_LANDING_SLOPE_DEG) {
    return { ok: false, reason: "too_steep", attitude };
  }
  return { ok: true, attitude };
}

/** Keep the player cleanly outside the grounded Transporter fuselage ellipse. */
export function resolveAircraftCollision(
  playerPos: { x: number; z: number },
  aircraftPos: { x: number; z: number },
  aircraftYaw: number,
  rx = 4.0,
  rz = 5.2,
): boolean {
  const dx = playerPos.x - aircraftPos.x;
  const dz = playerPos.z - aircraftPos.z;
  const cosYaw = Math.cos(aircraftYaw);
  const sinYaw = Math.sin(aircraftYaw);
  const localX = cosYaw * dx - sinYaw * dz;
  const localZ = sinYaw * dx + cosYaw * dz;
  const ellipse = (localX / rx) ** 2 + (localZ / rz) ** 2;
  if (ellipse >= 1.0) return false;

  const push = 1.0 / Math.max(0.001, Math.sqrt(ellipse));
  const pushedX = localX * push;
  const pushedZ = localZ * push;
  playerPos.x = aircraftPos.x + cosYaw * pushedX + sinYaw * pushedZ;
  playerPos.z = aircraftPos.z - sinYaw * pushedX + cosYaw * pushedZ;
  return true;
}

/** Step smoothed flight angular + 3D momentum state (extracted for deterministic unit tests). */
export function stepFlightVelocity(params: {
  velocity: Vector3;
  yaw: number;
  pitch: number;
  forwardInput: number;
  strafeInput: number;
  verticalInput: number;
  boost: boolean;
  dt: number;
}): { targetSpeed: number; forwardSpeed: number; hoverFactor: number } {
  const { velocity, yaw, pitch, forwardInput, strafeInput, verticalInput, boost, dt } = params;
  const fx = -Math.sin(yaw);
  const fz = -Math.cos(yaw);
  const rx = Math.cos(yaw);
  const rz = -Math.sin(yaw);

  const currentForward = velocity.x * fx + velocity.z * fz;
  let targetSpeed = 0;
  let horizDamp = 2.4;

  if (forwardInput > 0) {
    targetSpeed = boost ? AIRCRAFT_BOOST_SPEED : AIRCRAFT_CRUISE_SPEED;
    horizDamp = boost ? 1.9 : 2.3;
  } else if (forwardInput < 0) {
    targetSpeed = currentForward > 4.0 ? 0 : AIRCRAFT_REVERSE_SPEED;
    horizDamp = currentForward > 4.0 ? 3.2 : 3.4;
  } else {
    // Aerodynamic glide when coasting: smooth momentum decay instead of abrupt stopping
    horizDamp = Math.abs(currentForward) > 12 ? 0.72 : 1.75;
    targetSpeed = 0;
  }

  const hoverFactor = 1 - MathUtils.clamp(Math.abs(currentForward) / 14.0, 0, 1);
  const strafeSpeed = strafeInput * AIRCRAFT_STRAFE_SPEED * hoverFactor;

  const climbTarget = (verticalInput > 0 ? 24.0 : verticalInput < 0 ? -18.0 : 0)
    + Math.sin(pitch) * Math.max(0, currentForward) * 0.85;

  // Bounded acceleration along the nose, with a separate, faster lateral
  // stabiliser. During a turn the trajectory follows the bank, not a sideways skid.
  const acceleration = boost ? 58 : 42;
  const dv = MathUtils.damp(currentForward, targetSpeed, horizDamp, dt) - currentForward;
  const along = currentForward + MathUtils.clamp(dv, -48 * dt, acceleration * dt);
  const across = MathUtils.damp(velocity.x * rx + velocity.z * rz, strafeSpeed, 4.1, dt);
  velocity.x = fx * along + rx * across;
  velocity.z = fz * along + rz * across;
  velocity.y = MathUtils.damp(velocity.y, climbTarget, 3.2, dt);

  return {
    targetSpeed,
    forwardSpeed: along,
    hoverFactor,
  };
}

function flightClip(clip: AnimationClip): AnimationClip {
  const stripped = clip.clone();
  // Keep suspension, hull and gear. Altitude and the independent tilt servos
  // must not be blended back to the baked cruise pose on vertical launches.
  stripped.tracks = stripped.tracks.filter((track) =>
    track.name !== "root.position" && !/^nacelle_(port|starboard)\.quaternion$/.test(track.name));
  return stripped;
}

export interface TransporterOptions {
  modelUrl?: string;
  bounds: Bounds;
  maxHeight: number;
  groundAt: GroundSampler;
  waterLevelAt: WaterSampler;
  renderer?: WebGPURenderer;
  startX: number;
  startZ: number;
  startYaw: number;
}

export class TransporterAircraft {
  readonly root = new Group();
  readonly visual: Group;
  readonly chasePosition = new Vector3();
  readonly chaseQuaternion = new Quaternion();
  readonly velocity = new Vector3();
  chaseFovOffset = 0;
  tilt = 0;
  power = 0;
  boost = 0;
  ignition = 0;
  #pods;
  #launchHeld = false;
  #cameraYaw = 0;
  #orbit = false;
  #orbitYaw = 0;
  #orbitPitch = 0;

  #bounds: Bounds;
  #maxHeight: number;
  #groundAt: GroundSampler;
  #waterLevelAt: WaterSampler;
  #mixer: AnimationMixer;
  #groundAction: AnimationAction;
  #takeoffAction: AnimationAction;
  #landingAction: AnimationAction;
  #hoverAction: AnimationAction;
  #cruiseAction: AnimationAction;
  #boostAction: AnimationAction;
  #bankLeftAction?: AnimationAction;
  #bankRightAction?: AnimationAction;
  #currentAction: AnimationAction;

  #state: AircraftState = "grounded";
  #stateTimer = 0;
  #forwardInput = 0;
  #verticalInput = 0;
  #boostInput = false;
  #controlInput: AircraftControlInput = { forwardInput: 0, turnOrStrafeInput: 0, verticalInput: 0, boostInput: false };
  #takeoffStartY = 0;
  #landingStartY = 0;
  #arrivalSpeed = 0;
  #approach = 0;
  #inAircraft = false;
  #yaw = 0;
  #targetYaw = 0;
  #pitch = 0;
  #targetPitch = 0;
  #roll = 0;
  #previousYaw = 0;
  #smoothedYawRate = 0;
  #hoverTime = 0;
  #aglCache = new AircraftAglCache();
  #canLandSpot = false;
  #canLandSpotAt = -Infinity;
  #canLandSpotX = NaN;
  #canLandSpotZ = NaN;
  #canLandSpotYaw = NaN;
  #hintMessage = "";
  #hintUntil = 0;

  #chaseTarget = new Vector3();
  #chaseMatrix = new Matrix4();
  #chaseUp = new Vector3(0, 1, 0);
  #desiredCamPos = new Vector3();
  #forwardVec = new Vector3();
  #rightVec = new Vector3();

  #audioContext: AudioContext | null = null;
  #audio?: ReturnType<typeof createFlightAudio>;
  #muted = false;

  private constructor(visual: Group, animations: AnimationClip[], options: TransporterOptions) {
    this.visual = visual;
    this.#bounds = options.bounds;
    this.#maxHeight = options.maxHeight;
    this.#groundAt = options.groundAt;
    this.#waterLevelAt = options.waterLevelAt;

    this.root.name = "Transporter_Controller";
    this.root.rotation.order = "YXZ";
    this.visual.name = "Transporter_Visual";
    this.visual.scale.setScalar(AIRCRAFT_SCALE);
    this.visual.rotation.y = -Math.PI / 2;
    this.root.add(this.visual);
    this.#pods = ["nacelle_port", "nacelle_starboard"].map((name) => visual.getObjectByName(name));

    const maxAnisotropy = options.renderer ? Math.min(8, options.renderer.getMaxAnisotropy()) : 4;
    this.visual.traverse((object) => {
      const mesh = object as Mesh;
      if (!mesh.isMesh) return;
      mesh.castShadow = !/Door|Ramp/i.test(mesh.name);
      mesh.receiveShadow = true;
      mesh.frustumCulled = false;
      // Fill the hull's depth before shading landscape tiles whose centres can
      // sort ahead of the aircraft even when the chase camera is above them.
      mesh.renderOrder = -1;
      const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      for (const material of materials) {
        const std = material as MeshStandardMaterial | undefined;
        if (!std?.isMeshStandardMaterial) continue;
        std.envMapIntensity = 0.78;
        for (const tex of [std.map, std.normalMap, std.roughnessMap, std.metalnessMap] as Array<Texture | null | undefined>) {
          if (tex) {
            tex.anisotropy = maxAnisotropy;
            tex.needsUpdate = true;
          }
        }
      }
    });

    this.#mixer = new AnimationMixer(this.visual);
    const clips = new Map(animations.map((clip) => [clip.name, clip]));
    const required = [
      "AN_Transporter_Idle_Ground",
      "AN_Transporter_Takeoff",
      "AN_Transporter_Landing",
      "AN_Transporter_Hover_Idle",
      "AN_Transporter_Flight_Cruise",
      "AN_Transporter_Flight_Boost",
    ];
    for (const name of required) {
      if (!clips.has(name)) throw new Error(`Transporter-Animation fehlt: ${name}`);
    }

    const makeAction = (name: string, loopOnce = false) => {
      const action = this.#mixer.clipAction(flightClip(clips.get(name)!));
      if (loopOnce) {
        action.setLoop(LoopOnce, 1);
        action.clampWhenFinished = true;
        action.setDuration(name.endsWith("Landing") ? AIRCRAFT_LANDING_DURATION : AIRCRAFT_TAKEOFF_DURATION);
      } else {
        action.setLoop(LoopRepeat, Infinity);
      }
      return action;
    };

    this.#groundAction = makeAction("AN_Transporter_Idle_Ground");
    this.#takeoffAction = makeAction("AN_Transporter_Takeoff", true);
    this.#landingAction = makeAction("AN_Transporter_Landing", true);
    this.#hoverAction = makeAction("AN_Transporter_Hover_Idle");
    this.#cruiseAction = makeAction("AN_Transporter_Flight_Cruise");
    this.#boostAction = makeAction("AN_Transporter_Flight_Boost");

    if (clips.has("AN_Transporter_Flight_BankLeft")) {
      this.#bankLeftAction = makeAction("AN_Transporter_Flight_BankLeft");
      this.#bankLeftAction.setEffectiveWeight(0);
      this.#bankLeftAction.play();
    }
    if (clips.has("AN_Transporter_Flight_BankRight")) {
      this.#bankRightAction = makeAction("AN_Transporter_Flight_BankRight");
      this.#bankRightAction.setEffectiveWeight(0);
      this.#bankRightAction.play();
    }

    this.#currentAction = this.#groundAction;
    this.#groundAction.play();
    this.parkAt(options.startX, options.startZ, options.startYaw);
  }

  static async load(options: TransporterOptions): Promise<TransporterAircraft> {
    const loader = new GLTFLoader();
    const url = options.modelUrl ?? new URL("./player/transporter.glb", location.href).href;
    const gltf = await loader.loadAsync(url);
    return new TransporterAircraft(gltf.scene, gltf.animations, options);
  }

  get state(): AircraftState { return this.#state; }
  get inAircraft(): boolean { return this.#inAircraft; }
  get yaw(): number { return this.#yaw; }
  get pitch(): number { return this.#pitch; }
  get roll(): number { return this.#roll; }
  get speed(): number { return Math.sqrt(this.velocity.x * this.velocity.x + this.velocity.z * this.velocity.z); }
  get verticalSpeed(): number { return this.velocity.y; }
  get currentActionName(): string { return this.#currentAction.getClip().name; }
  /** Last real forward axis read by update(): +1 = W/ArrowUp, -1 = S/ArrowDown, 0 neutral. */
  get forwardInput(): number { return this.#forwardInput; }
  /** Last real vertical axis read by update(): +1 = Space, -1 = KeyC/KeyQ/Ctrl, 0 neutral. */
  get verticalInput(): number { return this.#verticalInput; }
  /** Last real boost flag read by update(): either Shift key held. */
  get boostInput(): boolean { return this.#boostInput; }
  /** Seconds since entering the current AircraftState. */
  get stateTime(): number { return this.#stateTimer; }
  get landingTime(): number { return this.#state === "landing" ? this.#stateTimer - this.#approach : 0; }

  get agl(): number | null {
    const position = this.root.position;
    return this.#aglCache.read(position.x, position.y, position.z, this.#groundAt, this.#waterLevelAt);
  }

  get canLand(): boolean {
    if (this.#state !== "flying") return false;
    const currentAgl = this.agl;
    if (currentAgl === null || currentAgl > AIRCRAFT_MAX_LANDING_AGL || this.speed > AIRCRAFT_MAX_LANDING_SPEED) {
      return false;
    }
    const now = performance.now() / 1000;
    const dx = this.root.position.x - this.#canLandSpotX, dz = this.root.position.z - this.#canLandSpotZ;
    if (landingSpotCacheValid(now - this.#canLandSpotAt, dx, dz, shortestAngleDelta(this.#canLandSpotYaw, this.#yaw))) return this.#canLandSpot;
    this.#canLandSpot = evaluateLandingSpot(this.root.position.x, this.root.position.z, this.#yaw, this.#groundAt, this.#waterLevelAt).ok;
    this.#canLandSpotAt = now;
    this.#canLandSpotX = this.root.position.x;
    this.#canLandSpotZ = this.root.position.z;
    this.#canLandSpotYaw = this.#yaw;
    return this.#canLandSpot;
  }

  get activeHint(): string {
    return performance.now() / 1000 < this.#hintUntil ? this.#hintMessage : "";
  }

  horizontalDistanceTo(x: number, z: number): number {
    const dx = x - this.root.position.x, dz = z - this.root.position.z;
    return Math.sqrt(dx * dx + dz * dz);
  }

  parkAt(x: number, z: number, yaw: number) {
    this.#state = "grounded";
    this.#stateTimer = 0;
    this.#inAircraft = false;
    this.#launchHeld = false;
    this.tilt = this.boost = this.ignition = this.power = 0;
    for (const pod of this.#pods) if (pod) pod.rotation.y = 0;
    this.#yaw = yaw;
    this.#targetYaw = yaw;
    this.#previousYaw = yaw;
    this.#smoothedYawRate = 0;
    this.#targetPitch = 0;
    this.velocity.set(0, 0, 0);
    this.chaseFovOffset = 0;
    this.visual.position.y = 0;

    const attitude = computeGroundAttitude(x, z, yaw, this.#groundAt);
    this.root.position.set(x, attitude.valid ? attitude.height : this.root.position.y, z);
    this.#pitch = attitude.valid ? attitude.pitch : 0;
    this.#roll = attitude.valid ? attitude.roll : 0;
    this.root.rotation.set(this.#pitch, this.#yaw, this.#roll);
    this.#switchAction(this.#groundAction, 0.15);
    this.#snapChaseCamera();
    this.#silenceAudio();
    this.#refreshAgl();
  }

  setPosition(x: number, y: number, z: number, yaw = this.#yaw) {
    this.root.position.set(x, y, z);
    this.#yaw = yaw;
    this.#targetYaw = yaw;
    this.#previousYaw = yaw;
    this.#smoothedYawRate = 0;
    this.#targetPitch = 0;
    this.#hintUntil = 0;
    this.#canLandSpotAt = -Infinity;
    this.velocity.set(0, 0, 0);
    this.root.rotation.set(this.#pitch, this.#yaw, this.#roll);
    this.#snapChaseCamera();
    this.#refreshAgl();
  }

  enter(): boolean {
    if (this.#inAircraft || this.#state !== "grounded") return false;
    this.#inAircraft = true;
    this.#targetYaw = this.#yaw;
    this.#targetPitch = 0;
    this.#snapChaseCamera();
    this.#ensureAudio();
    return true;
  }

  exit(): { x: number; y: number; z: number; yaw: number } | null {
    if (!this.#inAircraft || this.#state !== "grounded") return null;
    this.#inAircraft = false;
    this.#silenceAudio();

    const right = new Vector3(Math.cos(this.#yaw), 0, -Math.sin(this.#yaw));
    const backward = new Vector3(Math.sin(this.#yaw), 0, Math.cos(this.#yaw));
    // Pick the safer/drier side around the Transporter
    const candidates = [
      this.root.position.clone().addScaledVector(right, -6.2).addScaledVector(backward, 1.5),
      this.root.position.clone().addScaledVector(right, 6.2).addScaledVector(backward, 1.5),
      this.root.position.clone().addScaledVector(backward, 7.0),
    ];
    let exitPos = candidates[0];
    for (const c of candidates) {
      const g = this.#groundAt(c.x, c.z);
      const w = this.#waterLevelAt(c.x, c.z);
      if (g !== undefined && (w === undefined || g >= w - 0.1)) {
        exitPos = c;
        break;
      }
    }
    const groundY = this.#groundAt(exitPos.x, exitPos.z) ?? this.root.position.y;
    return { x: exitPos.x, y: groundY, z: exitPos.z, yaw: this.#yaw };
  }

  startTakeoff(): boolean {
    if (!this.#inAircraft || this.#state !== "grounded") return false;
    this.#state = "takingOff";
    this.#stateTimer = 0;
    this.#takeoffStartY = this.root.position.y;
    this.#targetYaw = this.#yaw;
    this.#targetPitch = 0;
    this.velocity.set(0, 0, 0);
    this.#switchAction(this.#takeoffAction, 0.20);
    this.#ensureAudio();
    return true;
  }

  startLanding(force = false): boolean {
    if (!this.#inAircraft || this.#state !== "flying") return false;
    const now = performance.now() / 1000;
    const currentAgl = this.agl;
    if (!force) {
      if (currentAgl === null || currentAgl > AIRCRAFT_MAX_LANDING_AGL || this.speed > AIRCRAFT_MAX_LANDING_SPEED) {
        this.#hintMessage = "Zum Landen tiefer (< 42 m) und etwas langsamer fliegen";
        this.#hintUntil = now + 2.5;
        return false;
      }
      const spot = evaluateLandingSpot(this.root.position.x, this.root.position.z, this.#yaw, this.#groundAt, this.#waterLevelAt);
      if (!spot.ok) {
        this.#hintMessage = spot.reason === "over_water"
          ? "Hier ist Wasser — über festem Ufer oder Land landen"
          : spot.reason === "too_steep"
            ? "Hang zu steil — für Landung flachere Stelle suchen"
            : "Gelände wird noch geladen — einen Moment warten";
        this.#hintUntil = now + 2.5;
        return false;
      }
    }

    this.#state = "landing";
    this.#stateTimer = 0;
    this.#hintUntil = 0;
    this.#landingStartY = this.root.position.y;
    this.#arrivalSpeed = Math.min(0, this.velocity.y);
    this.#targetPitch = 0;
    this.#targetYaw = this.#yaw;
    this.#approach = Math.max(0, (this.speed - 16) / 22, ((currentAgl ?? 0) - 16) / 7);
    if (!this.#approach) this.#switchAction(this.#landingAction, 0.24);
    return true;
  }

  steer(dx: number, dy: number) {
    if (this.#inAircraft && this.#orbit) {
      this.#orbitYaw -= dx * 0.004;
      this.#orbitPitch = MathUtils.clamp(this.#orbitPitch + dy * 0.003, -0.32, 0.84);
      return;
    }
    if (!this.#inAircraft || this.#state === "grounded") return;
    this.#targetYaw -= dx * 0.0018;
    this.#targetPitch = MathUtils.clamp(this.#targetPitch - dy * 0.0014, -0.56, 0.50);
  }

  orbit(active: boolean) {
    this.#orbit = this.#inAircraft && active;
  }

  silenceAudio() {
    this.#silenceAudio();
  }

  toggleAudio() {
    this.#muted = !this.#muted;
    this.#hintMessage = this.#muted ? "Triebwerkston aus" : "Triebwerkston an";
    this.#hintUntil = performance.now() / 1000 + 1.6;
    if (!this.#muted) this.#ensureAudio();
  }

  update(dt: number, keys: ReadonlySet<string>) {
    this.#mixer.update(dt);
    this.#hoverTime += dt;
    // #stateTimer counts seconds since state entry for every state; takingOff/landing
    // derive their progress from it and every transition resets it to 0.
    this.#stateTimer += dt;

    // wDown/spaceDown stay direct reads: key conflicts (e.g. W+S) must still trigger takeoff.
    const wDown = keys.has("KeyW") || keys.has("ArrowUp");
    const spaceDown = keys.has("Space");
    const { forwardInput, turnOrStrafeInput, verticalInput, boostInput: boostHeld } = aircraftControlInputs(keys, this.#controlInput);
    this.#forwardInput = forwardInput;
    this.#verticalInput = verticalInput;
    this.#boostInput = boostHeld;

    let hoverStrafeRoll = 0;

    if (this.#state === "grounded") {
      this.velocity.set(0, 0, 0);
      this.visual.position.y = MathUtils.damp(this.visual.position.y, 0, 8, dt);
      const attitude = computeGroundAttitude(this.root.position.x, this.root.position.z, this.#yaw, this.#groundAt);
      if (attitude.valid) {
        this.root.position.y = MathUtils.damp(this.root.position.y, attitude.height, 12, dt);
        this.#pitch = MathUtils.damp(this.#pitch, attitude.pitch, 10, dt);
        this.#roll = MathUtils.damp(this.#roll, attitude.roll, 10, dt);
      } else {
        this.#pitch = MathUtils.damp(this.#pitch, 0, 8, dt);
        this.#roll = MathUtils.damp(this.#roll, 0, 8, dt);
      }
      if (this.#inAircraft && !this.#launchHeld && (wDown || spaceDown)) {
        this.startTakeoff();
      }
    } else if (this.#state === "takingOff") {
      const progress = MathUtils.clamp(this.#stateTimer / AIRCRAFT_TAKEOFF_DURATION, 0, 1);
      const lift = MathUtils.smoothstep(progress, 0.1075, 0.845);
      const groundNow = this.#groundAt(this.root.position.x, this.root.position.z) ?? this.#takeoffStartY;
      const waterNow = this.#waterLevelAt(this.root.position.x, this.root.position.z) ?? -Infinity;
      const safeStart = Math.max(this.#takeoffStartY, groundNow, waterNow);
      const targetHoverY = Math.max(groundNow, waterNow) + 6.8;

      if (progress > 0.35 && turnOrStrafeInput !== 0) {
        this.#targetYaw += turnOrStrafeInput * 0.9 * dt;
      }
      this.#yaw += shortestAngleDelta(this.#yaw, this.#targetYaw) * (1 - Math.exp(-5.0 * dt));

      const targetFwd = forwardInput > 0 ? 12 * MathUtils.smoothstep(progress, 0.63, 0.94) : 0;
      this.#updateAxes(this.#yaw);
      this.velocity.x = MathUtils.damp(this.velocity.x, this.#forwardVec.x * targetFwd, 2.2, dt);
      this.velocity.z = MathUtils.damp(this.velocity.z, this.#forwardVec.z * targetFwd, 2.2, dt);
      this.root.position.x += this.velocity.x * dt;
      this.root.position.z += this.velocity.z * dt;
      const oldY = this.root.position.y;
      this.root.position.y = MathUtils.lerp(safeStart, targetHoverY, lift);
      this.velocity.y = dt > 0 && progress < 1 ? (this.root.position.y - oldY) / dt : 0;
      if (progress > 0.63) this.#enforceFlightEnvelope(dt, this.speed);
      this.visual.position.y = 0;

      this.#pitch = MathUtils.damp(this.#pitch, 0.09 * Math.sin(progress * Math.PI), 4.5, dt);
      this.#roll = MathUtils.damp(this.#roll, 0, 5.0, dt);

      if (progress >= 1) {
        this.#state = "flying";
        this.#stateTimer = 0;
        this.#switchAction(this.#hoverAction, 0.34);
      }
    } else if (this.#state === "flying") {
      const currentSpeed = this.speed;
      const speedFactor = MathUtils.clamp((currentSpeed - 8.0) / (AIRCRAFT_BOOST_SPEED - 8.0), 0, 1);
      // Coordinated turning with A/D when flying fast, or lateral hover strafing when slow
      const strafeMode = currentSpeed <= AIRCRAFT_STRAFE_SPEED + 0.1 && forwardInput <= 0;
      if (!strafeMode && turnOrStrafeInput !== 0) {
        this.#targetYaw += turnOrStrafeInput * (1.28 - 0.25 * speedFactor) * dt;
      }
      const yawLerpRate = MathUtils.lerp(6.2, 3.8, speedFactor);
      this.#yaw += shortestAngleDelta(this.#yaw, this.#targetYaw) * (1 - Math.exp(-yawLerpRate * dt));

      const { forwardSpeed, hoverFactor } = stepFlightVelocity({
        velocity: this.velocity,
        yaw: this.#yaw,
        pitch: this.#targetPitch,
        forwardInput,
        strafeInput: strafeMode ? -turnOrStrafeInput : 0, // +right = -1 when A, +1 when D
        verticalInput,
        boost: boostHeld,
        dt,
      });

      if (strafeMode && turnOrStrafeInput !== 0) {
        hoverStrafeRoll = turnOrStrafeInput * 0.16;
      }

      if (this.velocity.y < 0 && this.agl !== null) {
        this.velocity.y = Math.max(this.velocity.y, -Math.sqrt(30 * Math.max(this.agl, 0)));
      }
      this.root.position.addScaledVector(this.velocity, dt);
      this.#enforceFlightEnvelope(dt, forwardSpeed);

      // Visual pitch tracks nose input + slight thrust/brake attitude
      const acceleration = (this.speed - currentSpeed) / Math.max(0.001, dt);
      const thrustPitch = MathUtils.clamp(this.velocity.y * 0.004 - acceleration * 0.0021, -0.12, 0.12);
      this.#pitch = MathUtils.damp(this.#pitch, MathUtils.clamp(this.#targetPitch + thrustPitch, -0.58, 0.52), 5.0, dt);

      // Subtle organic VTOL hover micro-float
      this.visual.position.y = Math.sin(this.#hoverTime * 1.9) * 0.09 * hoverFactor;

      const desiredAction = boostHeld && forwardSpeed > 38
        ? this.#boostAction
        : forwardSpeed > 11.0
          ? this.#cruiseAction
          : this.#hoverAction;
      this.#switchAction(desiredAction, 0.38);

      // Gentle auto-touchdown when slowly descending onto safe dry flat terrain
      if (this.speed < 14.0 && this.velocity.y < -0.1) {
        const currentAgl = this.agl;
        if (currentAgl !== null && currentAgl <= 1.3 - this.velocity.y * 0.16) {
          const spot = evaluateLandingSpot(this.root.position.x, this.root.position.z, this.#yaw, this.#groundAt, this.#waterLevelAt);
          if (spot.ok) this.startLanding(true);
        }
      }
    } else if (this.#state === "landing") {
      const progress = MathUtils.clamp(this.landingTime / AIRCRAFT_LANDING_DURATION, 0, 1);
      if (this.landingTime >= 0 && this.#currentAction !== this.#landingAction) {
        this.#switchAction(this.#landingAction, 0.24);
        this.#landingAction.time = this.landingTime * this.#landingAction.timeScale;
      }
      const remaining = 1 - smooth01(this.#stateTimer / (this.#approach + AIRCRAFT_CONTACT_TIME));

      this.velocity.x = MathUtils.damp(this.velocity.x, 0, 2.6, dt);
      this.velocity.z = MathUtils.damp(this.velocity.z, 0, 2.6, dt);
      this.velocity.y = 0;
      this.root.position.x += this.velocity.x * dt;
      this.root.position.z += this.velocity.z * dt;
      this.visual.position.y = MathUtils.damp(this.visual.position.y, 0, 6, dt);

      // Momentum can carry the skids off a valid patch and into water during braking.
      const spot = evaluateLandingSpot(this.root.position.x, this.root.position.z, this.#yaw, this.#groundAt, this.#waterLevelAt);
      if (!spot.ok) {
        this.#state = "flying";
        this.#stateTimer = 0;
        this.#targetPitch = 0;
        this.#hintMessage = "Landeplatz unsicher — Landung abgebrochen";
        this.#hintUntil = performance.now() / 1000 + 2.5;
        this.#switchAction(this.#hoverAction);
        this.#enforceFlightEnvelope(dt, this.speed);
        this.#refreshAgl();
        return;
      }
      const attitude = spot.attitude;
      const targetGroundY = attitude.height;
      const carry = this.#arrivalSpeed * (1 - Math.exp(-6 * this.#stateTimer)) / 6;
      const previousY = this.root.position.y;
      this.root.position.y = Math.max(targetGroundY, MathUtils.lerp(targetGroundY, this.#landingStartY + carry, remaining));
      this.velocity.y = dt > 0 ? (this.root.position.y - previousY) / dt : 0;
      this.#pitch = MathUtils.damp(this.#pitch, attitude.valid ? attitude.pitch * (1 - remaining) : 0, 4.5, dt);
      this.#roll = MathUtils.damp(this.#roll, attitude.valid ? attitude.roll * (1 - remaining) : 0, 4.5, dt);

      if (progress >= 1) {
        this.#state = "grounded";
        this.#stateTimer = 0;
        this.velocity.set(0, 0, 0);
        this.visual.position.y = 0;
        if (attitude.valid) {
          this.root.position.y = attitude.height;
          this.#pitch = attitude.pitch;
          this.#roll = attitude.roll;
        }
        this.#switchAction(this.#groundAction, 0.34);
      }
    }

    // Coordinated roll into turns (positive yawRate = turning left -> positive roll = left wing down)
    const yawDelta = shortestAngleDelta(this.#previousYaw, this.#yaw);
    const rawYawRate = dt > 0.0001 ? yawDelta / dt : 0;
    this.#previousYaw = this.#yaw;
    this.#smoothedYawRate = MathUtils.damp(this.#smoothedYawRate, rawYawRate, 6.5, dt);

    if (this.#state === "flying") {
      const speedFactor = MathUtils.clamp(this.speed / AIRCRAFT_BOOST_SPEED, 0, 1);
      const targetRoll = MathUtils.clamp(this.#smoothedYawRate * (0.28 + 0.36 * speedFactor) + hoverStrafeRoll, -0.62, 0.62);
      this.#roll = MathUtils.damp(this.#roll, targetRoll, 5.2, dt);
    }

    this.#updateBankClipWeights(dt);
    this.#launchHeld = wDown || spaceDown;
    const drive = forwardInput > 0 && (this.#state === "flying"
      || (this.#state === "takingOff" && this.#stateTimer > 0.63 * AIRCRAFT_TAKEOFF_DURATION));
    const previousBoost = this.boost;
    const boosting = drive && boostHeld && this.#state === "flying";
    this.boost = MathUtils.damp(this.boost, boosting ? MathUtils.smoothstep(this.speed, 24, 54) : 0, 5, dt);
    this.ignition = Math.min(1, this.ignition * Math.exp(-5 * dt) + Math.max(0, this.boost - previousBoost) * 2.5);
    const forward = -this.velocity.x * Math.sin(this.#yaw) - this.velocity.z * Math.cos(this.#yaw);
    const cruise = MathUtils.smoothstep(forward, 0, 44);
    const braking = forwardInput < 0 || this.#state === "landing";
    const vector = drive ? 0.28 + 0.72 * cruise : cruise * (braking ? 0.46 : 0.94);
    this.tilt = MathUtils.damp(this.tilt, vector * 1.38, 3.7, dt);
    const differential = MathUtils.clamp(this.#smoothedYawRate, -1.6, 1.6) * 0.056 * (1 - cruise * 0.6);
    if (this.#pods[0]) this.#pods[0].rotation.y = -this.tilt - differential;
    if (this.#pods[1]) this.#pods[1].rotation.y = -this.tilt + differential;
    this.root.rotation.set(this.#pitch, this.#yaw, this.#roll);
    this.power = MathUtils.damp(this.power, thrusterIntensityTarget(this), 8, dt);
    if (this.#audio && this.#inAircraft) {
      this.#audio.update(this, this.landingTime >= AIRCRAFT_CONTACT_TIME, this.#muted || document.hidden || !document.hasFocus());
    }
    this.#refreshAgl();
  }

  updateCamera(dt: number, aspect = 16 / 9) {
    if (!this.#orbit) {
      this.#orbitYaw = MathUtils.damp(shortestAngleDelta(0, this.#orbitYaw), 0, 5, dt);
      this.#orbitPitch = MathUtils.damp(this.#orbitPitch, 0, 5, dt);
    }
    this.#cameraYaw += shortestAngleDelta(this.#cameraYaw, this.#yaw) * (1 - Math.exp(-4.6 * dt));
    this.#updateAxes(this.#cameraYaw + this.#orbitYaw);
    const speed = this.speed;
    const speedNorm = MathUtils.clamp((speed - 10) / (AIRCRAFT_BOOST_SPEED - 10), 0, 1);
    const desiredFovOffset = this.#state === "flying" ? speedNorm * 6.0 : 0;
    this.chaseFovOffset = MathUtils.damp(this.chaseFovOffset, desiredFovOffset, 4.0, dt);

    const radius = (12.3 + speedNorm * 1.95 + Math.abs(this.#roll) * 3.4) * Math.max(1, 1.24 / aspect);
    const elevation = 0.165 + this.#orbitPitch + 0.13 * speedNorm - this.#pitch * 0.45;
    const trailDist = radius * Math.cos(elevation);
    const heightOffset = 2.15 + radius * Math.sin(elevation);

    this.#desiredCamPos
      .copy(this.root.position)
      .addScaledVector(this.#forwardVec, -trailDist);
    this.#desiredCamPos.y += heightOffset;

    const camGround = this.#groundAt(this.#desiredCamPos.x, this.#desiredCamPos.z);
    const camWater = this.#waterLevelAt(this.#desiredCamPos.x, this.#desiredCamPos.z);
    const minCamY = Math.max(camGround ?? -Infinity, camWater ?? -Infinity);
    if (Number.isFinite(minCamY)) {
      this.#desiredCamPos.y = Math.max(this.#desiredCamPos.y, minCamY + 1.85);
    }

    // Lag the heading, not the world position. At 96 m/s the old camera fell 18 m behind.
    this.chasePosition.copy(this.#desiredCamPos);

    this.#chaseTarget.copy(this.root.position);
    this.#chaseTarget.y += 1.8 + this.#pitch * 1.15;

    // Gentle horizon bank so turns feel connected without disorienting the camera
    const camBank = this.#roll * 0.14;
    this.#chaseUp
      .set(0, 1, 0)
      .addScaledVector(this.#rightVec, Math.sin(camBank))
      .normalize();

    this.#chaseMatrix.lookAt(this.chasePosition, this.#chaseTarget, this.#chaseUp);
    this.chaseQuaternion.setFromRotationMatrix(this.#chaseMatrix);
  }

  snapshot(): AircraftSnapshot {
    return {
      state: this.#state,
      inAircraft: this.#inAircraft,
      position: [this.root.position.x, this.root.position.y, this.root.position.z],
      velocity: [this.velocity.x, this.velocity.y, this.velocity.z],
      yaw: this.#yaw,
      pitch: this.#pitch,
      roll: this.#roll,
      speed: this.speed,
      verticalSpeed: this.velocity.y,
      agl: this.agl,
      action: this.currentActionName,
      canLand: this.canLand,
      hint: this.activeHint,
      forwardInput: this.#forwardInput,
      verticalInput: this.#verticalInput,
      boostInput: this.#boostInput,
      stateTime: this.#stateTimer,
    };
  }

  dispose() {
    this.#silenceAudio();
    this.#audio?.stop();
    if (this.#audioContext) {
      void this.#audioContext.close().catch(() => undefined);
      this.#audioContext = null;
    }
    this.#mixer.stopAllAction();
  }

  #enforceFlightEnvelope(dt: number, forwardSpeed: number) {
    const pos = this.root.position;
    const minX = this.#bounds.minX + 6;
    const maxX = this.#bounds.maxX - 6;
    const minZ = this.#bounds.minZ + 6;
    const maxZ = this.#bounds.maxZ - 6;
    // Limit only the outward component, using braking distance v^2 / (2a).
    // Undo excess displacement too, so held boost cannot creep over the edge.
    const vx = this.velocity.x, vz = this.velocity.z;
    this.velocity.x = limitAtEdge(vx, pos.x - vx * dt, minX, maxX);
    this.velocity.z = limitAtEdge(vz, pos.z - vz * dt, minZ, maxZ);
    pos.x = MathUtils.clamp(pos.x + (this.velocity.x - vx) * dt, minX, maxX);
    pos.z = MathUtils.clamp(pos.z + (this.velocity.z - vz) * dt, minZ, maxZ);

    const groundNow = this.#groundAt(pos.x, pos.z);
    const waterNow = this.#waterLevelAt(pos.x, pos.z);
    const surfaceY = Math.max(groundNow ?? -Infinity, waterNow ?? -Infinity);
    if (Number.isFinite(surfaceY)) {
      const minClearance = 0.95 + 1.65 * MathUtils.smoothstep(forwardSpeed, 10, 20);
      let floorY = surfaceY + minClearance;
      if (pos.y < surfaceY + 18 && forwardSpeed > 12) {
        // Look ahead along actual momentum. Account for the lowered outboard pod in a bank.
        const lead = Math.min(0.14, 9 / forwardSpeed);
        const x = pos.x + this.velocity.x * lead, z = pos.z + this.velocity.z * lead;
        const next = Math.max(this.#groundAt(x, z) ?? surfaceY, this.#waterLevelAt(x, z) ?? -Infinity);
        const bank = Math.abs(Math.sin(this.#roll)) * 4.2;
        floorY = Math.max(floorY, next + Math.max(1, bank));
      }
      if (pos.y < floorY) {
        pos.y = floorY;
        if (this.velocity.y < 0) this.velocity.y = 0;
      } else if (forwardSpeed > 20 && pos.y < floorY + 5.0 && this.velocity.y < 0) {
        // Gentle terrain-skimming lift cushion at high speed
        const t = 1 - (pos.y - floorY) / 5.0;
        this.velocity.y = MathUtils.damp(this.velocity.y, Math.max(0, this.velocity.y), 6.0 * t, dt);
      }
    }

    const ceiling = Math.max(this.#maxHeight + 800, 2600);
    if (pos.y > ceiling) {
      pos.y = ceiling;
      if (this.velocity.y > 0) this.velocity.y = 0;
    }
  }

  #refreshAgl() {
    const position = this.root.position;
    this.#aglCache.refresh(position.x, position.y, position.z, this.#groundAt, this.#waterLevelAt);
  }

  #updateAxes(yaw: number) {
    this.#forwardVec.set(-Math.sin(yaw), 0, -Math.cos(yaw));
    this.#rightVec.set(Math.cos(yaw), 0, -Math.sin(yaw));
  }

  #snapChaseCamera() {
    this.#cameraYaw = this.#yaw;
    this.#orbit = false;
    this.#orbitYaw = this.#orbitPitch = 0;
    this.#updateAxes(this.#yaw);
    this.chasePosition
      .copy(this.root.position)
      .addScaledVector(this.#forwardVec, -11.5);
    this.chasePosition.y += 3.6;
    this.#chaseTarget
      .copy(this.root.position)
      .addScaledVector(this.#forwardVec, 3.2);
    this.#chaseTarget.y += 1.55;
    this.#chaseMatrix.lookAt(this.chasePosition, this.#chaseTarget, new Vector3(0, 1, 0));
    this.chaseQuaternion.setFromRotationMatrix(this.#chaseMatrix);
  }

  #switchAction(next: AnimationAction, fade = 0.34) {
    if (this.#currentAction === next) return;
    next.stop();
    next.reset();
    next.setEffectiveWeight(1);
    next.fadeIn(fade);
    next.play();
    this.#currentAction.fadeOut(fade);
    this.#currentAction = next;
  }

  #updateBankClipWeights(dt: number) {
    const bankAmount = this.#state === "flying" ? MathUtils.clamp(Math.abs(this.#roll) / 0.55, 0, 1) * 0.45 : 0;
    if (this.#bankLeftAction) {
      const target = this.#roll > 0.05 ? bankAmount : 0;
      this.#bankLeftAction.setEffectiveWeight(MathUtils.damp(this.#bankLeftAction.getEffectiveWeight(), target, 6.0, dt));
    }
    if (this.#bankRightAction) {
      const target = this.#roll < -0.05 ? bankAmount : 0;
      this.#bankRightAction.setEffectiveWeight(MathUtils.damp(this.#bankRightAction.getEffectiveWeight(), target, 6.0, dt));
    }
  }

  #ensureAudio() {
    if (typeof window === "undefined") return;
    if (!this.#audioContext) {
      const Ctor = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!Ctor) return;
      this.#audioContext = new Ctor();
    }
    if (this.#audioContext.state === "suspended") {
      void this.#audioContext.resume().catch(() => undefined);
    }
    this.#audio ??= createFlightAudio(this.#audioContext);
  }

  #silenceAudio() {
    this.#audio?.silence();
  }
}

function limitAtEdge(v: number, position: number, min: number, max: number) {
  const remaining = Math.max(0, v < 0 ? position - min : max - position);
  // Include a 0.4 s glide-out in the stopping distance: d = v^2 / 56 + 0.4v.
  return Math.sign(v) * Math.min(Math.abs(v), Math.sqrt(56 * remaining + 11.2 ** 2) - 11.2);
}
