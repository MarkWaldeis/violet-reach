import {
  AdditiveBlending,
  AnimationAction,
  AnimationClip,
  AnimationMixer,
  BufferAttribute,
  BufferGeometry,
  CanvasTexture,
  Color,
  CylinderGeometry,
  DirectionalLight,
  Euler,
  Group,
  HemisphereLight,
  LoopOnce,
  LoopRepeat,
  MathUtils,
  Mesh,
  MeshBasicMaterial,
  MeshStandardMaterial,
  Object3D,
  PerspectiveCamera,
  PointLight,
  Points,
  PointsMaterial,
  Quaternion,
  Scene,
  Sprite,
  SpriteMaterial,
  SRGBColorSpace,
  Texture,
  Vector3,
  type WebGPURenderer,
} from "three/webgpu";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import {
  resolveAircraftCollision,
  type GroundSampler,
  type WaterSampler,
} from "./aircraft-controller.ts";
import type { Bounds } from "./slice.ts";
import { constrainBridge, walkwayHeight, type Walkway } from "./walkways.ts";

export const PLAYER_EYE_HEIGHT = 1.68;
export const WALK_SPEED = 5.2;
export const SPRINT_SPEED = 9.2;
export const WADE_SPEED_FACTOR = 0.72;
export const JUMP_SPEED = 5.4;
export const GRAVITY = 15.0;
export const MOUSE_SENSITIVITY = 0.00215;
export const MAGAZINE_SIZE = 24;
export const FIRE_INTERVAL = 0.34;
export const DEFAULT_VIEWMODEL_FOV = 52;

const MODEL_EYE = new Vector3(0, 1.55, 0.02);
const DEFAULT_VIEWMODEL_OFFSET = new Vector3(-0.03, -0.04, -0.20);
const DEFAULT_VIEWMODEL_YAW = -0.175;
const DEFAULT_UNARMED_VIEWMODEL_OFFSET = new Vector3(0.0, 0.085, -0.04);
const DEFAULT_UNARMED_VIEWMODEL_YAW = 0.0;

export interface FootMovementInput {
  position: Vector3;
  velocity: Vector3;
  verticalVelocity: number;
  grounded: boolean;
  yaw: number;
  forward: number;
  right: number;
  sprint: boolean;
  jump: boolean;
  dt: number;
  bounds: Bounds;
  groundAt: GroundSampler;
  waterLevelAt: WaterSampler;
  walkways?: readonly Walkway[];
  aircraftCollider?: { x: number; z: number; yaw: number; active: boolean };
}

export interface FootMovementResult {
  verticalVelocity: number;
  grounded: boolean;
  moving: boolean;
  sprinting: boolean;
  inWater: boolean;
}

/** Pure step function for on-foot 3D terrain walking, jumping, wading, and world clamping. */
export function stepFootMovement(input: FootMovementInput): FootMovementResult {
  const { position, velocity, yaw, forward, right, sprint, jump, dt, bounds, groundAt, waterLevelAt, aircraftCollider } = input;
  let { verticalVelocity, grounded } = input;

  const { x, z } = position;
  const deck = input.walkways && walkwayHeight(input.walkways, x, z, position.y);
  const groundHere = deck ?? groundAt(x, z);
  const waterHere = waterLevelAt(position.x, position.z);
  const inWater = waterHere !== undefined && (groundHere === undefined || groundHere < waterHere - 0.15);

  const wishDirX = -Math.sin(yaw) * forward + Math.cos(yaw) * right;
  const wishDirZ = -Math.cos(yaw) * forward - Math.sin(yaw) * right;
  const wishLen = Math.hypot(wishDirX, wishDirZ);
  const nx = wishLen > 0.001 ? wishDirX / wishLen : 0;
  const nz = wishLen > 0.001 ? wishDirZ / wishLen : 0;
  const moving = wishLen > 0.001;

  const baseSpeed = sprint ? SPRINT_SPEED : WALK_SPEED;
  const targetSpeed = inWater ? baseSpeed * WADE_SPEED_FACTOR : baseSpeed;
  const accel = grounded ? 14.0 : 4.5;
  velocity.x = MathUtils.damp(velocity.x, nx * targetSpeed, accel, dt);
  velocity.z = MathUtils.damp(velocity.z, nz * targetSpeed, accel, dt);

  if (grounded && jump) {
    verticalVelocity = JUMP_SPEED;
    grounded = false;
  }

  const nextX = MathUtils.clamp(position.x + velocity.x * dt, bounds.minX + 4, bounds.maxX - 4);
  const nextZ = MathUtils.clamp(position.z + velocity.z * dt, bounds.minZ + 4, bounds.maxZ - 4);
  position.x = nextX;
  position.z = nextZ;

  if (aircraftCollider?.active) {
    resolveAircraftCollision(position, aircraftCollider, aircraftCollider.yaw);
  }

  if (input.walkways) constrainBridge(input.walkways, x, z, position.y, position);
  const nextDeck = input.walkways && walkwayHeight(input.walkways, position.x, position.z, position.y);
  const nextGround = groundAt(position.x, position.z);
  const nextWater = waterLevelAt(position.x, position.z);
  const floorY = Math.max(
    nextGround ?? -Infinity,
    nextDeck ?? -Infinity,
    nextWater !== undefined ? nextWater - 0.55 : -Infinity,
  );

  if (!grounded) {
    verticalVelocity -= GRAVITY * dt;
    position.y += verticalVelocity * dt;
    if (Number.isFinite(floorY) && position.y <= floorY) {
      position.y = floorY;
      verticalVelocity = 0;
      grounded = true;
    }
  } else if (Number.isFinite(floorY)) {
    position.y = floorY;
  }

  return {
    verticalVelocity,
    grounded,
    moving: moving && grounded,
    sprinting: moving && sprint && grounded,
    inWater,
  };
}

function makeFlashTexture(): CanvasTexture {
  const canvas = document.createElement("canvas");
  canvas.width = 128;
  canvas.height = 128;
  const ctx = canvas.getContext("2d")!;
  const gradient = ctx.createRadialGradient(64, 64, 0, 64, 64, 64);
  gradient.addColorStop(0.0, "rgba(255,255,255,1)");
  gradient.addColorStop(0.18, "rgba(226,210,255,0.96)");
  gradient.addColorStop(0.42, "rgba(168,105,255,0.58)");
  gradient.addColorStop(0.72, "rgba(86,194,255,0.18)");
  gradient.addColorStop(1.0, "rgba(0,0,0,0)");
  ctx.fillStyle = gradient;
  ctx.fillRect(0, 0, 128, 128);
  const texture = new CanvasTexture(canvas);
  texture.colorSpace = SRGBColorSpace;
  return texture;
}

interface Tracer {
  mesh: Mesh;
  material: MeshBasicMaterial;
  age: number;
  lifetime: number;
}

interface Burst {
  points: Points;
  geometry: BufferGeometry;
  material: PointsMaterial;
  velocities: Float32Array;
  age: number;
  lifetime: number;
}

export type WeaponStateLabel = "bereit" | "nachladen" | "ausrüsten" | "leer" | "ohne Waffe";

export interface FpsPlayerSnapshot {
  position: [number, number, number];
  yaw: number;
  pitch: number;
  grounded: boolean;
  ammo: number;
  magazineSize: number;
  reloading: boolean;
  equipActive: boolean;
  unarmedMode: boolean;
  unarmedBlend: number;
  weaponVisible: boolean;
  weaponState: WeaponStateLabel;
}

export interface FpsPlayerOptions {
  modelUrl?: string;
  mainScene: Scene;
  viewmodelScene?: Scene;
  viewmodelCamera?: PerspectiveCamera;
  bounds: Bounds;
  groundAt: GroundSampler;
  waterLevelAt: WaterSampler;
  renderer?: WebGPURenderer;
  sunDirection?: Vector3;
  sunColor?: Color | string | number;
  skyFillColor?: Color | string | number;
  groundFillColor?: Color | string | number;
  startX: number;
  startZ: number;
  startYaw: number;
  startPitch?: number;
  aspect?: number;
}

export class FpsPlayer {
  readonly position = new Vector3();
  readonly velocity = new Vector3();
  readonly cameraPosition = new Vector3();
  readonly cameraQuaternion = new Quaternion();
  walkways: readonly Walkway[] = [];

  #mainScene: Scene;
  #bounds: Bounds;
  #groundAt: GroundSampler;
  #waterLevelAt: WaterSampler;

  #viewmodelScene: Scene;
  #viewmodelCamera: PerspectiveCamera;
  #modelFrame = new Group();
  #mixer: AnimationMixer;
  #equipAction: AnimationAction;
  #fireAction: AnimationAction;
  #idleAction: AnimationAction;
  #reloadAction: AnimationAction;
  #walkAction: AnimationAction;
  #unarmedWalkAction: AnimationAction;
  #unarmedIdleAction: AnimationAction;
  #rifleObject?: Object3D;
  #ammoObject?: Object3D;
  #muzzleAnchor = new Object3D();
  #flashSprite: Sprite;
  #flashMaterial: SpriteMaterial;
  #flashLight: PointLight;
  #flashAge = Infinity;
  #flashLifetime = 0.18;

  #tracerGeometry = new CylinderGeometry(0.009, 0.009, 1, 6, 1, true);
  #tracerBaseMaterial = new MeshBasicMaterial({
    color: 0xb98cff,
    transparent: true,
    opacity: 0.82,
    blending: AdditiveBlending,
    depthWrite: false,
  });
  #tracers: Tracer[] = [];
  #bursts: Burst[] = [];

  #yaw = 0;
  #pitch = 0;
  #verticalVelocity = 0;
  #grounded = true;
  #ammo = MAGAZINE_SIZE;
  #reloading = false;
  #equipActive = true;
  #unarmedMode = false;
  #unarmedBlend = 0;
  #walkBlend = 0;
  #baseWeight = 0;
  #firePoseWeight = 0;
  #nextFireTime = 0;
  #recoilPitch = 0;
  #recoilYaw = 0;
  #swayX = 0;
  #swayY = 0;
  #bobPhase = 0;

  #audioContext: AudioContext | null = null;
  #eyeOffsetVec = new Vector3();
  #cameraEuler = new Euler(0, 0, 0, "YXZ");

  private constructor(
    fpsModel: Group,
    animations: AnimationClip[],
    options: FpsPlayerOptions,
  ) {
    this.#mainScene = options.mainScene;
    this.#bounds = options.bounds;
    this.#groundAt = options.groundAt;
    this.#waterLevelAt = options.waterLevelAt;

    this.#viewmodelScene = options.viewmodelScene ?? new Scene();
    this.#viewmodelScene.environment = options.mainScene.environment;
    this.#viewmodelScene.environmentIntensity = 0.65;
    this.#viewmodelCamera = options.viewmodelCamera ?? new PerspectiveCamera(DEFAULT_VIEWMODEL_FOV, options.aspect ?? 16 / 9, 0.015, 12);
    this.#viewmodelCamera.rotation.order = "YXZ";
    if (!this.#viewmodelCamera.parent) this.#viewmodelScene.add(this.#viewmodelCamera);

    // Match the world sun & sky fill in the isolated viewmodel overlay scene
    const skyFill = new Color(options.skyFillColor ?? 0xb8cbe0);
    const groundFill = new Color(options.groundFillColor ?? 0x8d8072);
    const hemi = new HemisphereLight(skyFill, groundFill, 1.05);
    const sun = new DirectionalLight(new Color(options.sunColor ?? 0xffe7c4), 2.35);
    sun.position.copy(options.sunDirection ?? new Vector3(-0.56, 0.52, -0.62).normalize()).multiplyScalar(100);
    const violetFill = new DirectionalLight(0x8b67d8, 0.48);
    violetFill.position.set(18, 12, -20);
    this.#viewmodelScene.add(hemi, sun, violetFill);

    const viewmodelFill = new PointLight(0xd9ccff, 0.65, 2.2, 1.8);
    viewmodelFill.position.set(0.24, -0.04, 0.14);
    this.#viewmodelCamera.add(viewmodelFill);

    const maxAnisotropy = options.renderer ? Math.min(8, options.renderer.getMaxAnisotropy()) : 4;
    fpsModel.traverse((object) => {
      const mesh = object as Mesh;
      if (!mesh.isMesh) return;
      mesh.frustumCulled = false;
      mesh.castShadow = false;
      mesh.receiveShadow = false;
      const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      for (const material of materials) {
        const std = material as MeshStandardMaterial | undefined;
        if (!std?.isMeshStandardMaterial) continue;
        std.envMapIntensity = 0.72;
        std.roughness = Math.max(0.32, std.roughness);
        for (const tex of [std.map, std.normalMap, std.roughnessMap, std.metalnessMap] as Array<Texture | null | undefined>) {
          if (tex) {
            tex.anisotropy = maxAnisotropy;
            tex.needsUpdate = true;
          }
        }
      }
    });

    this.#modelFrame.name = "FPS_Viewmodel_Frame";
    this.#modelFrame.add(fpsModel);
    this.#viewmodelCamera.add(this.#modelFrame);
    this.#applyViewmodelFrame(0);

    this.#mixer = new AnimationMixer(fpsModel);
    const clips = new Map(animations.map((clip) => [clip.name, clip]));
    const requiredClips = [
      "AN_FPS_Equip_Rifle",
      "AN_FPS_Rifle_Fire",
      "AN_FPS_Rifle_Idle",
      "AN_FPS_Rifle_Reload",
      "AN_FPS_Rifle_Walk",
      "AN_FPS_Unarmed_Walk",
    ];
    for (const clipName of requiredClips) {
      if (!clips.has(clipName)) throw new Error(`FPS-Animation fehlt: ${clipName}`);
    }

    this.#equipAction = this.#mixer.clipAction(clips.get("AN_FPS_Equip_Rifle")!);
    this.#fireAction = this.#mixer.clipAction(clips.get("AN_FPS_Rifle_Fire")!);
    this.#idleAction = this.#mixer.clipAction(clips.get("AN_FPS_Rifle_Idle")!);
    this.#reloadAction = this.#mixer.clipAction(clips.get("AN_FPS_Rifle_Reload")!);
    this.#walkAction = this.#mixer.clipAction(clips.get("AN_FPS_Rifle_Walk")!);
    this.#unarmedWalkAction = this.#mixer.clipAction(clips.get("AN_FPS_Unarmed_Walk")!);

    const unarmedIdleClip = clips.get("AN_FPS_Unarmed_Walk")!.clone();
    unarmedIdleClip.name = "AN_FPS_Unarmed_IdlePose";
    this.#unarmedIdleAction = this.#mixer.clipAction(unarmedIdleClip);

    for (const action of [this.#equipAction, this.#fireAction, this.#reloadAction]) {
      action.setLoop(LoopOnce, 1);
      action.clampWhenFinished = true;
    }
    this.#idleAction.setLoop(LoopRepeat, Infinity);
    this.#walkAction.setLoop(LoopRepeat, Infinity);
    this.#unarmedWalkAction.setLoop(LoopRepeat, Infinity);
    this.#unarmedIdleAction.setLoop(LoopRepeat, Infinity);
    this.#unarmedIdleAction.timeScale = 0.0001;
    this.#unarmedIdleAction.time = 0;

    this.#idleAction.play();
    this.#walkAction.play();
    this.#unarmedWalkAction.play();
    this.#unarmedIdleAction.play();
    this.#idleAction.setEffectiveWeight(0);
    this.#walkAction.setEffectiveWeight(0);
    this.#unarmedWalkAction.setEffectiveWeight(0);
    this.#unarmedIdleAction.setEffectiveWeight(0);
    this.#equipAction.setEffectiveWeight(1);
    this.#equipAction.play();

    this.#mixer.addEventListener("finished", (event) => {
      const action = (event as unknown as { action: AnimationAction }).action;
      if (action === this.#reloadAction) this.#finishReload();
      if (action === this.#equipAction) {
        this.#equipActive = false;
        this.#equipAction.fadeOut(0.16);
      }
      if (action === this.#fireAction) this.#fireAction.fadeOut(0.08);
    });

    this.#rifleObject = fpsModel.getObjectByName("Weapon_Pulse_Rifle");
    this.#ammoObject = fpsModel.getObjectByName("Ammo_Crystal_Cell");
    this.#muzzleAnchor.name = "MuzzleAnchor";
    if (this.#rifleObject) {
      this.#rifleObject.add(this.#muzzleAnchor);
      this.#muzzleAnchor.position.set(-0.43, 0, 0);
    } else {
      this.#viewmodelCamera.add(this.#muzzleAnchor);
      this.#muzzleAnchor.position.set(0.05, -0.18, -0.72);
    }

    this.#flashMaterial = new SpriteMaterial({
      map: makeFlashTexture(),
      color: 0xd8c2ff,
      transparent: true,
      opacity: 0,
      blending: AdditiveBlending,
      depthWrite: false,
      depthTest: false,
    });
    this.#flashSprite = new Sprite(this.#flashMaterial);
    this.#flashSprite.renderOrder = 30;
    this.#flashSprite.scale.setScalar(0.001);
    this.#muzzleAnchor.add(this.#flashSprite);
    this.#flashLight = new PointLight(0xa986ff, 0, 4.5, 2.0);
    this.#muzzleAnchor.add(this.#flashLight);

    this.teleport(options.startX, options.startZ, options.startYaw, options.startPitch ?? -0.02);
  }

  static async load(options: FpsPlayerOptions): Promise<FpsPlayer> {
    const loader = new GLTFLoader();
    const url = options.modelUrl ?? new URL("./player/fps_viewmodel.glb", location.href).href;
    const gltf = await loader.loadAsync(url);
    return new FpsPlayer(gltf.scene, gltf.animations, options);
  }

  get yaw(): number { return this.#yaw; }
  get pitch(): number { return this.#pitch; }
  get ammo(): number { return this.#ammo; }
  get reloading(): boolean { return this.#reloading; }
  get equipActive(): boolean { return this.#equipActive; }
  get unarmedMode(): boolean { return this.#unarmedMode; }

  get weaponState(): WeaponStateLabel {
    if (this.#unarmedMode) return "ohne Waffe";
    if (this.#equipActive) return "ausrüsten";
    if (this.#reloading) return "nachladen";
    if (this.#ammo === 0) return "leer";
    return "bereit";
  }

  setAspect(aspect: number) {
    if (Math.abs(this.#viewmodelCamera.aspect - aspect) < 0.0005) return;
    this.#viewmodelCamera.aspect = aspect;
    this.#viewmodelCamera.updateProjectionMatrix();
  }

  async warmup(renderer: WebGPURenderer) {
    this.#viewmodelScene.environment = this.#mainScene.environment;
    await renderer.compileAsync(this.#viewmodelScene, this.#viewmodelCamera);
  }

  teleport(x: number, z: number, yaw = this.#yaw, pitch = this.#pitch) {
    const clampedX = MathUtils.clamp(x, this.#bounds.minX + 4, this.#bounds.maxX - 4);
    const clampedZ = MathUtils.clamp(z, this.#bounds.minZ + 4, this.#bounds.maxZ - 4);
    const groundY = this.#groundAt(clampedX, clampedZ) ?? 0;
    const waterY = this.#waterLevelAt(clampedX, clampedZ);
    const deck = walkwayHeight(this.walkways, clampedX, clampedZ);
    const y = Math.max(groundY, deck ?? -Infinity, waterY !== undefined ? waterY - 0.55 : -Infinity);
    this.position.set(clampedX, y, clampedZ);
    this.velocity.set(0, 0, 0);
    this.#verticalVelocity = 0;
    this.#grounded = true;
    this.#yaw = yaw;
    this.#pitch = MathUtils.clamp(pitch, -1.42, 1.42);
    this.cameraPosition.set(clampedX, y + PLAYER_EYE_HEIGHT, clampedZ);
    this.cameraQuaternion.setFromEuler(this.#cameraEuler.set(this.#pitch, this.#yaw, 0, "YXZ"));
  }

  look(dx: number, dy: number) {
    this.#yaw -= dx * MOUSE_SENSITIVITY;
    this.#pitch = MathUtils.clamp(this.#pitch - dy * MOUSE_SENSITIVITY, -1.42, 1.42);
    this.#swayX = MathUtils.clamp(this.#swayX - dx * 0.000045, -0.015, 0.015);
    this.#swayY = MathUtils.clamp(this.#swayY + dy * 0.000045, -0.012, 0.012);
  }

  setUnarmedMode(next: boolean): boolean {
    if (this.#unarmedMode === next) return false;
    this.#unarmedMode = next;
    this.#fireAction.fadeOut(0.08);
    this.#firePoseWeight = 0;
    if (this.#reloading) {
      this.#reloading = false;
      this.#reloadAction.fadeOut(0.10);
    }
    if (next && this.#equipActive) {
      this.#equipActive = false;
      this.#equipAction.fadeOut(0.10);
    }
    if (!next) {
      this.#equipActive = true;
      this.#equipAction.stop();
      this.#equipAction.reset();
      this.#equipAction.setEffectiveWeight(1);
      this.#equipAction.play();
    }
    return true;
  }

  startReload(): boolean {
    if (this.#unarmedMode || this.#reloading || this.#ammo === MAGAZINE_SIZE || this.#equipActive) return false;
    this.#ensureAudio();
    this.#reloading = true;
    this.#reloadAction.stop();
    this.#reloadAction.reset();
    this.#reloadAction.setEffectiveWeight(1);
    this.#reloadAction.fadeIn(0.08);
    this.#reloadAction.play();
    this.#playReloadSound();
    return true;
  }

  tryFire(mainCamera: PerspectiveCamera, force = false): boolean {
    if (this.#unarmedMode || this.#reloading || this.#equipActive) return false;
    const now = performance.now() / 1000;
    if (!force && now < this.#nextFireTime) return false;
    if (this.#ammo <= 0) {
      this.startReload();
      return false;
    }
    this.#ensureAudio();
    this.#nextFireTime = now + FIRE_INTERVAL;
    this.#ammo -= 1;

    this.#fireAction.stop();
    this.#fireAction.reset();
    this.#fireAction.setEffectiveWeight(1);
    this.#fireAction.fadeIn(0.018);
    this.#fireAction.play();
    this.#firePoseWeight = 1;
    this.#playShotSound();

    this.#recoilPitch += 0.010 + Math.random() * 0.004;
    this.#recoilYaw += (Math.random() - 0.5) * 0.0035;

    this.#flashAge = 0;
    this.#flashMaterial.rotation = Math.random() * Math.PI * 2;
    this.#flashSprite.scale.setScalar(0.21 + Math.random() * 0.07);
    this.#flashLight.intensity = 3.8;

    const { end, hitSurface } = this.#shootRay(mainCamera);
    this.#syncViewmodelCamera(mainCamera);
    this.#muzzleAnchor.updateMatrixWorld(true);
    const muzzleLocal = this.#muzzleAnchor.getWorldPosition(new Vector3());
    const tracerStart = this.#visualMuzzleStart(muzzleLocal, mainCamera);
    this.#spawnTracer(tracerStart, end);
    if (hitSurface) this.#spawnImpact(end);

    if (this.#ammo === 0) this.startReload();
    return true;
  }

  update(
    dt: number,
    keys: ReadonlySet<string>,
    onFoot: boolean,
    aircraftCollider?: { x: number; z: number; yaw: number; active: boolean },
  ) {
    if (onFoot) {
      const arrowYaw = (keys.has("ArrowRight") ? 1 : 0) - (keys.has("ArrowLeft") ? 1 : 0);
      const arrowPitch = (keys.has("ArrowDown") ? 1 : 0) - (keys.has("ArrowUp") ? 1 : 0);
      if (arrowYaw !== 0 || arrowPitch !== 0) {
        this.#yaw -= arrowYaw * 1.4 * dt;
        this.#pitch = MathUtils.clamp(this.#pitch - arrowPitch * 1.2 * dt, -1.42, 1.42);
      }

      const forward = (keys.has("KeyW") ? 1 : 0) - (keys.has("KeyS") ? 1 : 0);
      const right = (keys.has("KeyD") ? 1 : 0) - (keys.has("KeyA") ? 1 : 0);
      const sprint = keys.has("ShiftLeft") || keys.has("ShiftRight");
      const jump = keys.has("Space");

      const step = stepFootMovement({
        position: this.position,
        velocity: this.velocity,
        verticalVelocity: this.#verticalVelocity,
        grounded: this.#grounded,
        yaw: this.#yaw,
        forward,
        right,
        sprint,
        jump,
        dt,
        bounds: this.#bounds,
        groundAt: this.#groundAt,
        waterLevelAt: this.#waterLevelAt,
        walkways: this.walkways,
        aircraftCollider,
      });
      this.#verticalVelocity = step.verticalVelocity;
      this.#grounded = step.grounded;

      this.cameraPosition.set(this.position.x, this.position.y + PLAYER_EYE_HEIGHT, this.position.z);
      this.#recoilPitch = MathUtils.damp(this.#recoilPitch, 0, 12.0, dt);
      this.#recoilYaw = MathUtils.damp(this.#recoilYaw, 0, 12.0, dt);
      this.cameraQuaternion.setFromEuler(
        this.#cameraEuler.set(this.#pitch + this.#recoilPitch, this.#yaw + this.#recoilYaw, 0, "YXZ"),
      );

      this.#updateAnimations(dt, step.moving, step.sprinting);
    }

    this.#updateEffects(dt);
  }

  syncOverlayCamera(mainCamera: PerspectiveCamera) {
    this.setAspect(mainCamera.aspect);
    this.#syncViewmodelCamera(mainCamera);
    this.#viewmodelScene.environment = this.#mainScene.environment;
  }

  snapshot(): FpsPlayerSnapshot {
    return {
      position: [this.position.x, this.position.y, this.position.z],
      yaw: this.#yaw,
      pitch: this.#pitch,
      grounded: this.#grounded,
      ammo: this.#ammo,
      magazineSize: MAGAZINE_SIZE,
      reloading: this.#reloading,
      equipActive: this.#equipActive,
      unarmedMode: this.#unarmedMode,
      unarmedBlend: this.#unarmedBlend,
      weaponVisible: this.#rifleObject?.visible ?? false,
      weaponState: this.weaponState,
    };
  }

  dispose() {
    for (const tracer of this.#tracers) {
      this.#mainScene.remove(tracer.mesh);
      tracer.material.dispose();
    }
    this.#tracers.length = 0;
    for (const burst of this.#bursts) {
      this.#mainScene.remove(burst.points);
      burst.geometry.dispose();
      burst.material.dispose();
    }
    this.#bursts.length = 0;
    this.#tracerGeometry.dispose();
    this.#tracerBaseMaterial.dispose();
    this.#flashMaterial.map?.dispose();
    this.#flashMaterial.dispose();
    this.#mixer.stopAllAction();
    if (this.#audioContext) {
      void this.#audioContext.close().catch(() => undefined);
      this.#audioContext = null;
    }
  }

  #syncViewmodelCamera(mainCamera: PerspectiveCamera) {
    this.#viewmodelCamera.position.set(0, 0, 0);
    this.#viewmodelCamera.quaternion.copy(mainCamera.quaternion);
    this.#viewmodelCamera.updateMatrixWorld(true);
  }

  #applyViewmodelFrame(dt: number, moving = false, sprinting = false) {
    this.#swayX = MathUtils.damp(this.#swayX, 0, 10, dt || 0.016);
    this.#swayY = MathUtils.damp(this.#swayY, 0, 10, dt || 0.016);
    if (moving) {
      this.#bobPhase += (dt || 0.016) * (sprinting ? 11.5 : 8.2);
    } else {
      this.#bobPhase = MathUtils.damp(this.#bobPhase, Math.round(this.#bobPhase / Math.PI) * Math.PI, 4, dt || 0.016);
    }
    const bobAmp = moving ? (sprinting ? 0.0085 : 0.005) : 0;
    const bobX = Math.cos(this.#bobPhase * 0.5) * bobAmp;
    const bobY = Math.abs(Math.sin(this.#bobPhase)) * -bobAmp;

    const blend = this.#unarmedBlend;
    const x = MathUtils.lerp(DEFAULT_VIEWMODEL_OFFSET.x, DEFAULT_UNARMED_VIEWMODEL_OFFSET.x, blend) + this.#swayX + bobX;
    const y = MathUtils.lerp(DEFAULT_VIEWMODEL_OFFSET.y, DEFAULT_UNARMED_VIEWMODEL_OFFSET.y, blend) + this.#swayY + bobY;
    const z = MathUtils.lerp(DEFAULT_VIEWMODEL_OFFSET.z, DEFAULT_UNARMED_VIEWMODEL_OFFSET.z, blend);
    const yawOffset = MathUtils.lerp(DEFAULT_VIEWMODEL_YAW, DEFAULT_UNARMED_VIEWMODEL_YAW, blend);

    this.#modelFrame.rotation.y = Math.PI + yawOffset;
    this.#eyeOffsetVec.copy(MODEL_EYE).applyEuler(this.#modelFrame.rotation);
    this.#modelFrame.position.copy(this.#eyeOffsetVec.negate());
    this.#modelFrame.position.x += x;
    this.#modelFrame.position.y += y;
    this.#modelFrame.position.z += z;
  }

  #updateAnimations(dt: number, moving: boolean, sprinting: boolean) {
    this.#mixer.update(dt);
    this.#firePoseWeight = Math.max(0, this.#firePoseWeight - dt * 2.75);
    this.#walkBlend = MathUtils.damp(this.#walkBlend, moving ? 1 : 0, 9.5, dt);
    this.#unarmedBlend = MathUtils.damp(this.#unarmedBlend, this.#unarmedMode ? 1 : 0, 7.5, dt);
    this.#applyViewmodelFrame(dt, moving, sprinting);

    const showWeapon = this.#unarmedBlend < 0.55;
    if (this.#rifleObject) this.#rifleObject.visible = showWeapon;
    if (this.#ammoObject) this.#ammoObject.visible = showWeapon;

    let targetBaseWeight = 1;
    if (!this.#unarmedMode && (this.#equipActive || this.#reloading)) targetBaseWeight = 0;
    else if (!this.#unarmedMode && this.#firePoseWeight > 0.01) targetBaseWeight = 0.18;
    this.#baseWeight = MathUtils.damp(this.#baseWeight, targetBaseWeight, 9.0, dt);

    const rifleWeight = this.#baseWeight * (1 - this.#unarmedBlend);
    const freeHandWeight = this.#baseWeight * this.#unarmedBlend;
    this.#idleAction.setEffectiveWeight(rifleWeight * (1 - this.#walkBlend));
    this.#walkAction.setEffectiveWeight(rifleWeight * this.#walkBlend);
    this.#walkAction.timeScale = sprinting ? 1.25 : 1.0;
    this.#unarmedIdleAction.setEffectiveWeight(freeHandWeight * (1 - this.#walkBlend));
    this.#unarmedWalkAction.setEffectiveWeight(freeHandWeight * this.#walkBlend);
    this.#unarmedWalkAction.timeScale = sprinting ? 1.25 : 1.0;
  }

  #finishReload() {
    this.#ammo = MAGAZINE_SIZE;
    this.#reloading = false;
    this.#reloadAction.fadeOut(0.14);
  }

  #shootRay(mainCamera: PerspectiveCamera) {
    mainCamera.updateMatrixWorld(true);
    const origin = mainCamera.getWorldPosition(new Vector3());
    const direction = mainCamera.getWorldDirection(new Vector3()).normalize();
    const maxDist = 160;
    const step = 1.5;

    let prevD = 0;
    let hitSurface = false;
    let hitDist = maxDist;

    for (let d = step; d <= maxDist; d += step) {
      const px = origin.x + direction.x * d;
      const py = origin.y + direction.y * d;
      const pz = origin.z + direction.z * d;
      const groundY = this.#groundAt(px, pz);
      const waterY = this.#waterLevelAt(px, pz);
      const surfaceY = Math.max(groundY ?? -Infinity, waterY ?? -Infinity);
      if (Number.isFinite(surfaceY) && py <= surfaceY) {
        let lo = prevD;
        let hi = d;
        for (let iter = 0; iter < 5; iter++) {
          const mid = 0.5 * (lo + hi);
          const mx = origin.x + direction.x * mid;
          const my = origin.y + direction.y * mid;
          const mz = origin.z + direction.z * mid;
          const ms = Math.max(this.#groundAt(mx, mz) ?? -Infinity, this.#waterLevelAt(mx, mz) ?? -Infinity);
          if (my <= ms) hi = mid;
          else lo = mid;
        }
        hitDist = hi;
        hitSurface = true;
        break;
      }
      prevD = d;
    }

    const end = origin.clone().addScaledVector(direction, hitDist);
    return { end, hitSurface };
  }

  #visualMuzzleStart(muzzleLocal: Vector3, mainCamera: PerspectiveCamera) {
    const viewmodelNdc = muzzleLocal.clone().project(this.#viewmodelCamera);
    const nearPoint = new Vector3(viewmodelNdc.x, viewmodelNdc.y, -1).unproject(mainCamera);
    const farPoint = new Vector3(viewmodelNdc.x, viewmodelNdc.y, 1).unproject(mainCamera);
    const rayDirection = farPoint.sub(nearPoint).normalize();
    const camPos = mainCamera.getWorldPosition(new Vector3());
    const camDir = mainCamera.getWorldDirection(new Vector3()).normalize();
    const depth = Math.max(0.35, muzzleLocal.dot(camDir));
    return camPos.addScaledVector(rayDirection, depth);
  }

  #spawnTracer(start: Vector3, end: Vector3) {
    const direction = end.clone().sub(start);
    const length = direction.length();
    if (length < 0.05) return;
    direction.normalize();
    const material = this.#tracerBaseMaterial.clone();
    const mesh = new Mesh(this.#tracerGeometry, material);
    mesh.position.copy(start).lerp(end, 0.5);
    mesh.quaternion.setFromUnitVectors(new Vector3(0, 1, 0), direction);
    mesh.scale.set(1, length, 1);
    mesh.renderOrder = 10;
    this.#mainScene.add(mesh);
    this.#tracers.push({ mesh, material, age: 0, lifetime: 0.18 });
  }

  #spawnImpact(point: Vector3) {
    const count = 16;
    const positions = new Float32Array(count * 3);
    const velocities = new Float32Array(count * 3);
    for (let i = 0; i < count; i++) {
      positions[i * 3 + 0] = point.x;
      positions[i * 3 + 1] = point.y + 0.04;
      positions[i * 3 + 2] = point.z;
      const angle = Math.random() * Math.PI * 2;
      const speed = 0.65 + Math.random() * 1.65;
      velocities[i * 3 + 0] = Math.cos(angle) * speed;
      velocities[i * 3 + 1] = 1.4 + Math.random() * 2.4;
      velocities[i * 3 + 2] = Math.sin(angle) * speed;
    }
    const geometry = new BufferGeometry();
    geometry.setAttribute("position", new BufferAttribute(positions, 3));
    const material = new PointsMaterial({
      color: 0xcdb2ff,
      size: 0.085,
      transparent: true,
      opacity: 0.9,
      blending: AdditiveBlending,
      depthWrite: false,
    });
    const points = new Points(geometry, material);
    points.renderOrder = 11;
    this.#mainScene.add(points);
    this.#bursts.push({ points, geometry, material, velocities, age: 0, lifetime: 0.48 });
  }

  #updateEffects(dt: number) {
    if (this.#flashAge < this.#flashLifetime) {
      this.#flashAge += dt;
      const t = Math.min(1, this.#flashAge / this.#flashLifetime);
      this.#flashMaterial.opacity = Math.max(0, 1 - t);
      this.#flashLight.intensity = 3.8 * Math.max(0, 1 - t);
      if (t >= 1) {
        this.#flashSprite.scale.setScalar(0.001);
        this.#flashMaterial.opacity = 0;
        this.#flashLight.intensity = 0;
      }
    }

    for (let i = this.#tracers.length - 1; i >= 0; i--) {
      const tracer = this.#tracers[i];
      tracer.age += dt;
      const left = Math.max(0, 1 - tracer.age / tracer.lifetime);
      tracer.material.opacity = 0.82 * left;
      if (tracer.age >= tracer.lifetime) {
        this.#mainScene.remove(tracer.mesh);
        tracer.material.dispose();
        this.#tracers.splice(i, 1);
      }
    }

    for (let i = this.#bursts.length - 1; i >= 0; i--) {
      const burst = this.#bursts[i];
      burst.age += dt;
      const positions = burst.geometry.getAttribute("position") as BufferAttribute;
      for (let p = 0; p < positions.count; p++) {
        positions.array[p * 3 + 0] += burst.velocities[p * 3 + 0] * dt;
        positions.array[p * 3 + 1] += burst.velocities[p * 3 + 1] * dt;
        positions.array[p * 3 + 2] += burst.velocities[p * 3 + 2] * dt;
        burst.velocities[p * 3 + 1] -= 5.8 * dt;
      }
      positions.needsUpdate = true;
      burst.material.opacity = Math.max(0, 0.9 * (1 - burst.age / burst.lifetime));
      if (burst.age >= burst.lifetime) {
        this.#mainScene.remove(burst.points);
        burst.geometry.dispose();
        burst.material.dispose();
        this.#bursts.splice(i, 1);
      }
    }
  }

  #ensureAudio() {
    if (typeof window === "undefined") return;
    if (!this.#audioContext) {
      const Ctor = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (Ctor) this.#audioContext = new Ctor();
    }
    if (this.#audioContext?.state === "suspended") {
      void this.#audioContext.resume().catch(() => undefined);
    }
  }

  #playShotSound() {
    if (!this.#audioContext) return;
    const ctx = this.#audioContext;
    const t0 = ctx.currentTime;
    const osc = ctx.createOscillator();
    const filter = ctx.createBiquadFilter();
    const gain = ctx.createGain();
    osc.type = "sawtooth";
    osc.frequency.setValueAtTime(720, t0);
    osc.frequency.exponentialRampToValueAtTime(92, t0 + 0.105);
    filter.type = "lowpass";
    filter.frequency.setValueAtTime(2100, t0);
    filter.frequency.exponentialRampToValueAtTime(420, t0 + 0.11);
    gain.gain.setValueAtTime(0.0001, t0);
    gain.gain.exponentialRampToValueAtTime(0.105, t0 + 0.006);
    gain.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.12);
    osc.connect(filter);
    filter.connect(gain);
    gain.connect(ctx.destination);
    osc.start(t0);
    osc.stop(t0 + 0.13);
  }

  #playReloadSound() {
    if (!this.#audioContext) return;
    const ctx = this.#audioContext;
    for (const [offset, frequency, duration] of [[0.05, 310, 0.06], [1.18, 210, 0.07], [2.42, 390, 0.08]] as const) {
      const t0 = ctx.currentTime + offset;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "triangle";
      osc.frequency.setValueAtTime(frequency, t0);
      osc.frequency.exponentialRampToValueAtTime(frequency * 0.72, t0 + duration);
      gain.gain.setValueAtTime(0.0001, t0);
      gain.gain.exponentialRampToValueAtTime(0.055, t0 + 0.008);
      gain.gain.exponentialRampToValueAtTime(0.0001, t0 + duration);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(t0);
      osc.stop(t0 + duration + 0.02);
    }
  }
}
