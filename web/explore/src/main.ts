import "./style.css";
import { MathUtils, PCFShadowMap, PerspectiveCamera, Scene, SRGBColorSpace, WebGPUCoordinateSystem, WebGPURenderer } from "three/webgpu";
import { setupAtmosphere, SUN_COLOR_HEX, sunDirection } from "./atmosphere.ts";
import { waitForCloudAtlas } from "./sky-bodies.ts";
import { createPostProcessing, resolvePostConfig, resolveToneMapping } from "./post-processing.ts";
import { terrainMaterial, terrainReflectionMaterial, waitForGroundTextures } from "./ground-material.ts";
import { Navigation } from "./navigation.ts";
import { TerrainStream } from "./terrain-stream.ts";
import { WorkerTerrainMeshBuilder } from "./terrain-worker-builder.ts";
import { readJSON, sliceBoundsList, type Slice } from "./slice.ts";
import { sliceAssets } from "./slice-content.ts";
import { selectWater, waterSampler, type Hydrology } from "./hydrology.ts";
import { surfaceData } from "./surface-data.ts";
import { waitForWaterTextures, waterSurface } from "./water.ts";
import { bakeTerrainContacts } from "./terrain-contacts.ts";
import { HorizontalMirrorFrustum } from "./planar-mirror.ts";
import { compileSceneLayerTarget, warmQueue, warmScene } from "./scene-warmup.ts";
import { parseQAParams, qaFlag } from "./qa-params.ts";
import { FLY_CLEARANCE } from "./navigation.ts";
import { adapterInfo, FrameHistory, FrameStability, STABLE_FRAMES, trackTextures, type FrameRecord, type VRProbe } from "./qa-probe.ts";
import { freezeWorldTime, worldTimeFrozen } from "./world-time.ts";
import { GrassMacroSampler } from "./grass-macro.ts";
import { GRASS_QUALITY, GrassSystem, grassSectorSlotUpperBound } from "./grass-system.ts";
import { FarVegetation, parseFarvegPayload, resolveFarvegOptions } from "./far-vegetation.ts";
import { createLandmarkEffects, hasLandmarkEffects, validateSliceEffects } from "./landmark-effects.ts";
import { REFLECTION_LAYER } from "./quality.ts";
import { shareInstancedPipelines } from "./pipeline-sharing.ts";
import {
  AIRCRAFT_INTERACT_DISTANCE,
  smooth01,
  TransporterAircraft,
  type WaterSampler,
} from "./aircraft-controller.ts";
import { AircraftVfxSystem } from "./aircraft-vfx.ts";
import { loadFlightPlates } from "./aircraft-plasma.ts";
import { DEFAULT_VIEWMODEL_FOV, FpsPlayer, PLAYER_EYE_HEIGHT } from "./fps-player.ts";

const stage = document.querySelector<HTMLElement>("#stage")!;
const status = document.querySelector<HTMLElement>("#status")!;
const mode = document.querySelector<HTMLElement>("#mode")!;
const rendererLabel = document.querySelector<HTMLElement>("#backend")!;
const coordinates = document.querySelector<HTMLElement>("#coordinates")!;
const heading = document.querySelector<HTMLElement>("#heading")!;
const flightControls = document.querySelector<HTMLElement>("#flight-controls")!;
const keysPrimary = document.querySelector<HTMLElement>("#keys-primary")!;
const keysSecondaryMain = document.querySelector<HTMLElement>("#keys-secondary-main")!;
const interactPrompt = document.querySelector<HTMLElement>("#interact-prompt")!;
const weaponPanel = document.querySelector<HTMLElement>("#weapon-panel")!;
const ammoElement = document.querySelector<HTMLElement>("#ammo")!;
const weaponStateElement = document.querySelector<HTMLElement>("#weapon-state")!;
const flightHud = document.querySelector<HTMLElement>("#flight-hud")!;
const flightSpeedElement = document.querySelector<HTMLElement>("#flight-speed")!;
const flightAltElement = document.querySelector<HTMLElement>("#flight-alt")!;
const flightPhaseElement = document.querySelector<HTMLElement>("#flight-phase")!;
const terrainLabel = document.querySelector<HTMLElement>("#terrain-label")!;
const telemetry = document.querySelector<HTMLElement>("#telemetry")!;
const streamStatus = document.querySelector<HTMLElement>("#stream-status")!;
const lockLabel = document.querySelector<HTMLElement>("#look-label")!;
const toggle = document.querySelector<HTMLButtonElement>("#toggle")!;
const reset = document.querySelector<HTMLButtonElement>("#reset")!;
const params = new URLSearchParams(location.search);
const controls = new Set([
  "KeyW", "KeyA", "KeyS", "KeyD", "KeyQ", "KeyE", "KeyF", "KeyR", "KeyC", "KeyX", "KeyM",
  "Digit1", "Digit2", "Space", "ControlLeft", "ControlRight",
  "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "ShiftLeft", "ShiftRight",
]);

const loadStart = performance.now();
const loadStages: Record<string, number> = {};
let loadMark = loadStart;
const mark = (name: string) => { const now = performance.now(); loadStages[name] = Math.round(now - loadMark); loadMark = now; };


type ReflectionBaseNode = {
  getVirtualCamera: (camera: PerspectiveCamera) => PerspectiveCamera;
  getRenderTarget: (camera: PerspectiveCamera) => unknown;
};

function waterReflectionRenderTarget(water: { userData: Record<string, unknown> } | undefined, camera: PerspectiveCamera) {
  const reflection = water?.userData.reflector as { reflector?: ReflectionBaseNode } | undefined;
  const base = reflection?.reflector;
  if (!base) return undefined;
  return base.getRenderTarget(base.getVirtualCamera(camera));
}

async function main() {
  const qa = parseQAParams(params);
  const { quality } = qa;
  const interactiveMode = params.has("player") || (!qa.cam && !params.has("noplayer"));
  if (!qa.hud) document.documentElement.dataset.hud = "off";
  if (qa.freeze) freezeWorldTime();
  const postWillRun = resolvePostConfig(quality, params).enabled;
  const renderer = new WebGPURenderer({
    antialias: !postWillRun,
    forceWebGL: params.has("webgl"),
  });
  const textures = trackTextures(renderer.info);
  await renderer.init();
  shareInstancedPipelines(renderer);
  if (params.has("buildlog")) installBuildLog(renderer);
  (window as unknown as { __renderer?: unknown }).__renderer = renderer;
  mark("rendererInit");

  const backend = renderer.coordinateSystem === WebGPUCoordinateSystem ? "WebGPU" : "WebGL2";
  const adapter = backend === "WebGPU" ? await adapterInfo(renderer.backend).catch(() => null) : null;
  const tone = resolveToneMapping(params);
  renderer.setPixelRatio(Math.min(devicePixelRatio, quality.pixelRatio));
  renderer.toneMapping = tone.toneMapping;
  renderer.toneMappingExposure = tone.exposure;
  renderer.outputColorSpace = SRGBColorSpace;
  renderer.shadowMap.enabled = quality.shadows;
  renderer.shadowMap.type = PCFShadowMap;
  const canvas = renderer.domElement;
  canvas.tabIndex = 0;
  canvas.setAttribute("aria-label", "3D-Gelände, steuerbar per Tastatur und Maus");
  stage.appendChild(canvas);
  rendererLabel.textContent = backend;

  const scene = new Scene();
  const atmosphere = setupAtmosphere(scene, quality, qa.atmosphere);
  const camera = new PerspectiveCamera(qa.fov, 1, 0.25, 10000);
  const viewmodelScene = interactiveMode ? new Scene() : undefined;
  const viewmodelCamera = interactiveMode ? new PerspectiveCamera(DEFAULT_VIEWMODEL_FOV, 16 / 9, 0.015, 12) : undefined;
  if (viewmodelScene && viewmodelCamera) {
    viewmodelCamera.rotation.order = "YXZ";
    viewmodelScene.add(viewmodelCamera);
    viewmodelScene.visible = false;
  }
  const post = createPostProcessing(
    renderer,
    scene,
    camera,
    quality,
    params,
    viewmodelScene && viewmodelCamera ? { scene: viewmodelScene, camera: viewmodelCamera } : undefined,
  );
  const compileQueue = warmQueue(renderer, scene, camera, (name, ms) => { loadStages[`compile:${name}`] = ms; });
  let slice: Slice | undefined;
  if (!params.has("demo") && !params.has("terrain")) {
    const response = await fetch(new URL("./slice.json", location.href));
    if (response.ok) slice = await response.json() as Slice;
    else if (response.status !== 404) throw new Error(`slice.json: HTTP ${response.status}`);
  }
  const effectBounds = slice ? sliceBoundsList(slice) : undefined;
  const effectConfig = slice?.effects === undefined ? undefined : validateSliceEffects(slice.effects, effectBounds);
  const manifest = params.get("terrain") ?? (slice ? "./terrain/manifest.json" : "./demo-terrain/manifest.json");
  terrainLabel.textContent = slice ? "Spiegelsee · Phase-2-Ausschnitt" : params.has("terrain") ? "Höhenkartenvorschau" : "Testlandschaft";
  document.querySelector("#phase")!.textContent = slice ? "PHASE 2 · SPIEGELSEE-AUSSCHNITT" : params.has("terrain") ? "GELÄNDEVORSCHAU" : "DEMO · TESTLANDSCHAFT";
  status.textContent = "Boden- und Wassertexturen werden geladen …";
  await Promise.all([waitForGroundTextures(), waitForWaterTextures()]);
  mark("textures");
  compileQueue.add(atmosphere.clouds, "sky");
  const groundMaterial = terrainMaterial(undefined, undefined, { shoreSubmergedFade: qa.shoreWetFade });
  const reflTerrainMaterial = terrainReflectionMaterial();
  const terrain = await TerrainStream.open(new URL(manifest, location.href), groundMaterial, {
    reliefRefine: qa.reliefRefine,
    terrainMesh: qa.terrainMesh,
    reflectionMaterial: reflTerrainMaterial,
    exploreAllTerrain: interactiveMode,
    meshBuilder: qa.terrainWorker ? new WorkerTerrainMeshBuilder() : undefined,
  });
  mark("terrainOpen");
  scene.add(terrain.group);
  compileQueue.add(terrain.group, "terrain");
  const reflectionStats = { passes: 0, triangles: 0, drawCalls: 0 };
  let reflectionSample: { triangles: number; drawCalls: number } | null = null;
  const observeReflectionPass = (active: boolean) => {
    if (active) {
      reflectionSample = { triangles: renderer.info.render.triangles, drawCalls: renderer.info.render.drawCalls };
      return;
    }
    if (reflectionSample) {
      reflectionStats.passes++;
      reflectionStats.triangles += Math.max(0, renderer.info.render.triangles - reflectionSample.triangles);
      reflectionStats.drawCalls += Math.max(0, renderer.info.render.drawCalls - reflectionSample.drawCalls);
      reflectionSample = null;
    }
  };
  let reflectionPlaneY: number | undefined;
  let waterGroup: Awaited<ReturnType<typeof waterSurface>> | undefined;
  let assetsPromise: ReturnType<typeof sliceAssets> | undefined;
  let farvegPayloadPromise: Promise<unknown> | undefined;
  let grassSamplerPromise: ReturnType<typeof GrassMacroSampler.load> | undefined;
  let waterLevelAt: WaterSampler = () => undefined;
  if (slice) {
    status.textContent = "Ausschnitt und freigegebene Objekte werden geladen …";
    terrain.manifest.spawn = slice.spawn[params.has("walk") ? "walk" : "fly"];
    const hydrologyPromise = readJSON<Hydrology>("./hydrology.json");
    hydrologyPromise.catch(() => {});
    const placementsPromise = readJSON<{ placements: Array<{ asset: string; x?: number; z?: number; yaw?: number; scale?: number }> }>("./placements.json");
    placementsPromise.catch(() => {});
    await terrain.preloadSlice(slice.bounds, slice.zones?.map((z) => z.bounds));
    const [hydrology, placementDocument] = await Promise.all([hydrologyPromise, placementsPromise]);
    mark("sliceData");
    const allSegments = hydrology.rivers.flatMap((river) =>
      river.polyline.slice(1).map((b, idx) => ({ a: river.polyline[idx], b })),
    );
    const fullWaterSampler = waterSampler({ lakes: hydrology.lakes, segments: allSegments });
    const waterSampleScratch = { distance: 0, height: 0, lakeDistance: 0 };
    waterLevelAt = (x, z) => {
      const sample = fullWaterSampler(x, z, waterSampleScratch);
      return sample.lakeDistance <= 0 || sample.distance <= 0 ? sample.height : undefined;
    };
    const region = selectWater(hydrology, slice.bounds);
    const surfaceHeightsPromise = terrain.preloadHeights(region.bounds, 16);
    surfaceHeightsPromise.catch(() => {});
    assetsPromise = !params.has("noassets") ? sliceAssets(slice, terrain, params, quality.assetDistanceScale, renderer) : undefined;
    assetsPromise?.catch(() => {});
    farvegPayloadPromise = !params.has("nofarveg") ? readJSON<unknown>("./farveg/farveg.json") : undefined;
    farvegPayloadPromise?.catch(() => {});
    grassSamplerPromise = !params.has("nograss") ? GrassMacroSampler.load(new URL("./ground/", location.href).href) : undefined;
    grassSamplerPromise?.catch(() => {});
    reflectionPlaneY = (region.lakes[0]?.water_y ?? 180) + 0.03;
    status.textContent = "Gewässer und Ufermaterialien werden geladen …";
    const surface = await surfaceData(region, slice, terrain, surfaceHeightsPromise);
    mark("surfaceData");
    groundMaterial.copy(terrainMaterial(surface, bakeTerrainContacts(placementDocument.placements, slice.bounds), { shoreSubmergedFade: qa.shoreWetFade }));
    mark("terrainMaterial");
    if (!params.has("nowater")) {
      const water = await waterSurface(region, surface, observeReflectionPass, !qaFlag(params.get("noreflection")), qa.reflectionScatter, {
        depthSmoothing: qa.depthSmoothing,
        depthBreakup: qa.depthBreakup,
        reflectionFloor: qa.reflectionFloor,
        reflectionPrefilter: qa.reflectionPrefilter,
      });
      waterGroup = water;
      scene.add(water);
      compileQueue.add(water, "water");
    }
    mark("water");
  }
  const runtimeEffectConfig = effectConfig
    ? {
      light_columns: params.has("nolightcolumns") ? [] : effectConfig.light_columns,
      crystal_glows: params.has("nocrystalglows") ? [] : effectConfig.crystal_glows,
      ...(effectConfig.fire_glows !== undefined ? { fire_glows: params.has("nofireglows") ? [] : effectConfig.fire_glows } : {}),
    }
    : undefined;
  const landmarkEffects = slice && runtimeEffectConfig && !params.has("noeffects") && hasLandmarkEffects(runtimeEffectConfig)
    ? createLandmarkEffects(runtimeEffectConfig, {
      quality,
      bounds: effectBounds,
      heightAt: (x, z) => terrain.fullHeightAt(x, z),
    })
    : undefined;
  if (landmarkEffects) {
    scene.add(landmarkEffects.group);
    compileQueue.add(landmarkEffects.group, "landmarks");
  }
  const worldBounds = {
    minX: terrain.manifest.originX,
    minZ: terrain.manifest.originZ,
    maxX: terrain.manifest.originX + terrain.manifest.tileSize * terrain.manifest.tilesX,
    maxZ: terrain.manifest.originZ + terrain.manifest.tileSize * terrain.manifest.tilesZ,
  };
  const demoCenterX = (worldBounds.minX + worldBounds.maxX) * 0.5;
  const demoCenterZ = (worldBounds.minZ + worldBounds.maxZ) * 0.5;
  const spawnPlayer = slice
    ? { x: 432.0, z: 1518.0, yaw: -1.66, pitch: -0.02 }
    : { x: demoCenterX, z: demoCenterZ, yaw: 0.0, pitch: -0.02 };
  const spawnAircraft = slice
    ? { x: 445.0, z: 1521.0, yaw: -1.90 } // clear the arch and the island monument on departure
    : { x: demoCenterX + 7.0, z: demoCenterZ - 12.0, yaw: -0.5 };

  const groundAt = (x: number, z: number) => terrain.fullHeightAt(x, z) ?? terrain.heightAt(x, z);
  const mirrorFrustum = reflectionPlaneY !== undefined && !params.has("nowater") && !qaFlag(params.get("noreflection")) ? new HorizontalMirrorFrustum() : undefined;
  const nav = new Navigation(camera, terrain.manifest, (x, z) => terrain.heightAt(x, z));
  const { position } = camera;
  let ready = false;
  let failed = false;
  let pose = qa.cam ? { ...qa.cam, agl: qa.agl } : undefined;

  let fpsPlayer: FpsPlayer | undefined;
  let aircraft: TransporterAircraft | undefined;
  let aircraftVfx: AircraftVfxSystem | undefined;
  const flightPlates = interactiveMode && !qaFlag(params.get("noaircraftvfx"))
    ? loadFlightPlates().catch((error) => {
      console.warn("Transporter: Flugeffekte nicht verfügbar", error);
      return undefined;
    }) : undefined;
  let playerSystemsReady = false;
  let cameraBlend = 0;
  let unarmedBeforeAircraft = false;
  let mouseDown = false;

  const aircraftPromise = interactiveMode
    ? TransporterAircraft.load({
      bounds: worldBounds,
      maxHeight: terrain.manifest.maxHeight,
      groundAt,
      waterLevelAt,
      renderer,
      startX: spawnAircraft.x,
      startZ: spawnAircraft.z,
      startYaw: spawnAircraft.yaw,
    })
    : undefined;
  aircraftPromise?.catch(() => {});

  const fpsPlayerPromise = interactiveMode
    ? FpsPlayer.load({
      mainScene: scene,
      viewmodelScene,
      viewmodelCamera,
      bounds: worldBounds,
      groundAt,
      waterLevelAt,
      renderer,
      sunDirection,
      sunColor: SUN_COLOR_HEX,
      startX: spawnPlayer.x,
      startZ: spawnPlayer.z,
      startYaw: spawnPlayer.yaw,
      startPitch: spawnPlayer.pitch,
      aspect: Math.max(1, stage.clientWidth) / Math.max(1, stage.clientHeight),
    })
    : undefined;
  fpsPlayerPromise?.catch(() => {});

  let assets: Awaited<ReturnType<typeof sliceAssets>> | undefined;
  let farveg: FarVegetation | undefined;
  let grass: GrassSystem | undefined;
  let worldSystemsComplete = false;
  const worldSystemsPromise = (async () => {
    const [loadedAssets, loadedAircraft, loadedPlayer, plates] = await Promise.all([
      assetsPromise ?? Promise.resolve(undefined),
      aircraftPromise ?? Promise.resolve(undefined),
      fpsPlayerPromise ?? Promise.resolve(undefined),
      flightPlates,
    ]);
    if (loadedAssets) {
      assets = loadedAssets;
      nav.walkways = assets.walkways;
      if (loadedPlayer) loadedPlayer.walkways = assets.walkways;
      scene.add(assets.group);
      compileQueue.add(assets.group, "assets");
    }
    if (loadedAircraft) {
      aircraft = loadedAircraft;
      aircraft.parkAt(spawnAircraft.x, spawnAircraft.z, spawnAircraft.yaw);
      scene.add(aircraft.root);
      if (plates) {
        aircraftVfx = new AircraftVfxSystem({ visual: aircraft.visual, quality: quality.name, plates, groundAt, waterLevelAt });
        scene.add(aircraftVfx.group);
        compileQueue.add(aircraftVfx.group, "aircraft-vfx");
      }
      compileQueue.add(aircraft.root, "aircraft");
    }
    if (loadedPlayer) {
      fpsPlayer = loadedPlayer;
      fpsPlayer.teleport(spawnPlayer.x, spawnPlayer.z, spawnPlayer.yaw, spawnPlayer.pitch);
    }
    if (interactiveMode) playerSystemsReady = true;
    mark("assets");
    if (slice && !params.has("nofarveg")) {
      status.textContent = "Fernvegetation wird geladen …";
      const payload = parseFarvegPayload(await farvegPayloadPromise!);
      farveg = await FarVegetation.load(payload, resolveFarvegOptions(quality.assetDistanceScale), renderer);
      if (!params.has("nofarvegocclusion")) farveg.setHeightSampler((x, z) => terrain.heightAt(x, z));
      scene.add(farveg.group);
      compileQueue.add(farveg.group, "farveg");
      mark("farveg");
    }
    if (slice && !params.has("nograss")) {
      status.textContent = "Gras-Makrokarten werden geladen …";
      const sampler = await grassSamplerPromise!;
      const gq = GRASS_QUALITY[quality.name] ?? GRASS_QUALITY.high;
      grass = new GrassSystem(sampler, (x, z) => terrain.fullHeightAt(x, z) ?? terrain.heightAt(x, z), { ...gq, preallocateSlots: grassSectorSlotUpperBound(gq.viewDistance) }, (minX, minZ, maxX, maxZ) => terrain.maxHeightInRect(minX, minZ, maxX, maxZ));
      scene.add(grass.group);
      compileQueue.add(grass.group, "grass");
      mark("grass");
    }
    worldSystemsComplete = true;
  })();
  worldSystemsPromise.catch((error) => {
    failed = true;
    status.hidden = false;
    status.textContent = `Weltobjekte konnten nicht geladen werden: ${error instanceof Error ? error.message : error}`;
    console.error("Weltsysteme konnten nicht geladen werden", error);
  });
  // ?cam / __vr.setCamera: apply once the ground below the camera is known; no spawn lift.
  function applyPose() {
    if (!pose) {
      if (interactiveMode) {
        const ground = groundAt(spawnPlayer.x, spawnPlayer.z);
        if (ground === undefined) {
          camera.position.set(spawnPlayer.x, camera.position.y, spawnPlayer.z);
          return false;
        }
        const waterY = waterLevelAt(spawnPlayer.x, spawnPlayer.z);
        const floorY = Math.max(ground, waterY !== undefined ? waterY - 0.55 : -Infinity);
        nav.setPose(spawnPlayer.x, floorY + PLAYER_EYE_HEIGHT, spawnPlayer.z, spawnPlayer.yaw, spawnPlayer.pitch, "walk");
        fpsPlayer?.teleport(spawnPlayer.x, spawnPlayer.z, spawnPlayer.yaw, spawnPlayer.pitch);
        aircraft?.parkAt(spawnAircraft.x, spawnAircraft.z, spawnAircraft.yaw);
        return true;
      }
      return nav.liftToSpawnHeight(params.has("walk"));
    }
    const ground = groundAt(pose.x, pose.z);
    if (ground === undefined) {
      camera.position.set(pose.x, camera.position.y, pose.z); // stream the tiles under the requested pose first
      return false;
    }
    const y = pose.agl ? ground + pose.y : pose.y;
    nav.setPose(pose.x, y, pose.z, pose.yaw, pose.pitch, y - ground <= FLY_CLEARANCE ? "walk" : "fly");
    return true;
  }

  function resize() {
    const { clientWidth, clientHeight } = stage;
    renderer.setSize(clientWidth, Math.max(1, clientHeight));
    camera.aspect = clientWidth / Math.max(1, clientHeight);
    camera.updateProjectionMatrix();
    fpsPlayer?.setAspect(camera.aspect);
    atmosphere.resize();
  }
  new ResizeObserver(resize).observe(stage);
  resize();

  function enterAircraft(): boolean {
    if (!interactiveMode || !aircraft || !fpsPlayer || aircraft.inAircraft || aircraft.state !== "grounded") return false;
    if (aircraft.horizontalDistanceTo(fpsPlayer.position.x, fpsPlayer.position.z) > AIRCRAFT_INTERACT_DISTANCE) return false;
    unarmedBeforeAircraft = fpsPlayer.unarmedMode;
    fpsPlayer.setUnarmedMode(true);
    mouseDown = false;
    return aircraft.enter();
  }

  function exitAircraft(): boolean {
    if (!interactiveMode || !aircraft || !fpsPlayer || !aircraft.inAircraft || aircraft.state !== "grounded") return false;
    const spot = aircraft.exit();
    if (!spot) return false;
    fpsPlayer.teleport(spot.x, spot.z, spot.yaw, 0);
    fpsPlayer.setUnarmedMode(unarmedBeforeAircraft);
    return true;
  }

  function handleAircraftInteraction() {
    if (!interactiveMode || !aircraft) return;
    if (aircraft.inAircraft) {
      if (aircraft.state === "grounded") exitAircraft();
      else if (aircraft.state === "flying") aircraft.startLanding();
      return;
    }
    enterAircraft();
  }

  function resetView() {
    pose = undefined;
    mouseDown = false;
    nav.keys.clear();
    if (interactiveMode) {
      cameraBlend = 0;
      camera.fov = qa.fov;
      camera.updateProjectionMatrix();
      aircraft?.parkAt(spawnAircraft.x, spawnAircraft.z, spawnAircraft.yaw);
      aircraftVfx?.reset();
      fpsPlayer?.teleport(spawnPlayer.x, spawnPlayer.z, spawnPlayer.yaw, spawnPlayer.pitch);
      fpsPlayer?.setUnarmedMode(false);
    }
    nav.reset();
    ready = false;
    failed = false;
    status.hidden = false;
    status.textContent = "Startkachel wird geladen …";
    toggle.disabled = true;
    canvas.focus();
  }
  toggle.addEventListener("click", () => {
    if (!ready) return;
    if (interactiveMode) {
      if (!aircraft?.inAircraft) enterAircraft();
      else if (aircraft.state === "grounded") aircraft.startTakeoff();
      else if (aircraft.state === "flying") aircraft.startLanding();
    } else {
      nav.toggle();
    }
    canvas.focus();
  });
  reset.addEventListener("click", resetView);
  addEventListener("keydown", (e) => {
    if (!controls.has(e.code) || e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.target instanceof HTMLButtonElement && e.code !== "KeyF" && e.code !== "KeyR" && e.code !== "KeyE") return;
    e.preventDefault();
    nav.keys.add(e.code);
    if (!e.repeat && ready) {
      if (interactiveMode) {
        if (e.code === "KeyE") handleAircraftInteraction();
        else if (e.code === "KeyM" && aircraft?.inAircraft) aircraft.toggleAudio();
        else if (aircraft?.inAircraft && (e.code === "KeyW" || e.code === "ArrowUp" || e.code === "Space")) aircraft.startTakeoff();
        else if (e.code === "KeyR" && !aircraft?.inAircraft) fpsPlayer?.startReload();
        else if (e.code === "KeyX" && !aircraft?.inAircraft && fpsPlayer) fpsPlayer.setUnarmedMode(!fpsPlayer.unarmedMode);
        else if (e.code === "Digit1" && !aircraft?.inAircraft) fpsPlayer?.setUnarmedMode(false);
        else if (e.code === "Digit2" && !aircraft?.inAircraft) fpsPlayer?.setUnarmedMode(true);
      } else {
        if (e.code === "KeyF") nav.toggle();
        if (e.code === "KeyR") resetView();
      }
    }
  });
  addEventListener("keyup", (e) => nav.keys.delete(e.code));
  addEventListener("blur", () => {
    nav.keys.clear();
    aircraft?.orbit(false);
    mouseDown = false;
    aircraft?.silenceAudio();
  });
  document.addEventListener("visibilitychange", () => {
    nav.keys.clear();
    mouseDown = false;
    aircraft?.silenceAudio();
  });

  let dragging = false, moved = false;
  canvas.addEventListener("contextmenu", (e) => { if (aircraft?.inAircraft) e.preventDefault(); });
  canvas.addEventListener("pointerdown", (e) => {
    if (e.button === 2 && aircraft?.inAircraft) {
      aircraft.orbit(true);
      if (document.pointerLockElement !== canvas) {
        dragging = true;
        canvas.setPointerCapture(e.pointerId);
      }
      return;
    }
    if (e.button !== 0) return;
    if (document.pointerLockElement === canvas) {
      if (interactiveMode && ready && !aircraft?.inAircraft && fpsPlayer) {
        mouseDown = true;
        fpsPlayer.tryFire(camera);
      }
      return;
    }
    canvas.focus();
    dragging = true;
    moved = false;
    canvas.setPointerCapture(e.pointerId);
  });
  canvas.addEventListener("lostpointercapture", () => { dragging = false; });
  addEventListener("mouseup", (e) => {
    if (e.button === 0) mouseDown = false;
    if (e.button === 2) aircraft?.orbit(false);
  });
  canvas.addEventListener("click", () => {
    if (moved || document.pointerLockElement === canvas) return;
    try {
      void canvas.requestPointerLock?.()?.catch(() => {});
    } catch {
      // Drag and arrow keys still work in browsers or embeds that disallow pointer lock.
    }
  });
  document.addEventListener("pointerlockchange", () => {
    const locked = document.pointerLockElement === canvas;
    lockLabel.textContent = locked ? "Esc löst Maus" : "Klicken oder ziehen";
    if (!locked) {
      nav.keys.clear();
      aircraft?.orbit(false);
      mouseDown = false;
    }
  });
  addEventListener("mousemove", (e) => {
    if (document.pointerLockElement === canvas || dragging) {
      if (e.movementX || e.movementY) moved = true;
      if (!ready) return;
      if (interactiveMode && playerSystemsReady) {
        if (aircraft?.inAircraft) aircraft.steer(e.movementX, e.movementY);
        else fpsPlayer?.look(e.movementX, e.movementY);
      } else {
        nav.look(e.movementX * 0.0025, e.movementY * 0.0025);
      }
    }
  });
  document.addEventListener("pointerlockerror", () => { lockLabel.textContent = "Ziehen oder Pfeiltasten"; });

  const finishStage2 = async () => {
    try {
      terrain.update(position.x, position.z, performance.now());
      await terrain.prewarmRtin();
      loadStages["bg:rtinPrewarm"] = Math.round(performance.now() - loadStart);
      await waitForCloudAtlas();
      loadStages["bg:cloudAtlas"] = Math.round(performance.now() - loadStart);
      const advanceFrame = () => (renderer as unknown as { _nodes?: { nodeFrame?: { update?: () => void } } })._nodes?.nodeFrame?.update?.();
      await worldSystemsPromise;
      await compileQueue.idle();
      mark("compileQueue");
      if (fpsPlayer) await fpsPlayer.warmup(renderer);
      const warmPos = camera.position.clone();
      const warmQuat = camera.quaternion.clone();
      camera.position.set(500, 260, 1500);
      camera.lookAt(900, 180, 1900);
      camera.updateMatrixWorld(true);
      atmosphere.update(camera);
      const reflectionTarget = waterReflectionRenderTarget(waterGroup, camera);
      if (reflectionTarget) {
        const reflectionStart = performance.now();
        await compileSceneLayerTarget(renderer, scene, camera, reflectionTarget, REFLECTION_LAYER);
        loadStages["compile:reflection"] = Math.round(performance.now() - reflectionStart);
      }
      if (fpsPlayer) {
        fpsPlayer.syncOverlayCamera(camera);
        post.setOverlayActive(true);
      }
      await warmScene(renderer, scene, camera, () => {
        post.render();
        advanceFrame();
        post.render();
      }, { skipDirectRender: post.enabled });
      mark("warmup");
      camera.position.copy(warmPos);
      camera.quaternion.copy(warmQuat);
      camera.updateMatrixWorld(true);
      atmosphere.update(camera);
      if (fpsPlayer) {
        fpsPlayer.syncOverlayCamera(camera);
        post.setOverlayActive(!aircraft?.inAircraft);
      }
      stage2Complete = true;
      loadStages.stage2Complete = Math.round(performance.now() - loadStart);
    } catch (error) {
      console.error("Hintergrund-Kompilierung fehlgeschlagen", error);
    }
  };
  let stage2Complete = false;
  if (params.has("eager")) await finishStage2();
  else void finishStage2();
  let last = performance.now();
  let hudAt = last;
  let frames = 0;
  const history = new FrameHistory();
  const stability = new FrameStability();
  const frameTerrainStatus = { lods: [] as number[], pending: 0, complete: false };
  const signatureBits = new DataView(new ArrayBuffer(8));
  const mixSignatureValue = (hash: number, value: unknown): number => {
    if (Array.isArray(value)) {
      hash = Math.imul(hash ^ (value.length + 0x11), 16777619);
      for (const item of value) hash = mixSignatureValue(hash, item);
      return hash;
    }
    if (typeof value === "number") {
      signatureBits.setFloat64(0, value);
      hash = Math.imul(hash ^ signatureBits.getInt32(0), 16777619);
      return Math.imul(hash ^ signatureBits.getInt32(4), 16777619);
    }
    if (value === undefined) return Math.imul(hash ^ 0x2b992dd1, 16777619);
    if (value === null) return Math.imul(hash ^ 0x3fd4f519, 16777619);
    return Math.imul(hash ^ (value ? 0x5bd1e995 : 0x27d4eb2d), 16777619);
  };
  let probeReady = false;
  let frameId = 0;
  let driver: ((now: number, last: FrameRecord | undefined) => void) | undefined;
  let waiting: ((record: FrameRecord) => void)[] = [];
  const terrainStatus = () => {
    const { lods, total, failed: missing, pending } = terrain.stats;
    const loaded = lods.reduce((a, b) => a + b, 0);
    return { lods, total, loaded, failed: missing, pending, complete: !missing && !pending && loaded === total };
  };
  const probe: VRProbe = {
    get ready() { return probeReady; },
    canResetStreaming: true,
    stats() {
      const p = camera.position, info = renderer.info, records = history.records;
      const ground = groundAt(p.x, p.z);
      return {
        backend, adapter, quality: { ...quality }, ready: probeReady, stableFrames: stability.frames, frame: frameId,
        fps: history.fps(), frameTimes: records.map((r) => r.frameMs), cpuTimes: records.map((r) => r.cpuMs),
        triangles: info.render.triangles, drawCalls: info.render.drawCalls,
        geometries: info.memory.geometries, textures: info.memory.textures,
        textureBytes: textures.bytes(), textureBytesThree: info.memory.texturesSize, textureSizes: textures.summary(),
        camera: { x: p.x, y: p.y, z: p.z, yaw: nav.yaw, pitch: nav.pitch, agl: ground === undefined ? null : p.y - ground, fov: camera.fov, mode: nav.mode },
        terrain: terrainStatus(), assets: assets ? { ...assets.stats } : null, grass: grass ? { ...grass.stats } : null,
        farveg: farveg ? { ...farveg.stats } : null,
        reflection: { ...reflectionStats }, frozen: worldTimeFrozen(), load: { ...loadStages },
      };
    },
    setCamera(x, y, z, yaw, pitch, options = {}) {
      if (![x, y, z, yaw, pitch].every(Number.isFinite)) throw new Error("setCamera: endliche Zahlen erwartet");
      if (options.resetStreaming) {
        nav.keys.clear();
        terrain.resetStreamingState();
        assets?.resetStreamingState();
        grass?.resetStreamingState();
        farveg?.resetStreamingState();
      }
      pose = { x, y, z, yaw, pitch, agl: !!options.agl };
      ready = applyPose();
      stability.reset();
      probeReady = false;
      if (ready) {
        status.hidden = true;
        reset.disabled = toggle.disabled = false;
      }
      const p = camera.position;
      return { x: p.x, y: p.y, z: p.z, yaw: nav.yaw, pitch: nav.pitch };
    },
    frame: () => new Promise((resolve) => { waiting.push(resolve); }),
    drive(callback) { driver = callback ?? undefined; },
    ...(interactiveMode ? {
      player: {
        get ready() { return ready && playerSystemsReady; },
        state: () => ({
          ready: ready && playerSystemsReady,
          inAircraft: aircraft?.inAircraft ?? false,
          cameraBlend,
          player: fpsPlayer?.snapshot() ?? null,
          aircraft: aircraft?.snapshot() ?? null,
        }),
        enterAircraft: () => enterAircraft(),
        exitAircraft: () => exitAircraft(),
        startTakeoff: () => aircraft?.startTakeoff() ?? false,
        startLanding: (force = false) => aircraft?.startLanding(force) ?? false,
        vfxStats: () => aircraftVfx?.stats() ?? null,
        setUnarmed: (next: boolean) => fpsPlayer?.setUnarmedMode(next) ?? false,
        fire: () => (fpsPlayer && !aircraft?.inAircraft ? fpsPlayer.tryFire(camera, true) : false),
        reload: () => (fpsPlayer && !aircraft?.inAircraft ? fpsPlayer.startReload() : false),
        setKeys: (codes: string[]) => {
          nav.keys.clear();
          for (const code of codes) nav.keys.add(code);
        },
        steer: (dx: number, dy: number) => {
          if (aircraft?.inAircraft) aircraft.steer(dx, dy);
          else fpsPlayer?.look(dx, dy);
        },
        teleport: (x: number, z: number, nextYaw?: number, nextPitch?: number) => {
          fpsPlayer?.teleport(x, z, nextYaw, nextPitch);
        },
        teleportAircraft: (x: number, y: number, z: number, nextYaw?: number) => {
          aircraft?.setPosition(x, y, z, nextYaw);
        },
      },
    } : {}),
  };
  window.__vr = probe;

  let prevPromptText = "";
  let prevHudState = "";
  let prevAmmoText = "";
  let prevWeaponStateText = "";
  let prevControlMode = "";
  renderer.setAnimationLoop((now) => {
    const cpuStart = performance.now();
    const frameMs = now - last;
    driver?.(now, history.last);
    const dt = Math.max(0, Math.min(0.05, (now - last) / 1000));
    last = now;
    const terrainStart = performance.now();
    terrain.update(position.x, position.z, now);
    const grassStart = performance.now();
    if (!(interactiveMode && aircraft?.inAircraft && aircraft.speed > 20)) {
      grass?.update(position.x, position.z, position.y);
    }
    const grassDone = performance.now();
    if (!ready && !failed) {
      ready = applyPose();
      if (ready) {
        status.hidden = true;
        reset.disabled = toggle.disabled = false;
        loadStages.visibleTotal = Math.round(performance.now() - loadStart);
      } else if (terrain.failedAt(position.x, position.z)) {
        failed = true;
        status.textContent = "Startkachel fehlt. Prüfe die Höhenkartendateien und lade neu.";
      }
    }
    if (ready) {
      if (interactiveMode && playerSystemsReady && fpsPlayer && aircraft) {
        if (mouseDown && document.pointerLockElement === canvas && !aircraft.inAircraft) {
          fpsPlayer.tryFire(camera);
        }
        fpsPlayer.update(dt, nav.keys, !aircraft.inAircraft, {
          x: aircraft.root.position.x,
          z: aircraft.root.position.z,
          yaw: aircraft.yaw,
          active: aircraft.state === "grounded",
        });
        aircraft.update(dt, nav.keys);
        aircraft.updateCamera(dt, camera.aspect);

        cameraBlend = MathUtils.damp(cameraBlend, aircraft.inAircraft ? 1 : 0, 3.1, dt);
        const blend = smooth01(cameraBlend);
        camera.position.lerpVectors(fpsPlayer.cameraPosition, aircraft.chasePosition, blend);
        camera.quaternion.slerpQuaternions(fpsPlayer.cameraQuaternion, aircraft.chaseQuaternion, blend);
        aircraftVfx?.update(dt, aircraft, camera.position);
        const nextFov = qa.fov + aircraft.chaseFovOffset * blend;
        if (Math.abs(camera.fov - nextFov) > 0.01) {
          camera.fov = nextFov;
          camera.updateProjectionMatrix();
        }
      } else {
        nav.update(dt);
      }
    }
    const farvegStart = performance.now();
    farveg?.update(camera, now);
    const farvegMs = performance.now() - farvegStart;
    atmosphere.update(camera);
    const fullHeight = terrain.fullHeightAt(position.x, position.z);
    const assetsStart = performance.now();
    const mirrorView = mirrorFrustum && reflectionPlaneY !== undefined ? mirrorFrustum.update(camera, reflectionPlaneY) : undefined;
    assets?.update(camera, stage.clientHeight, now, fullHeight === undefined ? 0 : Math.max(0, position.y - fullHeight), mirrorView);
    const renderStart = performance.now();
    reflectionStats.passes = 0;
    reflectionStats.triangles = 0;
    reflectionStats.drawCalls = 0;
    reflectionSample = null;
    if (interactiveMode && playerSystemsReady && fpsPlayer) {
      fpsPlayer.syncOverlayCamera(camera);
      post.setOverlayActive(smooth01(cameraBlend) < 0.42);
    } else {
      post.setOverlayActive(false);
    }
    post.render();
    const renderDone = performance.now();
    frames++;
    frameId++;
    const p = camera.position, ts = terrain.stats, a = assets?.stats, g = grass?.stats, f = farveg?.stats;
    const terrainLoaded = ts.lods[0] + ts.lods[1] + ts.lods[2] + ts.lods[3];
    const t = frameTerrainStatus;
    t.lods = ts.lods;
    t.pending = ts.pending;
    t.complete = !ts.failed && !ts.pending && terrainLoaded === ts.total;
    const grassPending = g?.suspended ? 0 : g?.pendingVisible ?? 0;
    const occlusion = f?.occlusion;
    const farvegSettled = !occlusion || (!occlusion.building && occlusion.ready && occlusion.pendingBatches === 0 && (occlusion.centreDistance ?? 0) <= 6.5);
    let signature = 2166136261;
    signature = mixSignatureValue(signature, ready);
    signature = mixSignatureValue(signature, t.complete);
    signature = mixSignatureValue(signature, t.lods);
    signature = mixSignatureValue(signature, t.pending);
    signature = mixSignatureValue(signature, a?.lods);
    signature = mixSignatureValue(signature, a?.visibleChunks);
    signature = mixSignatureValue(signature, a?.contentSignature);
    signature = mixSignatureValue(signature, grassPending);
    signature = mixSignatureValue(signature, g?.cells);
    signature = mixSignatureValue(signature, g?.visibleInstances);
    signature = mixSignatureValue(signature, g?.triangles);
    signature = mixSignatureValue(signature, g?.building);
    signature = mixSignatureValue(signature, f?.visibleInstances);
    signature = mixSignatureValue(signature, f?.contentSignature);
    signature = mixSignatureValue(signature, occlusion?.revision);
    signature = mixSignatureValue(signature, occlusion?.pendingBatches);
    signature = mixSignatureValue(signature, occlusion?.building);
    signature = mixSignatureValue(signature, p.x);
    signature = mixSignatureValue(signature, p.y);
    signature = mixSignatureValue(signature, p.z);
    signature = mixSignatureValue(signature, nav.yaw);
    signature = mixSignatureValue(signature, nav.pitch);
    signature = mixSignatureValue(signature, camera.fov);
    probeReady = ready && stage2Complete && worldSystemsComplete && t.complete && grassPending === 0 && farvegSettled && stability.observe(signature) >= STABLE_FRAMES;
    const record = {
      now, frameMs, cpuMs: performance.now() - cpuStart, triangles: renderer.info.render.triangles, drawCalls: renderer.info.render.drawCalls,
      terrainMs: grassStart - terrainStart, grassMs: grassDone - grassStart, farvegMs, assetsMs: renderStart - assetsStart, renderMs: renderDone - renderStart,
      grassCells: grass?.stats.cells ?? 0, grassPending: grass?.stats.pendingVisible ?? 0, grassBuilding: grass?.stats.building ?? 0, grassSlots: grass?.stats.slots ?? 0,
      grassTriangles: grass?.stats.triangles ?? 0, grassVisibleInstances: grass?.stats.visibleInstances ?? 0,
    };
    history.push(record);
    if (waiting.length) {
      const resolved = waiting;
      waiting = [];
      for (const resolve of resolved) resolve(record);
    }

    if (interactiveMode && playerSystemsReady && fpsPlayer && aircraft) {
      const inShip = aircraft.inAircraft;
      const hudState = inShip ? "flying" : fpsPlayer.unarmedMode ? "unarmed" : "armed";
      if (hudState !== prevHudState) {
        document.documentElement.dataset.player = hudState;
        weaponPanel.hidden = hudState !== "armed";
        flightHud.hidden = !inShip;
        prevHudState = hudState;
      }

      if (hudState === "armed") {
        const ammoText = `${fpsPlayer.ammo} <small>/ 24</small>`;
        if (ammoText !== prevAmmoText) {
          ammoElement.innerHTML = ammoText;
          prevAmmoText = ammoText;
        }
        const ws = fpsPlayer.weaponState;
        if (ws !== prevWeaponStateText) {
          weaponStateElement.textContent = ws;
          prevWeaponStateText = ws;
        }
      }

      let promptText = "";
      if (ready) {
        if (!inShip) {
          if (aircraft.state === "grounded" && aircraft.horizontalDistanceTo(fpsPlayer.position.x, fpsPlayer.position.z) <= AIRCRAFT_INTERACT_DISTANCE) {
            promptText = "E — in den Transporter einsteigen";
          }
        } else if (aircraft.state === "grounded") {
          promptText = "W / Space — abheben · E — aussteigen";
        } else if (aircraft.state === "takingOff") {
          promptText = "Senkrechtstart läuft …";
        } else if (aircraft.state === "landing") {
          promptText = "Landung läuft …";
        } else if (aircraft.activeHint) {
          promptText = aircraft.activeHint;
        } else if (aircraft.canLand) {
          promptText = "E — landen";
        }
      }
      if (promptText !== prevPromptText) {
        interactPrompt.textContent = promptText;
        interactPrompt.classList.toggle("visible", promptText.length > 0);
        prevPromptText = promptText;
      }

      if (inShip) {
        const kmh = Math.round(aircraft.speed * 3.6);
        const aglMeters = Math.max(0, Math.round(aircraft.agl ?? 0));
        flightSpeedElement.textContent = `${kmh} km/h`;
        flightAltElement.textContent = `${aglMeters} m`;
        flightPhaseElement.textContent = aircraft.state === "grounded"
          ? "BODEN"
          : aircraft.state === "takingOff"
            ? "START"
            : aircraft.state === "landing"
              ? "LANDUNG"
              : aircraft.boost > 0.45
                ? "BOOST"
                : aircraft.speed > 11
                  ? "REISEFLUG"
                  : "SCHWEBEFLUG";
      }

      const nextControlMode = inShip ? "ship" : "foot";
      if (nextControlMode !== prevControlMode) {
        prevControlMode = nextControlMode;
        if (nextControlMode === "ship") {
          keysPrimary.innerHTML = '<span><kbd>W S</kbd> Schub/Bremse</span><span><kbd>A D</kbd> Kurve/Schweben</span><span><kbd>⇧</kbd> Boost</span>';
          keysSecondaryMain.innerHTML = '<span><kbd>Space</kbd><kbd>C</kbd> Höhe</span><span><kbd>E</kbd> Aussteigen/Landen</span><span><kbd>RMB</kbd> Umsehen</span><span><kbd>M</kbd> Ton</span>';
        } else {
          keysPrimary.innerHTML = '<span><kbd>W A S D</kbd> Laufen</span><span><kbd>Space</kbd> Springen</span><span><kbd>⇧</kbd> Sprint</span>';
          keysSecondaryMain.innerHTML = '<span><kbd>LMB</kbd> <kbd>R</kbd> Schießen/Laden</span><span><kbd>X</kbd> Hände · <kbd>E</kbd> Fliegen</span>';
        }
      }
    }

    if (now - hudAt < 250) return;
    const ground = terrain.heightAt(position.x, position.z);
    const fmt = (n: number) => Math.round(n).toLocaleString("de-DE");
    const azimuth = ((-camera.rotation.y * 180 / Math.PI % 360) + 360) % 360;
    const direction = ["N", "NO", "O", "SO", "S", "SW", "W", "NW"][Math.round(azimuth / 45) % 8];
    heading.textContent = `${direction} · ${Math.round(azimuth) % 360}°`;
    coordinates.textContent = `X ${fmt(position.x)} · Z ${fmt(position.z)} · ${ground === undefined ? "—" : fmt(position.y - ground)} m über Grund`;
    if (interactiveMode && aircraft) {
      if (aircraft.inAircraft) {
        mode.textContent = aircraft.state === "landing" ? "Landung" : aircraft.state === "takingOff" ? "Start" : aircraft.state === "grounded" ? "Transporter" : "Flug";
        toggle.textContent = aircraft.state === "grounded" ? "Starten" : "Landen";
      } else {
        mode.textContent = fpsPlayer?.unarmedMode ? "Hände" : "Pulse Rifle";
        toggle.textContent = aircraft.state === "grounded" && fpsPlayer && aircraft.horizontalDistanceTo(fpsPlayer.position.x, fpsPlayer.position.z) <= AIRCRAFT_INTERACT_DISTANCE
          ? "Einsteigen"
          : "Zu Fuß";
      }
      flightControls.hidden = true;
    } else {
      mode.textContent = nav.landing ? "Landung" : nav.mode === "fly" ? "Flug" : "Zu Fuß";
      toggle.textContent = nav.mode === "fly" ? "Landen" : "Abheben";
      flightControls.hidden = nav.mode !== "fly";
    }

    const { lods, total, failed: missing, pending } = terrain.stats;
    const loaded = lods.reduce((a, b) => a + b, 0);
    const fps = frames * 1000 / (now - hudAt);
    const info = renderer.info.render;
    telemetry.textContent = `${fmt(fps)} FPS · ${fmt(info.triangles)} Dreiecke · ${fmt(info.drawCalls)} Draws\nLOD 0–3: ${lods.join(" / ")} · ${loaded}/${total} Kacheln`;
    if (assets) {
      const stats = assets.stats;
      telemetry.textContent += `\n${stats.assets} Assets · Instanz-LOD: ${stats.lods.join(" / ")}\n${stats.lods.reduce((a, b) => a + b, 0)}/${fmt(stats.total)} Instanzen · ${stats.visibleChunks}/${stats.chunks} Chunks`;
    }
    if (farveg) {
      const stats = farveg.stats;
      telemetry.textContent += `\nFernvegetation: ${stats.visibleInstances}/${fmt(stats.instances)} · ${fmt(stats.triangles)} Dreiecke`;
    }
    streamStatus.textContent = missing ? `${missing} Kacheln nicht verfügbar` : loaded < total || pending ? "Kacheln werden geladen" : "Gelände geladen";
    streamStatus.dataset.state = missing ? "error" : loaded < total || pending ? "loading" : "ready";
    hudAt = now;
    frames = 0;
  });
}

main().catch((error) => {
  status.hidden = false;
  status.textContent = `Vorschau konnte nicht starten: ${error instanceof Error ? error.message : error}`;
  console.error(error);
});

/** QA diagnostic (?buildlog=1): records every node/pipeline build slower than 2 ms after warmup with its object path. */
function installBuildLog(renderer: WebGPURenderer) {
  type Obj = { name?: string; type?: string; parent?: Obj | null; isInstancedMesh?: boolean; count?: number };
  type RO = { object: Obj; material: { type: string; name?: string; uuid: string }; passId?: string; camera?: { type: string } };
  const internals = renderer as unknown as { _nodes: { getForRender: (ro: RO, a?: boolean) => unknown }; _pipelines: { getForRender: (ro: RO, p?: unknown) => unknown } };
  const log: Record<string, unknown>[] = [];
  (window as unknown as { __vrBuildLog?: unknown }).__vrBuildLog = log;
  const path = (o: Obj | null | undefined) => {
    const parts: string[] = [];
    for (let n = o, i = 0; n && i < 5; n = n.parent, i++) parts.push(n.name || n.type || "?");
    return parts.join("<");
  };
  const wrap = (target: Record<string, unknown>, key: string, kind: string) => {
    const original = target[key] as (...a: unknown[]) => unknown;
    target[key] = function (this: unknown, ro: RO, ...rest: unknown[]) {
      const t0 = performance.now();
      const result = original.call(this, ro, ...rest);
      const ms = performance.now() - t0;
      if (ms > 2) {
        const r = ro as unknown as { lightsNode?: { getLights(): { name: string; type: string; id: number; visible: boolean }[] }; context?: { id: number }; camera?: { uuid: string }; object: { uuid?: string; geometry?: { uuid: string } }; initialCacheKey?: number; getMaterialCacheKey?: () => number; getDynamicCacheKey?: () => number };
        log.push({
          kind, ms: Math.round(ms * 10) / 10, at: Math.round(t0), object: path(ro.object), material: `${ro.material.type}:${ro.material.name ?? ""}:${ro.material.uuid.slice(0, 8)}`, pass: ro.passId ?? "", camera: ro.camera?.type ?? "", instanced: !!ro.object.isInstancedMesh,
          objectId: r.object.uuid?.slice(0, 8), geometryId: r.object.geometry?.uuid.slice(0, 8), contextId: r.context?.id, cameraId: r.camera?.uuid.slice(0, 8),
          initialKey: r.initialCacheKey, materialKey: r.getMaterialCacheKey?.(), dynamicKey: r.getDynamicCacheKey?.(),
          lights: r.lightsNode?.getLights().map((l) => `${l.name || l.type}#${l.id}`).join(","),
          ...(() => {
            const x = ro as unknown as { _nodes: { getCacheKey(s: unknown, l: unknown): number; getEnvironmentNode(s: unknown): { getCacheKey(): number } | null; getFogNode(s: unknown): { getCacheKey(): number } | null }; scene: unknown; lightsNode: { getCacheKey(f: boolean): number; getLights(): { castShadow: boolean }[] }; renderer: { contextNode: { id: number; version: number }; lighting: { enabled: boolean }; shadowMap: { enabled: boolean } }; object: { receiveShadow: boolean } };
            return {
              envKey: x._nodes.getEnvironmentNode(x.scene)?.getCacheKey(), fogKey: x._nodes.getFogNode(x.scene)?.getCacheKey(), lightsKey: x.lightsNode.getCacheKey(true),
              castShadows: x.lightsNode.getLights().map((l) => (l.castShadow ? 1 : 0)).join(""), ctxNode: `${x.renderer.contextNode.id}/${x.renderer.contextNode.version}`,
              camLayers: (ro as unknown as { camera: { layers: { mask: number } } }).camera.layers.mask,
              rt: (() => { const c = (ro as unknown as { context: { renderTarget?: { width: number; height: number; texture?: { name?: string } } | null; depth?: boolean; textures?: unknown[] } }).context; return c.renderTarget ? `${c.renderTarget.texture?.name ?? "rt"}:${c.renderTarget.width}x${c.renderTarget.height}` : "canvas"; })(),
              objLayers: (ro.object as unknown as { layers: { mask: number } }).layers.mask, parentKids: ro.object.parent ? (ro.object.parent as unknown as { children: unknown[] }).children.length : 0,
              lighting: x.renderer.lighting.enabled, shadowMap: x.renderer.shadowMap.enabled, receiveShadow: x.object.receiveShadow,
            };
          })(),
        });
      }
      return result;
    };
  };
  const keyLog: Record<string, unknown>[] = [];
  (window as unknown as { __vrKeyLog?: unknown }).__vrKeyLog = keyLog;
  const seenKeys = new Map<string, number>();
  const lastKey = new Map<string, number>();
  const transitions: Record<string, unknown>[] = [];
  (window as unknown as { __vrKeyTransitions?: unknown }).__vrKeyTransitions = transitions;
  const nodesAny = internals._nodes as unknown as { getCacheKey(scene: unknown, lightsNode: unknown): number; getEnvironmentNode(s: unknown): { getCacheKey(): number } | null; getFogNode(s: unknown): { getCacheKey(): number } | null };
  const originalKey = nodesAny.getCacheKey.bind(nodesAny);
  nodesAny.getCacheKey = (scene, lightsNode) => {
    const key = originalKey(scene, lightsNode);
    const ln = lightsNode as { id: number; getLights(): { name: string; type: string; id: number; castShadow: boolean }[]; getCacheKey(f: boolean): number };
    const sc = scene as { uuid: string; name: string; type: string };
    const id = `${key}|${sc.uuid}|${ln.id}`;
    const count = seenKeys.get(id) ?? 0;
    seenKeys.set(id, count + 1);
    const chain = `${sc.uuid}|${ln.id}`;
    if (lastKey.get(chain) !== key) {
      transitions.push({ at: Math.round(performance.now()), chain: `${sc.uuid.slice(0, 8)}|${ln.id}`, key, lights: ln.getLights().length });
      lastKey.set(chain, key);
    }
    if (count === 0) keyLog.push({
      at: Math.round(performance.now()), key, scene: `${sc.name || sc.type}:${sc.uuid.slice(0, 8)}`, lightsNodeId: ln.id,
      lights: ln.getLights().map((l) => `${l.name || l.type}#${l.id}${l.castShadow ? "S" : ""}`).join(","), lightsKey: ln.getCacheKey(true),
      env: nodesAny.getEnvironmentNode(scene)?.getCacheKey(), fog: nodesAny.getFogNode(scene)?.getCacheKey(),
    });
    return key;
  };
  const backend = renderer.backend as unknown as { createRenderPipeline: (ro: RO, promises: unknown) => unknown };
  const createPipeline = backend.createRenderPipeline.bind(backend);
  backend.createRenderPipeline = (ro, promises) => {
    const t0 = performance.now();
    const result = createPipeline(ro, promises);
    log.push({ kind: "gpuPipeline", async: !!promises, ms: Math.round((performance.now() - t0) * 10) / 10, at: Math.round(t0), object: path(ro.object), material: `${ro.material.type}:${ro.material.name ?? ""}:${ro.material.uuid.slice(0, 8)}`, rt: (() => { const c = (ro as unknown as { context: { renderTarget?: { width: number; height: number; texture?: { name?: string } } | null } }).context; return c.renderTarget ? `${c.renderTarget.texture?.name ?? "rt"}:${c.renderTarget.width}x${c.renderTarget.height}` : "canvas"; })() });
    return result;
  };
  wrap(internals._nodes as unknown as Record<string, unknown>, "getForRender", "nodes");
  wrap(internals._pipelines as unknown as Record<string, unknown>, "getForRender", "pipeline");
}
