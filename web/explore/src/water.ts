import {
  Box3, Color, DataTexture, DoubleSide, Frustum, LinearFilter, LinearMipmapLinearFilter,
  LinearSRGBColorSpace, Matrix4, Mesh, MeshPhysicalNodeMaterial, RepeatWrapping, RGBAFormat, Texture,
  TextureLoader, UnsignedByteType, Group, Vector3, type Node, type PerspectiveCamera,
} from "three/webgpu";
import {
  abs, attribute, cameraPosition, color, cos, dot, float, floor, Fn, fract, fwidth, If, interleavedGradientNoise, mix, mx_noise_float,
  positionWorld, reflect, reflector, screenCoordinate, screenSize, screenUV, sin, smoothstep, sqrt, step, texture,
  transformNormalToView, vec2, vec3,
} from "three/tsl";
import { sunDirection } from "./atmosphere.ts";
import { REFLECTION_LAYER } from "./quality.ts";
import { worldTime as time } from "./world-time.ts";
import type { WaterRegion } from "./hydrology.ts";
import { swatch } from "./palette.ts";
import type { SurfaceData } from "./surface-data.ts";
import { buildWaterGeometry } from "./water-geometry.ts";
import { bakeWaterContacts, WATER_CONTACT_TEXTURE_RESOLUTION, waterContactTextureFromData, type WaterContactMap } from "./water-contacts.ts";

function configureWaterTexture(tex: Texture): Texture {
  tex.colorSpace = LinearSRGBColorSpace;
  tex.wrapS = RepeatWrapping;
  tex.wrapT = RepeatWrapping;
  tex.minFilter = LinearMipmapLinearFilter;
  tex.magFilter = LinearFilter;
  tex.generateMipmaps = true;
  tex.anisotropy = 8;
  tex.flipY = false;
  tex.needsUpdate = true;
  return tex;
}

function makeWaterFallback(rgba: [number, number, number, number]): DataTexture {
  const tex = new DataTexture(new Uint8Array(rgba), 1, 1, RGBAFormat, UnsignedByteType);
  tex.colorSpace = LinearSRGBColorSpace;
  tex.wrapS = RepeatWrapping;
  tex.wrapT = RepeatWrapping;
  tex.minFilter = LinearFilter;
  tex.magFilter = LinearFilter;
  tex.flipY = false;
  tex.needsUpdate = true;
  return tex;
}

let waterNormalATex: Texture = makeWaterFallback([128, 128, 255, 255]);
let waterFoamTex: Texture = makeWaterFallback([0, 0, 0, 255]);
let waterTexturesPromise: Promise<void> | null = null;

/**
 * Planar-reflection pass configuration. Kept as one exported, testable value so the
 * Spiegelsee reflection remains a single bounded-resolution pass on both backends.
 */
export const WATER_REFLECTION_PASS = Object.freeze({
  resolutionScale: 0.20,
  bounces: false,
  generateMipmaps: true,
  depth: true,
});
/** Hard ceiling for the planar target scale (0.33 ≈ 2.7× the 0.20 fill, 5× the old 0.15; 0.25 cost ~5 FPS ground 1%-low). */
export const WATER_REFLECTION_MAX_SCALE = 0.33;
/**
 * 5-tap colour prefilter over the planar target: centre + 4 cross taps at `texelOffset`
 * reflected texels. At 0.20 scale one texel is 5 screen px, so 0.66 texel ≈ 3.3 px
 * (legacy 0.78 × 6.7 px ≈ 5.2 px). The cross is rotated per pixel (IGN) and the centre tap is
 * dithered by `centreJitter` texels so aliased low-res silhouettes do not read as staircases.
 */
export const WATER_REFLECTION_PREFILTER = Object.freeze({
  texelOffset: 0.66,
  centerWeight: 0.34,
  rotationJitter: 1,
  centreJitter: 0.30,
  farRadiusGain: 0.35,
  farRadiusStartM: 120,
  farRadiusEndM: 420,
  farRadiusSteepStart: 0.22,
  farRadiusSteepEnd: 0.68,
});

/** Planar reflection render-target size for a drawing buffer (mirrors ReflectorNode._updateResolution). */
export function waterReflectionTargetSize(width: number, height: number, scale = WATER_REFLECTION_PASS.resolutionScale) {
  return { width: Math.round(width * scale), height: Math.round(height * scale) };
}

/**
 * Conservative screen-space reflection-distortion tuning. The UV scales are deliberately
 * smaller than the legacy vec2(0.18, 0.30) multiplier; the additional normal/distance/view
 * attenuation below is what keeps distant aerial reflections coherent instead of striped.
 * Near-field effective Y coefficients are 0.21 × 0.42 ≈ 0.088 for a calm open lake and
 * at most 0.21 × 0.78 ≈ 0.164 in shallow/rough water (legacy: unfiltered 0.30).
 */
export const WATER_REFLECTION_DISTORTION = Object.freeze({
  uvScaleX: 0.13,
  uvScaleY: 0.21,
  distanceNearM: 30,
  distanceFarM: 320,
  distanceFloor: 0.24,
  steepViewStart: 0.24,
  steepViewEnd: 0.82,
  steepViewFloor: 0.58,
  calmNormalScale: 0.42,
  roughNormalScale: 0.78,
  breezeAgitation: 0.72,
  shoreFullDepthM: 0.22,
  shoreFadeDepthM: 1.55,
});

/**
 * Reflection-only long-swell scatter used where tiled close-wave textures are intentionally faded.
 * The vector source is the already evaluated analytic swell train (zero extra texture fetches/noise);
 * the gain bypasses part of the conservative far-distance attenuation because low-resolution planar
 * reflections otherwise become too perfect and expose the coarse reflected terrain as polygonal sheets.
 * `?reflscatter=0` disables the extra term and restores the legacy short far-swell fade for a true
 * A/B diagnosis; normal rendering keeps the deterministic default multiplier 1.
 */
export const WATER_REFLECTION_SWELL_SCATTER = Object.freeze({
  distanceStartM: 55,
  distanceEndM: 170,
  farSwellFadeStartM: 240,
  farSwellFadeEndM: 620,
  swellGainCalm: 1.05,
  swellGainBreeze: 0.70,
});

/**
 * Steep-view reduction of the stylised reflection floor. Grazing shore views keep the full mirror
 * floor; looking down from H1 approaches the physical few-percent Fresnel regime so the depth body
 * and submerged sediment carry the colour instead of a grey planar-sky film.
 */
export const WATER_REFLECTION_FLOOR = Object.freeze({
  steepViewStart: 0.16,
  steepViewEnd: 0.62,
  steepViewScale: 0.38,
});

/** CPU mirror of the reflection-floor multiplier (1 at grazing, steepViewScale when looking down). */
export function waterReflectionFloorScale(viewElevation: number, tuning = WATER_REFLECTION_FLOOR) {
  const steep = smoothstepCpu(tuning.steepViewStart, tuning.steepViewEnd, clamp01Cpu(viewElevation));
  return 1 - steep * (1 - tuning.steepViewScale);
}

/** Distance/steepness adaptive radius of the reflection colour prefilter, in reflected texels. */
export function waterReflectionPrefilterRadius(distanceM: number, viewElevation: number, tuning = WATER_REFLECTION_PREFILTER) {
  const far = smoothstepCpu(tuning.farRadiusStartM, tuning.farRadiusEndM, distanceM);
  const steep = smoothstepCpu(tuning.farRadiusSteepStart, tuning.farRadiusSteepEnd, clamp01Cpu(viewElevation));
  return tuning.texelOffset * (1 + tuning.farRadiusGain * far * steep);
}

/** Depth-derived planar-reflection coverage tuning. Geometry receives a stronger mirror term than empty sky. */
export const WATER_REFLECTION_COVERAGE = Object.freeze({
  skyDepthStart: 0.99999,
  skyDepthEnd: 0.999995,
  skyBlendCalm: 0.76,
  skyBlendBreeze: 0.50,
  objectBlendCalm: 0.88,
  objectBlendBreeze: 0.62,
  objectBrightnessBoost: 1.12,
});

/** Depth colour ramp (sRGB hex) and its Beer-Lambert absorb thresholds. */
export const WATER_DEPTH_TINT = Object.freeze({
  shallowHex: "#74BDB2",
  midHex: "#3A8A92",
  deepHex: "#215668",
  absorbPerM: 0.56,
  midAbsorbLow: 0.07,
  midAbsorbHigh: 0.62,
  deepAbsorbLow: 0.45,
  deepAbsorbHigh: 0.94,
  shallowScatter: 0.13,
});

/**
 * Organic optical-depth breakup. The heightfield itself is quantised to ~2.5 cm; this small,
 * already evaluated sediment/ripple signal keeps the first optical metres from resolving as
 * concentric contour terraces. It is strongest on the shallow shelf and fades before deep water.
 */
export const WATER_DEPTH_BREAKUP = Object.freeze({
  clusterAmountM: 0.12,
  rippleAmountM: 0.025,
  startDepthM: 0.04,
  fullDepthM: 0.18,
  fadeStartM: 1.4,
  fadeEndM: 3.0,
});

/** CPU mirror of the signed shallow optical-depth offset in metres. */
export function waterDepthBreakupOffset(depthM: number, cluster01: number, rippleSigned: number, tuning = WATER_DEPTH_BREAKUP) {
  const shallowIn = smoothstepCpu(tuning.startDepthM, tuning.fullDepthM, depthM);
  const deepOut = 1 - smoothstepCpu(tuning.fadeStartM, tuning.fadeEndM, depthM);
  return ((cluster01 - 0.5) * tuning.clusterAmountM + rippleSigned * tuning.rippleAmountM) * shallowIn * deepOut;
}

/** CPU mirror of the body-colour ramp weights: [shallow→mid, mid→deep] for a bed depth in metres. */
export function waterDepthTintWeights(depthM: number, tuning = WATER_DEPTH_TINT) {
  const absorb = 1 - Math.exp(-Math.max(0, depthM) * tuning.absorbPerM);
  return [
    smoothstepCpu(tuning.midAbsorbLow, tuning.midAbsorbHigh, absorb),
    smoothstepCpu(tuning.deepAbsorbLow, tuning.deepAbsorbHigh, absorb),
  ] as const;
}

/** Submerged hero-shoal bed estimate from the waterline contact SDF (only strong contacts). */
export const WATER_CONTACT_SHELF = Object.freeze({
  strengthLow: 0.80,
  strengthHigh: 0.98,
  baseDepthM: 0.10,
  slope: 0.22,
  fadeStartM: 7.0,
  fadeEndM: 11.5,
});

/** CPU mirror of the shelf-adjusted bed depth used by colour, alpha, foam and caustics. */
export function waterContactShelfDepth(terrainDepthM: number, contactDistanceM: number, contactStrength: number, tuning = WATER_CONTACT_SHELF) {
  const weight = smoothstepCpu(tuning.strengthLow, tuning.strengthHigh, contactStrength)
    * (1 - smoothstepCpu(tuning.fadeStartM, tuning.fadeEndM, contactDistanceM));
  const shelf = Math.min(terrainDepthM, tuning.baseDepthM + contactDistanceM * tuning.slope);
  return terrainDepthM + (shelf - terrainDepthM) * weight;
}

/** Sun specular / Fresnel / small-wave tuning. */
export const WATER_SPECULAR = Object.freeze({
  rippleA1: 0.056,
  rippleA2: 0.042,
  fresnelGainCalm: 0.72,
  fresnelGainBreeze: 0.56,
  reflMax: 0.62,
  sparkleScaleM: 6.5,
  sparkleSlopeCalm: 0.07,
  sparkleSlopeBreeze: 0.13,
  sparklePower: 220,
  sparkleGain: 3.4,
  pathPower: 26,
  pathGain: 0.30,
});

/** Thin waterline foam line (depth band, pixel-width aware) and narrowed object-contact foam. */
export const WATER_FOAM_LINE = Object.freeze({
  pixelWidth: 1.6,
  minDepthM: 0.035,
  maxDepthM: 0.6,
  swashHz: 0.55,
  swashAmount: 0.30,
  breakupLow: 0.30,
  breakupHigh: 0.60,
  gapLow: 0.14,
  gapHigh: 0.42,
  fadeStartM: 120,
  fadeEndM: 460,
  farFloor: 0.35,
  lakeStrength: 0.50,
  riverStrength: 0.32,
  contactBandM: 1.8,
});

/** Received-shadow softening on the water surface. */
export const WATER_SHADOW = Object.freeze({ floor: 0.55, waveOffsetM: 5.0 });

/** CPU mirror of the received-shadow remap (0 = full umbra, 1 = lit). */
export function waterReceivedShadow(shadow: number, tuning = WATER_SHADOW) {
  return tuning.floor + (1 - tuning.floor) * clamp01Cpu(shadow);
}

/** Shoreline/foam tuning shared by the shader and the pure Node test probes. */
export const WATER_SHORE_TUNING = Object.freeze({
  edgeFadeWidthM: 2.40,
  depthFadeWidthM: 1.0,
  foamBreakupLow: 0.40,
  foamBreakupHigh: 0.74,
  foamPatchLow: 0.28,
  foamPatchHigh: 0.80,
  foamContactPeak: 0.56,
  foamSwashBase: 0.28,
  foamSwashWave: 0.45,
  foamStrength: 0.90,
  foamMax: 0.76,
});

const clamp01Cpu = (v: number) => Math.min(1, Math.max(0, v));
const smoothstepCpu = (low: number, high: number, x: number) => {
  const t = clamp01Cpu((x - low) / (high - low));
  return t * t * (3 - 2 * t);
};

/** CPU mirror of the shader distance LOD for reflection distortion (1 near, floor far). */
export function waterReflectionDistanceScale(distanceM: number, tuning = WATER_REFLECTION_DISTORTION) {
  return 1 - smoothstepCpu(tuning.distanceNearM, tuning.distanceFarM, distanceM) * (1 - tuning.distanceFloor);
}

/** CPU mirror of the steep-view attenuation (grazing views keep stronger distortions). */
export function waterReflectionViewScale(viewElevation: number, tuning = WATER_REFLECTION_DISTORTION) {
  return 1 - smoothstepCpu(tuning.steepViewStart, tuning.steepViewEnd, viewElevation) * (1 - tuning.steepViewFloor);
}

/** CPU mirror of the combined shallow-shore and wind-ruffle agitation weight in [0, 1]. */
export function waterReflectionWaveZone(depthM: number, breeze: number, tuning = WATER_REFLECTION_DISTORTION) {
  const shore = 1 - smoothstepCpu(tuning.shoreFullDepthM, tuning.shoreFadeDepthM, depthM);
  return Math.max(shore, clamp01Cpu(breeze) * tuning.breezeAgitation);
}

/** CPU mirror of the normal-slope scale used only for planar-reflection UV distortion. */
export function waterReflectionNormalScale(depthM: number, breeze: number, tuning = WATER_REFLECTION_DISTORTION) {
  const zone = waterReflectionWaveZone(depthM, breeze, tuning);
  return tuning.calmNormalScale + (tuning.roughNormalScale - tuning.calmNormalScale) * zone;
}

/** Combined dimensionless reflection-distortion attenuation used by the shader configuration. */
export function waterReflectionDistortionScale(distanceM: number, viewElevation: number, depthM: number, breeze: number, tuning = WATER_REFLECTION_DISTORTION) {
  return waterReflectionNormalScale(depthM, breeze, tuning)
    * waterReflectionDistanceScale(distanceM, tuning)
    * waterReflectionViewScale(viewElevation, tuning);
}

/** CPU mirror of the breeze-weighted reflection-only long-swell gain (before view-angle attenuation). */
export function waterReflectionSwellScatterGain(breeze: number, tuning = WATER_REFLECTION_SWELL_SCATTER) {
  return tuning.swellGainCalm + (tuning.swellGainBreeze - tuning.swellGainCalm) * clamp01Cpu(breeze);
}

/** Pure shoreline coverage fade: 0 exactly at the waterline, 1 after the configured width inside. */
export function waterEdgeFade(distanceInsideM: number, tuning = WATER_SHORE_TUNING) {
  return smoothstepCpu(0, tuning.edgeFadeWidthM, distanceInsideM);
}

/** Pure depth coverage fade for clear shallow water; complements the world-space waterline fade. */
export function waterDepthFade(depthM: number, tuning = WATER_SHORE_TUNING) {
  return smoothstepCpu(0, tuning.depthFadeWidthM, depthM);
}

/** Pure foam-breakup gate used to verify the shader keeps soft but real zero areas. */
export function waterFoamBreakupGate(breakup: number, tuning = WATER_SHORE_TUNING) {
  return smoothstepCpu(tuning.foamBreakupLow, tuning.foamBreakupHigh, breakup);
}

/** Pure along-shore patch gate: unlike the old constant floor, calm stretches reach exactly zero. */
export function waterFoamPatchGate(cluster: number, tuning = WATER_SHORE_TUNING) {
  return smoothstepCpu(tuning.foamPatchLow, tuning.foamPatchHigh, cluster);
}

/**
 * Preloads the tiled normal and foam maps for water rendering.
 * Resolves immediately in Node unit tests without network calls.
 */
export function waitForWaterTextures(timeoutMs = 5000): Promise<void> {
  if (waterTexturesPromise) return waterTexturesPromise;
  if (typeof window === "undefined" || typeof fetch !== "function" || typeof createImageBitmap !== "function") {
    waterTexturesPromise = Promise.resolve();
    return waterTexturesPromise;
  }

  waterTexturesPromise = (async () => {
    const loader = new TextureLoader();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const work = Promise.all([
        loader.loadAsync(new URL("./water/water_normal_a.webp", window.location.href).href),
        loader.loadAsync(new URL("./water/water_foam.webp", window.location.href).href),
      ]);
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("water textures timeout")), timeoutMs);
      });
      const [nA, foam] = await Promise.race([work, timeout]);
      waterNormalATex.dispose();
      waterFoamTex.dispose();
      waterNormalATex = configureWaterTexture(nA);
      waterFoamTex = configureWaterTexture(foam);
    } catch {
      // Keep neutral fallback textures if water maps are unavailable.
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  })();

  return waterTexturesPromise;
}

export interface WaterMaterialOptions {
  /** Default true: use the water-only low-passed surface height copy. */
  depthSmoothing?: boolean;
  /** Default true: organic shallow optical-depth breakup. */
  depthBreakup?: boolean;
  /** Default true: reduce the artificial mirror floor in steep down-views. */
  reflectionFloor?: boolean;
  /** Default true: five-tap reflection colour prefilter; false is a diagnostic single tap. */
  reflectionPrefilter?: boolean;
}

export function waterMaterial(
  surface: SurfaceData,
  reflection?: ReturnType<typeof reflector>,
  lakeY = 180.03,
  contacts?: WaterContactMap,
  reflectionScatter = 1,
  options: WaterMaterialOptions = {},
) {
  if (!Number.isFinite(reflectionScatter) || reflectionScatter < 0 || reflectionScatter > 3) throw new Error("reflectionScatter: Zahl 0–3 erwartet");
  const qaParams = typeof window === "undefined" ? null : new URLSearchParams(window.location.search);
  // P0 diagnostic experiment (`?refldiffuse=1`): keep much more wave diffusion in distant/steep
  // aerial reflections. Production defaults are unchanged; the capture comparison decides whether
  // the rib-crown smear is under-diffused planar reflection rather than a water-colour artifact.
  const reflectionDistanceFloor = qaParams?.has("refldiffuse") ? 0.52 : WATER_REFLECTION_DISTORTION.distanceFloor;
  const reflectionSteepFloor = qaParams?.has("refldiffuse") ? 0.76 : WATER_REFLECTION_DISTORTION.steepViewFloor;
  const material = new MeshPhysicalNodeMaterial({
    side: DoubleSide,
    transparent: true,
    depthWrite: false,
    roughness: 0.09,
    metalness: 0.0,
    ior: 1.333,
  });

  const p = positionWorld;
  const depthSmoothing = options.depthSmoothing !== false;
  const depthBreakupEnabled = options.depthBreakup !== false;
  const reflectionFloorEnabled = options.reflectionFloor !== false;
  const reflectionPrefilterEnabled = options.reflectionPrefilter !== false;
  // The water copy contains identical hydrology channels but a low-passed terrain height in r.
  // Using it for all water terms keeps the fetch count unchanged; terrain shading still uses the raw map.
  const field = depthSmoothing ? surface.sampleWater(p.xz) : surface.sample(p.xz);
  const surfUv = p.xz.sub(surface.origin).div(surface.size);
  const surfEdgeFade = smoothstep(0.0, 0.025, surfUv.x)
    .mul(smoothstep(0.0, 0.025, surfUv.y))
    .mul(smoothstep(0.0, 0.025, surfUv.x.oneMinus()))
    .mul(smoothstep(0.0, 0.025, surfUv.y.oneMinus()));
  const terrainDepth = p.y.sub(field.r).max(0);
  const lake = attribute("lake", "float");
  // field.b is zero at the visible waterline and negative inside both lakes and rivers.
  // This narrow world-space coverage fade is shared by body alpha and foam: even where
  // the bed drops quickly, the first metre stays slightly translucent instead of drawing
  // a hard turquoise or white vector contour at aerial resolutions.
  // lake_outline is exported 18 m outside the visible waterline and waterSample adds another 3 m.
  // Correct that lake-only offset locally so edge coverage actually happens at the visible waterline;
  // river field.b already uses the visible centreline semantics and must not be shifted.
  const effectiveShoreB = mix(field.b, field.b.add(15.0), lake);
  const footprint = lake.greaterThan(0.5).and(field.a.lessThanEqual(-3)).or(lake.lessThan(0.5).and(field.a.greaterThan(-3)));
  material.maskNode = p.y.sub(field.r).greaterThan(0.002).and(field.b.lessThan(0.30)).and(footprint);

  const flow = mix(vec2(0.9, 0.43589), attribute("flow", "vec2"), smoothstep(-3, 18, field.a).mul(lake.oneMinus()));
  const along = p.xz.dot(flow);
  const across = p.xz.dot(flow.yx.mul(vec2(-1, 1)));
  const dist = cameraPosition.sub(p).length();

  let contactDistance: Node<"float"> = float(999);
  let contactStrength: Node<"float"> = float(0);
  let contactOutward: Node<"vec2"> = vec2(0, 0);
  if (contacts) {
    const contactUv = p.xz.sub(vec2(contacts.minX, contacts.minZ)).div(vec2(contacts.sizeX, contacts.sizeZ));
    const contactSample = texture(contacts.texture, contactUv);
    const contactBounds = smoothstep(0.0, 0.018, contactUv.x)
      .mul(smoothstep(0.0, 0.018, contactUv.y))
      .mul(smoothstep(0.0, 0.018, contactUv.x.oneMinus()))
      .mul(smoothstep(0.0, 0.018, contactUv.y.oneMinus()));
    contactDistance = contactSample.r.mul(contacts.rangeM);
    contactStrength = contactSample.a.mul(contactBounds);
    contactOutward = vec2(contactSample.g.mul(2).sub(1), contactSample.b.mul(2).sub(1));
  }

  // Hero shoals (island_shoal_a, monument base, wet shore rocks) carry submerged stone terraces that
  // the terrain heightfield does not know about. Using terrain depth (3-6 m) there gave ~87 % alpha
  // of dark water over a pale tread 0.2 m below the surface: a desaturated, milky stepped halo.
  // Estimate the real bed from the baked waterline SDF so the shelf reads as clear turquoise
  // shallows (ref_10) and darkens continuously to the terrain depth beyond the terrace.
  const shelfWeight = smoothstep(float(WATER_CONTACT_SHELF.strengthLow), float(WATER_CONTACT_SHELF.strengthHigh), contactStrength)
    .mul(smoothstep(float(WATER_CONTACT_SHELF.fadeStartM), float(WATER_CONTACT_SHELF.fadeEndM), contactDistance).oneMinus());
  const shelfDepth = contactDistance.mul(float(WATER_CONTACT_SHELF.slope)).add(float(WATER_CONTACT_SHELF.baseDepthM));
  const depth = mix(terrainDepth, terrainDepth.min(shelfDepth), shelfWeight);

  // Broad isotropic domain-warped wind-slick vs wind-ruffled breeze field (70-240 m scale, zero straight stripes, 2 noise calls)
  const windWarp = vec2(
    sin(p.z.mul(0.0085).add(p.x.mul(0.0049))).add(cos(p.x.mul(0.0061).sub(p.z.mul(0.0073))).mul(0.65)),
    sin(p.x.mul(0.0079).sub(p.z.mul(0.0053))).add(cos(p.z.mul(0.0067).add(p.x.mul(0.0057))).mul(0.65)),
  ).mul(0.45);
  const windUvLarge = vec2(
    p.x.mul(0.8387).sub(p.z.mul(0.5446)),
    p.x.mul(0.5446).add(p.z.mul(0.8387)),
  ).mul(0.0046).add(windWarp).add(vec2(time.mul(-0.0028), time.mul(0.0021)));
  const windUvMed = vec2(
    p.x.mul(0.3746).add(p.z.mul(0.9272)),
    p.z.mul(0.3746).sub(p.x.mul(0.9272)),
  ).mul(0.0112).add(windWarp.mul(1.25)).add(vec2(time.mul(0.0036), time.mul(-0.0029)));
  const windLarge = mx_noise_float(windUvLarge).mul(0.5).add(0.5);
  const windMed = mx_noise_float(windUvMed).mul(0.5).add(0.5);
  const windPatch = windLarge.mul(0.62).add(windMed.mul(0.38)).clamp(0, 1);
  const breeze = smoothstep(0.24, 0.76, windPatch);
  const slick = breeze.oneMinus();

  // Cheap aperiodic close ripple helper (zero noise calls; feeds close UV warp, depth ripple & foam breakup)
  const closeRipple = sin(p.x.mul(0.37).sub(p.z.mul(0.29)).add(windMed.mul(3.1)).sub(time.mul(0.95)))
    .mul(0.58)
    .add(cos(p.x.mul(0.23).add(p.z.mul(0.41)).sub(windLarge.mul(2.7)).add(time.mul(0.72))).mul(0.42));
  const closeRippleNorm = closeRipple.mul(0.5).add(0.5).clamp(0, 1);

  // The water surface is a triangular mesh intersecting terrain, so an unwarped distance fade still
  // reads as a polygonal vector contour from F2/H1. Bend the shoreline phase with the already computed
  // broad wind field plus the cheap close ripple. The broad component prevents periodic scallops;
  // the close component breaks the short triangle-scale segments. No extra noise or texture fetch.
  const shorePhaseWarp = windLarge.sub(0.5).mul(1.65)
    .add(windMed.sub(0.5).mul(0.85))
    .add(closeRippleNorm.sub(0.5).mul(0.72));
  const warpedShoreB = effectiveShoreB.add(shorePhaseWarp);
  const waterEdgeFade = smoothstep(float(-WATER_SHORE_TUNING.edgeFadeWidthM), float(0), warpedShoreB).oneMinus();

  // Near-field detail normal maps faded cleanly out BEFORE periodic tiling becomes visible (dist 25..165 m)
  const texFade1 = smoothstep(25, 115, dist).oneMinus();
  const texFade2 = smoothstep(45, 165, dist).oneMinus();
  const microDetail = smoothstep(5, 24, dist).oneMinus();
  const c1 = 0.9563, s1 = 0.2924; // 17 deg
  const c2 = 0.1219, s2 = 0.9925; // 83 deg
  const warpClose = vec2(
    windMed.sub(0.5).mul(1.5).add(closeRipple.mul(0.22)),
    windLarge.sub(0.5).mul(-1.4).sub(closeRipple.mul(0.18)),
  );
  const uvA1 = vec2(p.x.mul(c1).sub(p.z.mul(s1)), p.x.mul(s1).add(p.z.mul(c1))).div(4.2).add(warpClose).add(vec2(time.mul(-0.14), time.mul(0.07)));
  const uvA2 = vec2(p.x.mul(c2).sub(p.z.mul(s2)), p.x.mul(s2).add(p.z.mul(c2))).div(11.5).sub(warpClose).add(vec2(time.mul(0.09), time.mul(-0.08)));
  const uvMicro = vec2(p.x.mul(0.82).sub(p.z.mul(0.57)), p.x.mul(0.57).add(p.z.mul(0.82))).div(1.35).add(vec2(time.mul(-0.19), time.mul(0.15)));
  const r1 = texture(waterNormalATex, uvA1).xy.mul(2).sub(1);
  const r2 = texture(waterNormalATex, uvA2).xy.mul(2).sub(1);
  const rMicro = texture(waterNormalATex, uvMicro).xy.mul(2).sub(1);
  const nA1 = vec2(r1.x.mul(c1).add(r1.y.mul(s1)), r1.x.mul(-s1).add(r1.y.mul(c1))).mul(texFade1.mul(float(WATER_SPECULAR.rippleA1)));
  const nA2 = vec2(r2.x.mul(c2).add(r2.y.mul(s2)), r2.x.mul(-s2).add(r2.y.mul(c2))).mul(texFade2.mul(float(WATER_SPECULAR.rippleA2)));
  const nLakeClose = nA1.add(nA2).mul(mix(float(0.55), float(1.30), breeze))
    .add(vec2(rMicro.x.mul(0.82).add(rMicro.y.mul(0.57)), rMicro.x.mul(-0.57).add(rMicro.y.mul(0.82))).mul(microDetail.mul(0.026)));

  // Loop-free phase-shifted river flow normals (faded cleanly over dist 35..165 m to avoid aerial tiling)
  const sampleFlowNormal = (wp: typeof p.xz, fd: typeof flow, scale: number, cycleHz: number, flowDist: number) => {
    const p0 = fract(time.mul(cycleHz));
    const p1 = fract(time.mul(cycleHz).add(0.5));
    const w = abs(p0.mul(2).sub(1));
    const n0 = texture(waterNormalATex, wp.mul(scale).sub(fd.mul(p0.mul(flowDist * scale)))).xy.mul(2).sub(1);
    const n1 = texture(waterNormalATex, wp.mul(scale).sub(fd.mul(p1.mul(flowDist * scale))).add(vec2(0.31, 0.57))).xy.mul(2).sub(1);
    return mix(n0, n1, w);
  };
  const flowWeight = smoothstep(-4, 22, field.a).mul(lake.oneMinus());
  const flowTexFade = smoothstep(35, 165, dist).oneMinus();
  const nf1 = sampleFlowNormal(p.xz, flow, 0.14, 0.14, 1.85);
  const nf2 = sampleFlowNormal(p.xz, flow, 0.32, 0.20, 1.25).mul(microDetail.mul(0.75).add(0.25));
  const nFlow = nf1.mul(0.046).add(nf2.mul(0.024)).mul(flowTexFade);
  const nClose = mix(nLakeClose, nFlow, flowWeight.mul(0.75));

  // Close procedural wind wavelets strictly guarded to dist < 28 m (zero ALU cost on flight/aerial views)
  const eps = 0.30;
  const hWave = (xz: typeof p.xz) => {
    const bend = sin(xz.x.mul(0.11).sub(xz.y.mul(0.14))).mul(0.75);
    const u1 = vec2(
      xz.x.mul(0.9205).sub(xz.y.mul(0.3907)).add(bend),
      xz.x.mul(0.3907).add(xz.y.mul(0.9205)).sub(bend.mul(0.7)),
    ).mul(0.34);
    const w1 = mx_noise_float(u1.add(vec2(time.mul(-0.15), time.mul(0.08))));
    const w2 = sin(xz.x.mul(-0.49).sub(xz.y.mul(0.91)).add(w1.mul(2.4)).add(time.mul(0.85))).mul(0.42);
    return w1.add(w2);
  };
  const nearWaveFade = smoothstep(8, 28, dist).oneMinus();
  const waveAmp = mix(float(0.018), float(0.048), breeze);
  const nWaveXZ = Fn(() => {
    const out = vec2(0, 0).toVar();
    If(nearWaveFade.greaterThan(0.005), () => {
      const h0 = hWave(p.xz);
      const hx = hWave(p.xz.add(vec2(eps, 0)));
      const hz = hWave(p.xz.add(vec2(0, eps)));
      out.assign(vec2(h0.sub(hx), h0.sub(hz)).div(eps).mul(nearWaveFade.mul(waveAmp)));
    });
    return out;
  })();

  // Analytic derivatives of 5 incommensurate non-orthogonal phase-bent swells (13.9 m, 23.7 m, 39.1 m, 64.3 m, 113.7 m)
  // Zero periodic waffle/grid at any angle or altitude; breaks up glassy/oily reflections with ~12 ALU ops total
  const medSwellFade = smoothstep(40, 160, dist).oneMinus();
  const midSwellFade = smoothstep(140, 340, dist).oneMinus();
  // The two longest swells must survive into the same aerial range in which the planar mirror
  // would otherwise resolve low-LOD mountains as glassy polygonal sheets. With `reflscatter=0`
  // the legacy 80-220 m fade is restored as well, so the diagnostic really compares the whole
  // water-reflection lever rather than only removing its extra UV perturbation.
  const farSwellFade = reflectionScatter > 0
    ? smoothstep(float(WATER_REFLECTION_SWELL_SCATTER.farSwellFadeStartM), float(WATER_REFLECTION_SWELL_SCATTER.farSwellFadeEndM), dist).oneMinus()
    : smoothstep(80, 220, dist).oneMinus();
  const ph0 = p.x.mul(0.3411).add(p.z.mul(0.2966)).add(windMed.mul(3.6)).sub(windLarge.mul(2.1)).sub(time.mul(0.68));
  const ph1 = p.x.mul(0.2506).add(p.z.mul(0.0863)).add(windMed.mul(2.9)).sub(time.mul(0.52));
  const ph2 = p.x.mul(0.0628).add(p.z.mul(0.1479)).add(windLarge.mul(3.4)).add(time.mul(0.38));
  const ph3 = p.x.mul(-0.0503).add(p.z.mul(0.0838)).sub(windMed.mul(2.5)).sub(time.mul(0.29));
  const ph4 = p.x.mul(-0.0528).add(p.z.mul(0.0162)).add(windLarge.mul(2.7)).add(time.mul(0.21));
  const cS0 = cos(ph0).mul(medSwellFade.mul(0.024));
  const cS1 = cos(ph1).mul(midSwellFade.mul(0.025));
  const cS2 = cos(ph2).mul(midSwellFade.mul(0.023));
  const cS3 = cos(ph3).mul(farSwellFade.mul(0.009));
  const cS4 = cos(ph4).mul(farSwellFade.mul(0.008));
  // Keep the raw directional swell slopes available for the reflection-only scatter path below;
  // the lighting normal still receives the conservative breeze/wind-patch attenuation as before.
  const nBroadSwell = vec2(
    cS0.mul(0.7547).add(cS1.mul(0.9455)).add(cS2.mul(0.3907)).add(cS3.mul(-0.5150)).add(cS4.mul(-0.9563)),
    cS0.mul(0.6561).add(cS1.mul(0.3256)).add(cS2.mul(0.9205)).add(cS3.mul(0.8572)).add(cS4.mul(0.2924)),
  );
  const nBroad = nBroadSwell.mul(mix(float(0.60), float(1.45), breeze))
    .mul(smoothstep(0.34, 0.84, windLarge.mul(0.55).add(windMed.mul(0.45))).mul(0.85).add(0.15));

  // Aerial water still needs imperfect reflections after all tiled textures and coherent swells fade.
  // A finite-difference normal from the already domain-warped large wind-noise field gives broad,
  // non-repeating wind-patch distortion instead of reintroducing straight periodic wave bands.
  const windGradEps = 0.045;
  const windLargeX = mx_noise_float(windUvLarge.add(vec2(windGradEps, 0))).mul(0.5).add(0.5);
  const windLargeZ = mx_noise_float(windUvLarge.add(vec2(0, windGradEps))).mul(0.5).add(0.5);
  const windNoiseGrad = vec2(windLargeX.sub(windLarge), windLargeZ.sub(windLarge)).div(windGradEps);
  const farNoiseNormalFade = smoothstep(float(WATER_REFLECTION_SWELL_SCATTER.distanceStartM), float(WATER_REFLECTION_SWELL_SCATTER.distanceEndM), dist);
  const nWindPatch = windNoiseGrad.mul(farNoiseNormalFade.mul(mix(float(0.020), float(0.060), breeze)));

  const baseNormalXZ = nClose.add(nWaveXZ).add(nBroad).add(nWindPatch);
  const contactWaveFade = smoothstep(0.10, 3.0, contactDistance).oneMinus().mul(contactStrength);
  const contactRipple = sin(contactDistance.mul(5.2).sub(time.mul(1.7))).mul(contactWaveFade).mul(0.035);
  const normalXZ = baseNormalXZ.add(contactOutward.mul(contactRipple));
  const normal = vec3(normalXZ.x, 1, normalXZ.y).normalize();
  material.normalNode = transformNormalToView(normal);

  // Water does not hold a crisp cast shadow: in-scattering lifts the umbra and the moving surface
  // smears the penumbra. Lift the received shadow floor and look the shadow map up through a
  // wave-displaced position so hard arch/monument edges soften and wobble (zero extra fetches).
  material.receivedShadowPositionNode = p.add(vec3(normalXZ.x, 0, normalXZ.y).mul(float(WATER_SHADOW.waveOffsetM)));
  material.receivedShadowNode = Fn(([shadow]: [Node<"float">]) => mix(float(WATER_SHADOW.floor), float(1), shadow)) as unknown as () => Node;

  // Calm sky-reflecting slicks (0.04) vs wind-ruffled darker patches (0.24)
  material.roughnessNode = mix(float(0.04), float(0.24), breeze.mul(0.84).add(windMed.mul(0.16))).clamp(0.04, 0.25);

  const toEye = cameraPosition.sub(p).normalize();
  const ndotv = normal.dot(toEye).clamp(0.001, 1);
  const fresnel = float(0.025).add(float(0.975).mul(float(1).sub(ndotv).max(0.0001).pow(5))).clamp(0.025, 0.88);

  // Patchy along-shore sediment clusters are evaluated once and shared by optical depth and foam.
  const foamCluster = sin(p.x.mul(0.17).add(p.z.mul(0.11)).add(windLarge.mul(4.2)))
    .add(cos(p.x.mul(0.13).sub(p.z.mul(0.21)).sub(windMed.mul(3.8))).mul(0.75))
    .mul(0.28).add(0.5).clamp(0, 1);

  // Calm desaturated STYLE.md coastal slate-turquoise Beer-Lambert water body (never Caribbean neon, never murky brown-grey)
  const shallowClear = smoothstep(0.04, 0.90, depth);
  const shallowTrans = smoothstep(0.0, 0.85, depth);
  const depthBreakupFade = smoothstep(float(WATER_DEPTH_BREAKUP.startDepthM), float(WATER_DEPTH_BREAKUP.fullDepthM), depth)
    .mul(smoothstep(float(WATER_DEPTH_BREAKUP.fadeStartM), float(WATER_DEPTH_BREAKUP.fadeEndM), depth).oneMinus());
  const depthBreakup = depthBreakupEnabled
    ? foamCluster.sub(0.5).mul(float(WATER_DEPTH_BREAKUP.clusterAmountM)).add(closeRipple.mul(float(WATER_DEPTH_BREAKUP.rippleAmountM))).mul(depthBreakupFade)
    : closeRipple.mul(0.04);
  const depthMod = depth.add(depthBreakup).max(0);
  const absorb = float(1).sub(depthMod.mul(float(WATER_DEPTH_TINT.absorbPerM)).negate().exp());
  const effAbsorb = absorb.max(lake.oneMinus().mul(smoothstep(0.15, 1.2, depth).mul(0.52)));
  // ref_10 depth ramp: luminous (but not neon) turquoise over pale sand in the first metre,
  // teal through the shelf, then a cooler blue body. Driven by the same Beer-Lambert absorb.
  const shallowCol = color(new Color(WATER_DEPTH_TINT.shallowHex));
  const midCol = color(new Color(WATER_DEPTH_TINT.midHex));
  const deepCol = color(new Color(WATER_DEPTH_TINT.deepHex));
  const waterBodyBase = mix(
    mix(shallowCol, midCol, smoothstep(float(WATER_DEPTH_TINT.midAbsorbLow), float(WATER_DEPTH_TINT.midAbsorbHigh), effAbsorb)),
    deepCol,
    smoothstep(float(WATER_DEPTH_TINT.deepAbsorbLow), float(WATER_DEPTH_TINT.deepAbsorbHigh), effAbsorb),
  );
  // Visible +-14% wind-slick vs wind-ruffled luminance modulation for natural windswept depth from H1/H2/F1/F2
  const windLuma = mix(float(1.14), float(0.86), breeze.mul(effAbsorb.mul(0.80).add(0.20)));
  const macroTone = mix(float(0.95), float(1.05), windMed);
  const waterBody = waterBodyBase.mul(windLuma).mul(macroTone);

  // Crisp, lacy, patchy coastal seafoam breakup right at shallow 0.01..0.32 m waterline (never foggy blur or solid bank outline)
  const isOpenLake = smoothstep(2.0, 28.0, field.a).oneMinus().mul(lake);
  const foamWarp = vec2(closeRipple.mul(0.14), closeRipple.mul(-0.12));
  const foamUv1 = vec2(along.div(3.4).sub(time.mul(0.06)), across.div(3.4).add(time.mul(0.02))).add(foamWarp);
  const foamUv2 = vec2(p.x.mul(0.76).sub(p.z.mul(0.65)), p.x.mul(0.65).add(p.z.mul(0.76))).div(7.2).sub(foamWarp);
  const foamTex1 = texture(waterFoamTex, foamUv1).r;
  const foamTex2 = texture(waterFoamTex, foamUv2).r;

  const swashWave = sin(depth.mul(25.0).sub(time.mul(1.6)).add(foamCluster.mul(5.0))).mul(0.5).add(0.5);

  const shallowFoamZone = smoothstep(0.008, 0.032, depth).mul(smoothstep(0.05, 0.32, depth).oneMinus());
  const contactLap = smoothstep(0.006, 0.022, depth).mul(smoothstep(0.022, 0.085, depth).oneMinus())
    .mul(float(WATER_SHORE_TUNING.foamContactPeak));
  const foamShape = shallowFoamZone
    .mul(swashWave.mul(float(WATER_SHORE_TUNING.foamSwashWave)).add(float(WATER_SHORE_TUNING.foamSwashBase)))
    .max(contactLap);

  const foamBreakup = foamTex1.mul(0.56).add(foamTex2.mul(0.30)).add(closeRippleNorm.mul(0.14));
  // Both gates reach exactly zero. The old additive patch floor painted a continuous bright
  // waterline everywhere; the wider smoothstep ranges keep the remaining foam lacy instead of hard.
  const foamBreakupMask = smoothstep(float(WATER_SHORE_TUNING.foamBreakupLow), float(WATER_SHORE_TUNING.foamBreakupHigh), foamBreakup);
  const foamPatchMask = smoothstep(float(WATER_SHORE_TUNING.foamPatchLow), float(WATER_SHORE_TUNING.foamPatchHigh), foamCluster);
  const foamDistFade = smoothstep(95, 210, dist).oneMinus();
  const contactFoam = smoothstep(float(0.05), float(WATER_FOAM_LINE.contactBandM), contactDistance).oneMinus()
    .mul(contactStrength)
    .mul(foamBreakupMask.mul(0.70).add(0.30))
    .mul(foamPatchMask.mul(0.75).add(0.25))
    .mul(foamDistFade)
    .mul(0.95);
  // Thin, broken waterline foam keyed to the real (shelf-adjusted) bed depth. The old depth foam is
  // multiplied by waterEdgeFade, which is ~0 exactly at the waterline, so no line ever survived.
  // fwidth keeps the band >= ~1-2 px on steep banks/far shores and a few decimetres on flat beaches;
  // the swash breathes with world time only (frozen time => frozen line).
  const lineWidth = fwidth(depth).mul(float(WATER_FOAM_LINE.pixelWidth)).max(float(WATER_FOAM_LINE.minDepthM)).min(float(WATER_FOAM_LINE.maxDepthM));
  const lineSwash = sin(time.mul(float(WATER_FOAM_LINE.swashHz)).add(foamCluster.mul(6.2832)).add(along.mul(0.07)))
    .mul(float(WATER_FOAM_LINE.swashAmount)).add(1);
  const lineOuter = lineWidth.mul(lineSwash);
  const lineBand = smoothstep(float(0.0), lineWidth.mul(0.35), depth)
    .mul(smoothstep(lineOuter.mul(0.6), lineOuter.mul(1.8), depth).oneMinus());
  const lineBreakup = smoothstep(float(WATER_FOAM_LINE.breakupLow), float(WATER_FOAM_LINE.breakupHigh), foamBreakup)
    .mul(smoothstep(float(WATER_FOAM_LINE.gapLow), float(WATER_FOAM_LINE.gapHigh), foamCluster));
  const lineDistFade = smoothstep(float(WATER_FOAM_LINE.fadeStartM), float(WATER_FOAM_LINE.fadeEndM), dist)
    .mul(float(1 - WATER_FOAM_LINE.farFloor)).oneMinus();
  const foamLine = lineBand.mul(lineBreakup).mul(lineDistFade).mul(surfEdgeFade)
    .mul(mix(float(WATER_FOAM_LINE.riverStrength), float(WATER_FOAM_LINE.lakeStrength), lake));
  const foamFactor = foamBreakupMask
    .mul(foamShape)
    .mul(foamPatchMask)
    .mul(isOpenLake)
    .mul(waterEdgeFade)
    .mul(surfEdgeFade)
    .mul(foamDistFade)
    .mul(float(WATER_SHORE_TUNING.foamStrength))
    .max(contactFoam)
    .max(foamLine)
    .clamp(0, float(WATER_SHORE_TUNING.foamMax));

  // Daylight Voronoi shallow-water caustics (ported from shader_reference/water.gdshader caustics_lod)
  const hash22 = (p2: typeof p.xz) => {
    const p3 = fract(vec3(p2.x, p2.y, p2.x).mul(vec3(0.1031, 0.1030, 0.0973)));
    const shifted = p3.add(dot(p3, vec3(p3.y, p3.z, p3.x).add(33.33)));
    return fract(vec2(shifted.x.add(shifted.y), shifted.x.add(shifted.z)).mul(vec2(shifted.z, shifted.y)));
  };
  const voronoiWeb = (p2: typeof p.xz, ct: Node<"float">) => {
    const i = floor(p2);
    const f = fract(p2);
    const baseG = mix(vec2(-1.0), vec2(0.0), step(vec2(0.5), f));
    const cellDist = (gx: number, gy: number) => {
      const g = baseG.add(vec2(gx, gy));
      const oHash = hash22(i.add(g));
      const o = vec2(0.5).add(sin(vec2(ct).add(oHash.mul(6.2831))).mul(0.40));
      const diff = g.add(o).sub(f);
      return dot(diff, diff);
    };
    const d00 = cellDist(0, 0);
    const d10 = cellDist(1, 0);
    const d01 = cellDist(0, 1);
    const d11 = cellDist(1, 1);
    const f1 = d00.min(d10).min(d01.min(d11));
    const f2 = d00.max(d10).min(d01.max(d11)).min(d00.min(d10).max(d01.min(d11)));
    const e = float(1.0).sub(sqrt(f2.max(0.0001)).sub(sqrt(f1.max(0.0001))).mul(1.48)).clamp(0, 1);
    return e.mul(e).mul(sqrt(e.max(0.0001)));
  };
  const caustVis = smoothstep(0.03, 0.24, depth).mul(depth.mul(-0.52).exp()).mul(smoothstep(45, 110, dist).oneMinus());
  const caust = Fn(() => {
    const out = float(0).toVar();
    If(caustVis.greaterThan(0.005), () => {
      const ct = time.mul(0.38);
      const caustP = p.xz.add(normalXZ.mul(0.45)).mul(0.55);
      const cp1 = vec2(caustP.x.mul(0.866).sub(caustP.y.mul(0.5)), caustP.x.mul(0.5).add(caustP.y.mul(0.866)))
        .add(vec2(ct.mul(0.08), ct.mul(0.05)));
      const cp2 = vec2(caustP.x.mul(0.707).add(caustP.y.mul(0.707)), caustP.x.mul(-0.707).add(caustP.y.mul(0.707)))
        .mul(1.32)
        .sub(vec2(ct.mul(0.07), ct.mul(-0.09)));
      const caust1 = voronoiWeb(cp1, ct);
      const caust2 = voronoiWeb(cp2, ct.mul(-0.86));
      out.assign(caust1.mul(caust2).mul(1.20).add(caust1.add(caust2).mul(0.07)).clamp(0, 1.1));
    });
    return out;
  })();

  // Physical Schlick Fresnel + Real-Time Planar Reflection (`reflector()`) blended smoothly with palette-matched analytic sky
  const reflectDir = reflect(toEye.negate(), normal);
  const reflY = reflectDir.y.clamp(0, 1);
  const reflHorizon = color(swatch("cloud_cream").clone().lerp(swatch("haze"), 0.25));
  const reflMid = color(swatch("sky_blue").clone().lerp(swatch("haze"), 0.14));
  const reflZenith = color(swatch("sky_blue").clone().multiply(new Color(0.52, 0.68, 0.86)));
  const analyticSky = mix(mix(reflHorizon, reflMid, smoothstep(0.01, 0.22, reflY)), reflZenith, smoothstep(0.18, 0.65, reflY));

  let finalRefl: Node<"vec3"> = analyticSky.mul(0.66);
  if (reflection) {
    // Distort the planar reflection with a filtered copy of the wave slope, not with the
    // full lighting normal. Close lighting ripples may stay crisp while the mirror image
    // remains coherent; shallow/wind-ruffled water still receives a stronger breakup.
    const reflectionZone = smoothstep(
      float(WATER_REFLECTION_DISTORTION.shoreFullDepthM),
      float(WATER_REFLECTION_DISTORTION.shoreFadeDepthM),
      depth,
    ).oneMinus().max(breeze.mul(float(WATER_REFLECTION_DISTORTION.breezeAgitation)));
    const reflectionDistanceScale = smoothstep(
      float(WATER_REFLECTION_DISTORTION.distanceNearM),
      float(WATER_REFLECTION_DISTORTION.distanceFarM),
      dist,
    ).oneMinus()
      .mul(float(1 - reflectionDistanceFloor))
      .add(float(reflectionDistanceFloor));
    // Use the macroscopic incidence of the flat water plane, not the noisy microfacet ndotv,
    // so the view-angle filter itself cannot imprint additional wave-scale brightness bands.
    const viewElevation = toEye.y.clamp(0, 1);
    const reflectionViewScale = smoothstep(
      float(WATER_REFLECTION_DISTORTION.steepViewStart),
      float(WATER_REFLECTION_DISTORTION.steepViewEnd),
      viewElevation,
    ).oneMinus()
      .mul(float(1 - reflectionSteepFloor))
      .add(float(reflectionSteepFloor));
    const reflectionSlopeScale = mix(
      float(WATER_REFLECTION_DISTORTION.calmNormalScale),
      float(WATER_REFLECTION_DISTORTION.roughNormalScale),
      reflectionZone,
    ).mul(reflectionDistanceScale).mul(reflectionViewScale);
    const reflectionBaseXZ = normalXZ.mul(reflectionSlopeScale);
    // Reuse the analytic long-swell vector as a reflection-only perturbation once close textures fade.
    // This deliberately bypasses the distance floor of the legacy distortion filter: angular water-slope
    // scatter does not shrink simply because the water fragment is farther away, while the low-LOD terrain
    // facets visible in the mirror become larger and need more breakup there. One vector multiply+add,
    // no extra texture fetch/noise; `reflscatter=0` removes the term completely for QA A/B captures.
    const reflectionSwellGain = mix(
      float(WATER_REFLECTION_SWELL_SCATTER.swellGainCalm),
      float(WATER_REFLECTION_SWELL_SCATTER.swellGainBreeze),
      breeze,
    ).mul(reflectionViewScale).mul(float(reflectionScatter));
    const reflectionXZ = reflectionScatter > 0
      ? reflectionBaseXZ.add(nBroadSwell.mul(farNoiseNormalFade).mul(reflectionSwellGain))
      : reflectionBaseXZ;

    // World x/z is not screen x/y. Project the slope into the camera azimuth frame:
    // slope across the view shifts horizontally, slope along the view shifts vertically.
    // This removes the artificial world-axis-aligned horizontal/rectangular banding while
    // keeping the physically important in-plane reflection perturbation.
    const viewXZ = cameraPosition.xz.sub(p.xz);
    const viewLenXZ = viewXZ.length().max(0.75);
    const viewAlong = viewXZ.div(viewLenXZ);
    const viewAcross = vec2(viewAlong.y, viewAlong.x.negate());
    const reflectionUVOffset = vec2(
      reflectionXZ.dot(viewAcross).mul(float(WATER_REFLECTION_DISTORTION.uvScaleX)),
      reflectionXZ.dot(viewAlong).mul(float(WATER_REFLECTION_DISTORTION.uvScaleY)),
    );
    const reflectionUV = screenUV.flipX().add(reflectionUVOffset).clamp(vec2(0.002), vec2(0.998));
    reflection.uvNode = reflectionUV;
    const reflectionDepth = reflection.getDepthNode() as unknown as { uvNode: unknown; r: Node<"float"> };
    reflectionDepth.uvNode = reflection.uvNode;

    // The planar target is a quarter of screen resolution. Filter its colour over ~2/3 of a reflected
    // texel so magnification cannot read as hard vector facets; the depth sample remains
    // single-tap so object/sky coverage does not bleed across silhouettes.
    const reflectionTexel = vec2(1).div(screenSize.mul(float(WATER_REFLECTION_PASS.resolutionScale)));
    // Stair steps at 0.20 come from the aliased low-res target, not from bilinear filtering. Rotate the
    // 4-tap cross per pixel (interleaved gradient noise, screen-space => deterministic under frozen time)
    // and dither the centre by a fraction of a texel: aliased silhouette steps dissolve into a soft,
    // fine-grained edge at the same 5 fetches instead of a regular staircase.
    const ign = interleavedGradientNoise(screenCoordinate);
    const prefilterRadius = float(WATER_REFLECTION_PREFILTER.texelOffset).mul(
      smoothstep(float(WATER_REFLECTION_PREFILTER.farRadiusStartM), float(WATER_REFLECTION_PREFILTER.farRadiusEndM), dist)
        .mul(smoothstep(float(WATER_REFLECTION_PREFILTER.farRadiusSteepStart), float(WATER_REFLECTION_PREFILTER.farRadiusSteepEnd), viewElevation))
        .mul(float(WATER_REFLECTION_PREFILTER.farRadiusGain))
        .add(1),
    );
    const tapAngle = ign.mul(float(Math.PI * 2 * WATER_REFLECTION_PREFILTER.rotationJitter));
    const tapC = cos(tapAngle).mul(prefilterRadius);
    const tapS = sin(tapAngle).mul(prefilterRadius);
    const tapA = vec2(tapC, tapS).mul(reflectionTexel);
    const tapB = vec2(tapS.negate(), tapC).mul(reflectionTexel);
    const centreJitter = vec2(tapS, tapC.negate()).mul(reflectionTexel)
      .mul(float(WATER_REFLECTION_PREFILTER.centreJitter / WATER_REFLECTION_PREFILTER.texelOffset));
    const sampleReflection = (uv: Node<"vec2">) => reflection.sample(uv).rgb;
    const crossWeight = float((1 - WATER_REFLECTION_PREFILTER.centerWeight) / 4);
    const filteredReflection = reflectionPrefilterEnabled
      ? sampleReflection(reflectionUV.add(centreJitter)).mul(float(WATER_REFLECTION_PREFILTER.centerWeight))
        .add(sampleReflection(reflectionUV.add(tapA)).mul(crossWeight))
        .add(sampleReflection(reflectionUV.sub(tapA)).mul(crossWeight))
        .add(sampleReflection(reflectionUV.add(tapB)).mul(crossWeight))
        .add(sampleReflection(reflectionUV.sub(tapB)).mul(crossWeight))
      : sampleReflection(reflectionUV);

    const flatLake = smoothstep(0.35, 3.2, p.y.sub(lakeY).abs()).oneMinus();
    const skyRefl = analyticSky.mul(0.58);
    const geometryCoverage = smoothstep(
      float(WATER_REFLECTION_COVERAGE.skyDepthStart),
      float(WATER_REFLECTION_COVERAGE.skyDepthEnd),
      reflectionDepth.r,
    ).oneMinus();
    const reflTone = filteredReflection.div(filteredReflection.add(vec3(0.42))).mul(0.92)
      .mul(mix(float(1), float(WATER_REFLECTION_COVERAGE.objectBrightnessBoost), geometryCoverage));
    const skyPlanarBlend = mix(float(WATER_REFLECTION_COVERAGE.skyBlendCalm), float(WATER_REFLECTION_COVERAGE.skyBlendBreeze), breeze);
    const objectPlanarBlend = mix(float(WATER_REFLECTION_COVERAGE.objectBlendCalm), float(WATER_REFLECTION_COVERAGE.objectBlendBreeze), breeze);
    const planarBlend = mix(skyPlanarBlend, objectPlanarBlend, geometryCoverage);
    finalRefl = mix(skyRefl, reflTone, planarBlend.mul(flatLake));
  }

  const shoreAlpha = smoothstep(float(0.0), float(WATER_SHORE_TUNING.depthFadeWidthM), depth).mul(waterEdgeFade).mul(surfEdgeFade);
  const riverOrDeep = shallowClear.max(lake.oneMinus().mul(0.80));
  const reflectionFloorViewScale = reflectionFloorEnabled
    ? smoothstep(float(WATER_REFLECTION_FLOOR.steepViewStart), float(WATER_REFLECTION_FLOOR.steepViewEnd), toEye.y.clamp(0, 1)).oneMinus()
      .mul(float(1 - WATER_REFLECTION_FLOOR.steepViewScale)).add(float(WATER_REFLECTION_FLOOR.steepViewScale))
    : float(1);
  const reflFloor = mix(float(0.03), mix(float(0.07), float(0.18), slick), shallowClear.max(lake.oneMinus().mul(0.45)))
    .mul(reflectionFloorViewScale);
  // Steeper Schlick response: looking down shows the depth ramp, grazing water turns into a mirror.
  const reflRaw = fresnel.mul(mix(float(WATER_SPECULAR.fresnelGainBreeze), float(WATER_SPECULAR.fresnelGainCalm), slick))
    .add(mix(float(0.02), float(0.08), slick));
  const reflMix = reflRaw.mul(riverOrDeep.mul(0.82).add(0.18)).mul(foamFactor.oneMinus()).clamp(reflFloor, float(WATER_SPECULAR.reflMax));

  // Energy-conserving split: desaturated coastal underwater diffuse + restrained subsurface scatter + tempered reflection
  const contactMeniscus = smoothstep(0.02, 2.60, contactDistance).oneMinus()
    .mul(contactStrength)
    .mul(foamDistFade)
    .mul(0.55);
  const bodyDiffuse = waterBody.mul(reflMix.mul(0.48).oneMinus()).mul(contactMeniscus.oneMinus());
  material.colorNode = mix(bodyDiffuse, color(swatch("cloud_cream")), foamFactor);

  const shallowBand = smoothstep(0.05, 0.45, depth).mul(smoothstep(0.65, 2.8, depth).oneMinus());
  // Shallow-band single scattering keeps the turquoise shelf luminous under any sun angle.
  const waterScatter = waterBody.mul(mix(float(0.035), float(WATER_DEPTH_TINT.shallowScatter), shallowBand.mul(lake.mul(0.7).add(0.3)))).mul(foamFactor.oneMinus());
  const depthAlpha = mix(float(0.06), float(0.94), effAbsorb.mul(shallowTrans.mul(0.55).add(0.45))).max(fresnel.mul(0.20).mul(shallowClear));
  const foamOpacity = foamFactor.mul(smoothstep(0.0, 0.015, depth)).mul(surfEdgeFade);
  material.opacityNode = shoreAlpha.mul(depthAlpha).max(foamOpacity).clamp(0, 0.98);
  material.specularIntensityNode = mix(float(0.14), float(0.34), slick).mul(shallowClear).mul(shoreAlpha);

  // Crisp ref_10 directional golden sun-glint shimmer + sunlit wavelet crest catch + warm shallow caustics
  // Two-lobe sun specular: a broad, smooth sun path from the macro normal plus tight sparkles
  // from a dedicated small-wave fetch (glint-only, so its tiling never reaches reflections or
  // diffuse lighting; mipmaps flatten it smoothly with distance).
  const half = toEye.add(vec3(sunDirection)).normalize();
  const glintUv = vec2(p.x.mul(0.6428).sub(p.z.mul(0.7660)), p.x.mul(0.7660).add(p.z.mul(0.6428)))
    .div(float(WATER_SPECULAR.sparkleScaleM)).add(vec2(time.mul(0.11), time.mul(-0.13)));
  const glintDetail = texture(waterNormalATex, glintUv).xy.mul(2).sub(1)
    .mul(mix(float(WATER_SPECULAR.sparkleSlopeCalm), float(WATER_SPECULAR.sparkleSlopeBreeze), breeze));
  const glintNormal = vec3(normalXZ.x.mul(2.2).add(glintDetail.x), 1, normalXZ.y.mul(2.2).add(glintDetail.y)).normalize();
  const ndoth = glintNormal.dot(half).max(0.0001);
  const pathNormal = vec3(normalXZ.x.mul(1.4), 1, normalXZ.y.mul(1.4)).normalize();
  const sunPath = pathNormal.dot(half).max(0.0001).pow(float(WATER_SPECULAR.pathPower)).mul(float(WATER_SPECULAR.pathGain));
  const sunGlint = ndoth.pow(float(WATER_SPECULAR.sparklePower)).mul(float(WATER_SPECULAR.sparkleGain)).add(sunPath);
  const waveSlope = normalXZ.length();
  const sunFace = glintNormal.dot(vec3(sunDirection)).clamp(0, 1);
  const grazing = ndotv.oneMinus().clamp(0, 1);
  const crestCatch = smoothstep(0.025, 0.14, waveSlope)
    .mul(sunFace.pow(2))
    .mul(grazing.pow(1.5))
    .mul(smoothstep(20, 460, dist).oneMinus().mul(0.75).add(0.25))
    .mul(0.44);
  const sparkle = sunGlint.mul(mix(float(0.80), float(1.40), breeze)).add(crestCatch)
    .mul(foamFactor.oneMinus())
    .mul(shoreAlpha);
  const causticGlow = color(new Color("#F2EAD2")).mul(caust.mul(0.18).mul(caustVis)).mul(smoothstep(0.015, 0.12, depth)).mul(surfEdgeFade);
  const foamAmbient = color(swatch("cloud_cream")).mul(foamFactor.mul(0.18));
  material.emissiveNode = finalRefl.mul(reflMix).add(waterScatter).mul(shoreAlpha)
    .add(color(new Color("#FFF4D8")).mul(sparkle))
    .add(causticGlow)
    .add(foamAmbient);

  return material;
}

export async function waterSurface(
  region: WaterRegion,
  surface: SurfaceData,
  onReflectionPass?: (active: boolean) => void,
  reflectionEnabled = true,
  reflectionScatter = 1,
  options: WaterMaterialOptions = {},
) {
  const group = new Group();
  const lakeY = (region.lakes[0]?.water_y ?? 180) + 0.03;
  let reflection: ReturnType<typeof reflector> | undefined;
  if (typeof window !== "undefined" && reflectionEnabled) {
    reflection = reflector(WATER_REFLECTION_PASS);
    group.userData.reflector = reflection;
    reflection.target.position.set(900, lakeY, 1900);
    reflection.target.rotation.x = -Math.PI / 2;
    group.add(reflection.target);

    const lakeOutline = region.lakes[0]?.outline;
    let lakeBounds: Box3 | null = null;
    if (lakeOutline?.length) {
      lakeBounds = new Box3();
      for (const [lx, lz] of lakeOutline) {
        lakeBounds.expandByPoint(new Vector3(lx, lakeY, lz));
      }
      lakeBounds.min.x -= 140;
      lakeBounds.min.z -= 140;
      lakeBounds.min.y = lakeY - 4;
      lakeBounds.max.x += 140;
      lakeBounds.max.z += 140;
      lakeBounds.max.y = lakeY + 4;
    }
    const projScreenMatrix = new Matrix4();
    const lakeFrustum = new Frustum();

    // Filter reflection pass to REFLECTION_LAYER and reuse main-pass CSM cascade shadow maps (zero extra shadow renders)
    type ShadowRef = { autoUpdate: boolean; needsUpdate: boolean; shadowNode?: { lights?: Array<{ shadow?: { autoUpdate: boolean; needsUpdate: boolean } }> } };
    const baseReflector = reflection.reflector as unknown as {
      getVirtualCamera: (cam: unknown) => { layers: { set: (l: number) => void } };
      updateBefore: (frame: {
        frameId: number;
        camera: PerspectiveCamera;
        scene: { children: Array<{ isDirectionalLight?: boolean; layers: { enable: (l: number) => void }; shadow?: ShadowRef }> };
        renderer?: {
          lighting?: { getNode(scene: unknown): { getLights(): unknown[]; setLights(lights: unknown[]): unknown } };
          _nodes?: { callHashCache?: { delete(keys: unknown[]): unknown } };
        };
      }) => unknown;
    };
    const origUpdateBefore = baseReflector.updateBefore.bind(baseReflector);
    let warmed = false;
    baseReflector.updateBefore = (frame) => {
      if (warmed && lakeBounds) {
        const cam = frame.camera;
        cam.updateMatrixWorld();
        projScreenMatrix.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);
        lakeFrustum.setFromProjectionMatrix(projScreenMatrix, cam.coordinateSystem);
        if (!lakeFrustum.intersectsBox(lakeBounds)) return false;
      }
      const vCam = baseReflector.getVirtualCamera(frame.camera);
      vCam.layers.set(REFLECTION_LAYER);
      const paused: Array<{ shadow: { autoUpdate: boolean; needsUpdate: boolean }; auto: boolean; needs: boolean }> = [];
      const pauseShadow = (sh?: { autoUpdate: boolean; needsUpdate: boolean }) => {
        if (!sh) return;
        paused.push({ shadow: sh, auto: sh.autoUpdate, needs: sh.needsUpdate });
        sh.autoUpdate = false;
        sh.needsUpdate = false;
      };
      for (const child of frame.scene.children) {
        if (child.isDirectionalLight) {
          child.layers.enable(REFLECTION_LAYER);
          if (warmed && child.shadow) {
            pauseShadow(child.shadow);
            for (const lw of child.shadow.shadowNode?.lights ?? []) pauseShadow(lw.shadow);
          }
        }
      }
      // three keeps ONE LightsNode per scene and every nested render overwrites its light list. The
      // mirror camera only sees REFLECTION_LAYER lights, so without restoring, every main-pass object
      // drawn after the water lost the landmark point lights — and each time the lake entered or left
      // the view those objects switched cache keys and rebuilt their node shaders (50-120 ms hitches).
      const lightsNode = frame.renderer?.lighting?.getNode(frame.scene);
      const mainLights = lightsNode?.getLights();
      onReflectionPass?.(true);
      try {
        return origUpdateBefore(frame);
      } finally {
        if (lightsNode && mainLights) {
          lightsNode.setLights(mainLights);
          // The environment cache key is memoised per renderer.info.calls, which the nested render
          // advanced; drop the memo so the rest of the main pass hashes the restored lights again.
          frame.renderer?._nodes?.callHashCache?.delete([frame.scene, lightsNode]);
        }
        onReflectionPass?.(false);
        for (const p of paused) {
          p.shadow.autoUpdate = p.auto;
          p.shadow.needsUpdate = p.needs;
        }
        warmed = true;
      }
    };
  }
  let contacts: WaterContactMap | undefined;
  if (typeof window !== "undefined" && typeof fetch === "function") {
    try {
      const [contourResponse, placementResponse] = await Promise.all([
        fetch(new URL("./water/waterline-contacts.rgba.gz", window.location.href)),
        fetch(new URL("./placements.json", window.location.href)),
      ]);
      if (contourResponse.ok && typeof DecompressionStream === "function") {
        const compressed = await contourResponse.arrayBuffer();
        const stream = new Blob([compressed]).stream().pipeThrough(new DecompressionStream("gzip"));
        const data = new Uint8Array(await new Response(stream).arrayBuffer());
        if (data.length === WATER_CONTACT_TEXTURE_RESOLUTION * WATER_CONTACT_TEXTURE_RESOLUTION * 4) {
          contacts = waterContactTextureFromData(data);
        }
      }
      if (!contacts && placementResponse.ok) {
        contacts = bakeWaterContacts((await placementResponse.json() as { placements: Array<{ asset: string; x: number; z: number; yaw?: number; scale?: number }> }).placements);
      }
    } catch {
      contacts = undefined;
    }
  }
  const mesh = new Mesh(buildWaterGeometry(region), waterMaterial(surface, reflection, lakeY, contacts, reflectionScatter, options));
  mesh.receiveShadow = true;
  group.add(mesh);
  return group;
}
