import {
  Color, DirectionalLight, HemisphereLight, MathUtils, Scene, Vector3, type Node,
} from "three/webgpu";
import { CSMShadowNode } from "three/addons/csm/CSMShadowNode.js";
import {
  Fn, cameraPosition, cameraProjectionMatrixInverse, cameraWorldMatrix, color, dot, float, mix,
  mx_noise_float, output, positionWorld, screenUV, smoothstep, vec2, vec3, vec4,
} from "three/tsl";
import { worldTime as time } from "./world-time.ts";
import { swatch } from "./palette.ts";
import {
  buildCelestialBodiesNode, createCloudBillboards, createSkyEnvironmentTexture,
} from "./sky-bodies.ts";
import { REFLECTION_LAYER, SHADOW_PROXY_LAYER } from "./quality.ts";

/**
 * Late-morning sun: azimuth unchanged (G2 is framed on it), elevation kept at ~31.9°.
 * The lower 26.7° variant from the r4 experiment cost measurable shadow performance; the
 * directional/fill ratio below is the cheaper way to keep midday light from reading flat.
 */
export const sunDirection = new Vector3(-0.56, 0.52, -0.62).normalize();

/**
 * Aerial-perspective tuning. Optical depth is distance times a base term plus a finite
 * exponential aerosol layer. r6 integrates that layer along the straight eye ray instead of
 * evaluating it only at the midpoint. For y(t) = yMid ± span/2 the exact mean is
 * exp(-yMid/H) * sinh(a)/a with a = span/(2H); the shader uses the numerically stable
 * 1 + a²/6 + a⁴/120 expansion (same single exp as r4, only a few extra multiplies).
 * The lower densities and cap compensate the correction so aerial views stay readable.
 */
export const AERIAL_PERSPECTIVE = {
  startM: 140,
  baseDensity: 0.86e-4,
  heightDensity: 3.05e-4,
  refY: 180,
  falloffM: 230,
  maxFog: 0.52,
  valleyMist: 0.075,
  highReliefStartY: 300,
  highReliefEndY: 620,
  highReliefAmount: 0.07,
} as const;

/** Directionally coherent low-cost approximation to a forward-peaked HG/Schlick phase. */
export const SUN_FORWARD_SCATTERING = {
  g: 0.55,
  broadWeight: 0.58,
  narrowWeight: 0.42,
  skyHorizonBoost: 0.34,
  hazeWarmMix: 0.68,
  hazeEnergy: 0.18,
} as const;

export interface AtmosphereTuning {
  /** true: mean exponential height integral; false: r4 midpoint approximation. */
  integratedHeight: boolean;
  /** Multiplies total aerosol optical depth (`?airdensity=`). */
  aerialScale: number;
  /** Multiplies the low-valley mist term (`?valleymist=`). */
  valleyMistScale: number;
  /** Multiplies forward-scatter colour/energy (`?sunforward=`). */
  sunForwardScale: number;
  /** Multiplies high/low haze-colour and cap separation (`?hazesep=`). */
  hazeSeparation: number;
  /** Scales direct sun intensity (`?sunscale=`). */
  sunScale: number;
  /** Scales hemisphere and environment fill (`?fillscale=`). */
  fillScale: number;
}

export const DEFAULT_ATMOSPHERE_TUNING: AtmosphereTuning = {
  integratedHeight: true,
  aerialScale: 1,
  valleyMistScale: 1,
  sunForwardScale: 1,
  hazeSeparation: 1,
  sunScale: 1,
  fillScale: 1,
};

export interface AerialFogOptions {
  integratedHeight?: boolean;
  aerialScale?: number;
  hazeSeparation?: number;
}

const clamp01 = (x: number) => Math.min(1, Math.max(0, x));
const smoothstepCPU = (edge0: number, edge1: number, x: number) => {
  const t = clamp01((x - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
};

/** Normalised forward phase: exactly 1 toward the sun, ~0.135 perpendicular, ~0.05 behind it. */
export function sunForwardPhase(cosTheta: number): number {
  const mu = Math.min(1, Math.max(-1, cosTheta));
  const s = SUN_FORWARD_SCATTERING;
  const ratio = (1 - s.g) / (1 - s.g * mu);
  const broad = ratio * ratio;
  return broad * s.broadWeight + broad * broad * s.narrowWeight;
}

export function sunForwardPhaseNode(cosTheta: Node<"float">): Node<"float"> {
  const s = SUN_FORWARD_SCATTERING;
  // Directions entering this helper are normalized, so the dot product is already in [-1, 1].
  const ratio = float(1 - s.g).div(float(1).sub(cosTheta.mul(s.g)));
  const broad = ratio.mul(ratio);
  return broad.mul(s.broadWeight).add(broad.mul(broad).mul(s.narrowWeight));
}

/** CPU mirror of the r4 midpoint height factor. */
export function midpointHeightFactor(cameraY: number, pointY: number): number {
  const a = AERIAL_PERSPECTIVE;
  const yMid = Math.max((cameraY + pointY) * 0.5, a.refY) - a.refY;
  return Math.exp(-yMid / a.falloffM);
}

/** CPU mirror of the shader's integrated exponential-layer mean (polynomial sinh expansion). */
export function integratedHeightFactor(cameraY: number, pointY: number): number {
  const a = AERIAL_PERSPECTIVE;
  const y0 = Math.max(cameraY - a.refY, 0);
  const y1 = Math.max(pointY - a.refY, 0);
  const yMid = (y0 + y1) * 0.5;
  const x = (y1 - y0) * 0.5 / a.falloffM;
  const x2 = x * x;
  const sinhSeries = 1 + x2 / 6 + x2 * x2 / 120;
  return Math.exp(-yMid / a.falloffM) * sinhSeries;
}

/** Height-dependent fog ceiling: high ridges keep a little more silhouette contrast. */
export function aerialFogCap(pointY: number, hazeSeparation = 1): number {
  const a = AERIAL_PERSPECTIVE;
  const relief = smoothstepCPU(a.highReliefStartY, a.highReliefEndY, pointY);
  return a.maxFog - a.highReliefAmount * relief * hazeSeparation;
}

/** CPU mirror of the shader fog factor (excluding valley mist), used by tests and tooling. */
export function aerialFogFactor(distance: number, cameraY: number, pointY: number, options: AerialFogOptions = {}): number {
  const a = AERIAL_PERSPECTIVE;
  const integrated = options.integratedHeight ?? true;
  const heightFactor = integrated ? integratedHeightFactor(cameraY, pointY) : midpointHeightFactor(cameraY, pointY);
  const density = a.baseDensity + a.heightDensity * heightFactor;
  const depth = Math.max(distance - a.startM, 0) * density * (options.aerialScale ?? 1);
  return Math.min(1 - Math.exp(-depth), aerialFogCap(pointY, options.hazeSeparation ?? 1));
}

function integratedHeightFactorNode(cameraY: Node<"float">, pointY: Node<"float">): Node<"float"> {
  const a = AERIAL_PERSPECTIVE;
  const y0 = cameraY.sub(a.refY).max(0);
  const y1 = pointY.sub(a.refY).max(0);
  const yMid = y0.add(y1).mul(0.5);
  const x = y1.sub(y0).mul(0.5 / a.falloffM);
  const x2 = x.mul(x);
  const sinhSeries = x2.mul(x2.mul(1 / 120).add(1 / 6)).add(1);
  return yMid.mul(-1 / a.falloffM).exp().mul(sinhSeries);
}

function midpointHeightFactorNode(cameraY: Node<"float">, pointY: Node<"float">): Node<"float"> {
  const a = AERIAL_PERSPECTIVE;
  return cameraY.add(pointY).mul(0.5).max(a.refY).sub(a.refY).mul(-1 / a.falloffM).exp();
}

export function aerialFogCapNode(pointY: Node<"float">, hazeSeparation = 1): Node<"float"> {
  const a = AERIAL_PERSPECTIVE;
  const relief = smoothstep(a.highReliefStartY, a.highReliefEndY, pointY);
  return float(a.maxFog).sub(relief.mul(a.highReliefAmount * hazeSeparation));
}

export function aerialFogFactorNode(
  distance: Node<"float">,
  cameraY: Node<"float">,
  pointY: Node<"float">,
  tuning: Pick<AtmosphereTuning, "integratedHeight" | "aerialScale" | "hazeSeparation"> = DEFAULT_ATMOSPHERE_TUNING,
  fogCap: Node<"float"> = aerialFogCapNode(pointY, tuning.hazeSeparation),
): Node<"float"> {
  const a = AERIAL_PERSPECTIVE;
  const heightFactor = tuning.integratedHeight
    ? integratedHeightFactorNode(cameraY, pointY)
    : midpointHeightFactorNode(cameraY, pointY);
  const density = heightFactor.mul(a.heightDensity).add(a.baseDensity);
  const depth = distance.sub(a.startM).max(0).mul(density).mul(tuning.aerialScale);
  return depth.negate().exp().oneMinus().min(fogCap);
}

/** CPU mirror of low-valley mist, including the grazing-angle attenuation missing in r4. */
export function valleyMistFactor(distance: number, pointY: number, viewDirY: number, valleyMistScale = 1): number {
  const a = AERIAL_PERSPECTIVE;
  return (1 - smoothstepCPU(182, 212, pointY))
    * smoothstepCPU(500, 2200, distance)
    * (1 - smoothstepCPU(0.22, 0.72, Math.abs(viewDirY)))
    * a.valleyMist * valleyMistScale;
}

export function valleyMistFactorNode(distance: Node<"float">, pointY: Node<"float">, viewDirY: Node<"float">, valleyMistScale = 1): Node<"float"> {
  const a = AERIAL_PERSPECTIVE;
  return smoothstep(182, 212, pointY).oneMinus()
    .mul(smoothstep(500, 2200, distance))
    .mul(smoothstep(0.22, 0.72, viewDirY.abs()).oneMinus())
    .mul(a.valleyMist * valleyMistScale);
}

/** CPU mirror of aerial + valley mist after the height-dependent ceiling. */
export function totalAerialFogFactor(distance: number, cameraY: number, pointY: number, viewDirY: number, options: AerialFogOptions & { valleyMistScale?: number } = {}): number {
  const aerial = aerialFogFactor(distance, cameraY, pointY, options);
  const mist = valleyMistFactor(distance, pointY, viewDirY, options.valleyMistScale ?? 1);
  return Math.min(aerial + mist, aerialFogCap(pointY, options.hazeSeparation ?? 1));
}

/** Background sky gradient (without bodies/clouds/sun) for a normalised world direction. */
export function skyGradientNode(
  direction: Node<"vec3">,
  forwardPhase: Node<"float"> = sunForwardPhaseNode(direction.dot(vec3(sunDirection))),
): Node<"vec3"> {
  const zenithColor = color(swatch("sky_blue").clone().multiply(new Color(0.42, 0.62, 0.96)));
  const midSkyColor = color(swatch("sky_blue").clone().multiply(new Color(0.76, 0.87, 1.00)));
  const horizonBase = color(swatch("cloud_cream").clone().lerp(swatch("haze"), 0.22).lerp(new Color("#F2E1C0"), 0.24)).mul(1.02);
  const zenithT = smoothstep(0.08, 0.68, direction.y);
  const horizon = smoothstep(-0.02, 0.24, direction.y).oneMinus().pow(1.75);
  const horizonGlow = horizon.mul(forwardPhase.mul(SUN_FORWARD_SCATTERING.skyHorizonBoost).add(0.92));
  const skyGradient = mix(midSkyColor, zenithColor, zenithT);
  return mix(skyGradient, horizonBase.mul(horizonGlow), horizon.mul(0.82));
}

export const SUN_COLOR_HEX = "#FFE7C4";
export const SUN_INTENSITY = 4.85;
export const ENVIRONMENT_INTENSITY = 0.64;
export const HEMISPHERE_INTENSITY = 0.47;

export interface ShadowSettings { shadows: boolean; shadowMapSize: number; shadowCascades: number }
export const DEFAULT_SHADOWS: ShadowSettings = { shadows: true, shadowMapSize: 2048, shadowCascades: 4 };

export function setupAtmosphere(
  scene: Scene,
  quality: ShadowSettings = DEFAULT_SHADOWS,
  tuningOverrides: Partial<AtmosphereTuning> = {},
) {
  const tuning = { ...DEFAULT_ATMOSPHERE_TUNING, ...tuningOverrides };
  const clip = vec4(screenUV.mul(vec2(2, -2)).add(vec2(-1, 1)), 1, 1);
  const direction = cameraWorldMatrix.mul(vec4(cameraProjectionMatrixInverse.mul(clip).xyz.normalize(), 0)).xyz.normalize();

  // 1. Deep azure upper sky + airy mid-sky + crisp warm golden-cream horizon band
  const horizon = smoothstep(-0.02, 0.24, direction.y).oneMinus().pow(1.75);
  const sunDot = direction.dot(vec3(sunDirection)).max(0);
  const skyColor = skyGradientNode(direction);

  // 2. Celestial bodies (monumental banded giant + angular shattered moons)
  const skyWithBodies = buildCelestialBodiesNode(direction, skyColor, sunDirection);

  // 3. Delicate patchy multi-octave feathery high-altitude cirrus wisps (zero thick diagonal bars)
  const drift2 = vec2(time.mul(0.0020), time.mul(0.0007));
  const shellDenom = direction.y.max(0.04).add(0.16);
  const shellUV = direction.xz.div(shellDenom);
  const cirrusPatch = smoothstep(0.05, 0.65, mx_noise_float(vec3(shellUV.mul(0.85).add(drift2), 0.7)));
  const cirrusCoord = vec2(shellUV.x.mul(1.65), shellUV.y.mul(2.95));
  const c1 = mx_noise_float(vec3(cirrusCoord.add(drift2), 2.3));
  const c2 = mx_noise_float(vec3(cirrusCoord.mul(2.4).add(drift2.mul(1.3)), 5.1)).mul(0.55);
  const cirrus = smoothstep(0.32, 0.88, c1.add(c2))
    .mul(cirrusPatch)
    .mul(smoothstep(0.10, 0.34, direction.y))
    .mul(0.24);
  const cream = color(swatch("cloud_cream")).mul(1.24);
  const clouds = mix(skyWithBodies, cream, cirrus);

  // Sun disk + warm sunlit atmospheric aureole
  const glow = sunDot.pow(36).mul(0.34).add(sunDot.pow(10).mul(0.28)).add(sunDot.pow(3).mul(0.14)).add(smoothstep(0.99976, 0.99992, sunDot).mul(5.5));
  const sunHalo = sunDot.pow(6).mul(horizon).mul(0.34);
  scene.backgroundNode = clouds.add(color(swatch("accent_ochre")).mul(glow.add(sunHalo)));

  // 3b. 3D Instanced Six-Way lightmap cloud billboards from 2048x1024 Cycles atlas (zero seams)
  const cloudBillboards = createCloudBillboards(sunDirection);
  scene.add(cloudBillboards);

  // 4. Aerial perspective: analytic distance x height optical depth with sky-matched inscatter.
  // Far ridges lighten, desaturate and converge on the sky colour behind them (so silhouettes melt
  // into the horizon band instead of reading as nearby hills); low valleys collect more haze.
  const viewVec = positionWorld.sub(cameraPosition);
  const distance = viewVec.length();
  const viewDir = viewVec.div(distance.max(0.001));
  const fogCap = aerialFogCapNode(positionWorld.y, tuning.hazeSeparation);
  const aerial = aerialFogFactorNode(distance, cameraPosition.y, positionWorld.y, tuning, fogCap);
  const valleyMist = valleyMistFactorNode(distance, positionWorld.y, viewDir.y, tuning.valleyMistScale);
  // Sky colour along the (horizon-clamped) view ray: identical gradient to the background,
  // but using the unclamped view/sun angle for the shared forward-scatter phase.
  const sunCos = viewDir.dot(vec3(sunDirection));
  const forwardPhase = sunForwardPhaseNode(sunCos);
  const skyAlongRay = skyGradientNode(vec3(viewDir.x, viewDir.y.max(0.0), viewDir.z), forwardPhase);
  // Height-separated local haze: aerosol-rich low ground is warm cream, high ridges lean cool
  // blue-violet. The separation is intentionally blended back toward the r4 neutral colour.
  const neutralPale = swatch("sky_blue").clone().lerp(swatch("cloud_cream"), 0.52);
  const valleyPale = swatch("cloud_cream").clone().lerp(swatch("haze"), 0.30).lerp(swatch("accent_ochre"), 0.14).multiplyScalar(1.02);
  const ridgePale = swatch("sky_blue").clone().lerp(swatch("cloud_cream"), 0.48).multiply(new Color(0.92, 0.98, 1.08));
  const altitudeHazeT = smoothstep(250, 520, positionWorld.y);
  const separationAmount = Math.min(1, Math.max(0, tuning.hazeSeparation * 0.78));
  // mix(mix) is linear, so fold the neutral/separated blend into constant endpoint colours:
  // one runtime vec3 lerp instead of two.
  const localValleyPale = neutralPale.clone().lerp(valleyPale, separationAmount);
  const localRidgePale = neutralPale.clone().lerp(ridgePale, separationAmount);
  const localPale = mix(color(localValleyPale), color(localRidgePale), altitudeHazeT);
  const hazeBase = mix(skyAlongRay, localPale, smoothstep(600, 4200, distance).oneMinus().mul(0.35).add(0.25));
  // Physically inspired forward (Mie-like) inscatter: a broad rational lobe plus its square
  // as a narrow core. Away from the sun the haze stays cooler and slightly less luminous.
  const warmAerial = color(swatch("cloud_cream").clone().lerp(swatch("accent_ochre"), 0.55)).mul(1.08);
  const forwardMix = forwardPhase.mul(SUN_FORWARD_SCATTERING.hazeWarmMix * tuning.sunForwardScale)
    .add(valleyMist.mul(0.45))
    .clamp(0, 0.82);
  // The anti-sun side needs no second colour lerp: skyAlongRay already carries the reduced,
  // cooler rational phase. Only the forward lobe receives a small energy lift here.
  const warmHaze = mix(hazeBase, warmAerial, forwardMix);
  const hazeColor = warmHaze.mul(forwardPhase.mul(SUN_FORWARD_SCATTERING.hazeEnergy * tuning.sunForwardScale).add(1));
  const fogAmount = aerial.add(valleyMist).min(fogCap);
  // Partial desaturation of the scene colour before the haze blend keeps far terrain from
  // carrying midground chroma through the inscatter. High ridges keep more of their spectral
  // contrast, which prevents the distant relief from collapsing into a single paper silhouette.
  const fogOutput = Fn(() => {
    const src = output.rgb;
    const luma = dot(src, vec3(0.2126, 0.7152, 0.0722));
    const desat = mix(src, vec3(luma), fogAmount.mul(0.42));
    return vec4(mix(desat, hazeColor, fogAmount), output.a);
  });
  scene.fogNode = fogOutput();

  // 5. Environment map from our own sky + luminous HemisphereLight (lifts canopy/trunk shadows cleanly)
  scene.environment = createSkyEnvironmentTexture(sunDirection);
  scene.environmentIntensity = ENVIRONMENT_INTENSITY * tuning.fillScale;

  // 6. Warm golden sun + CSM cascades (slightly stronger direct/fill ratio against noon-flat light)
  const sunColor = new Color(SUN_COLOR_HEX);
  const sun = new DirectionalLight(sunColor, SUN_INTENSITY * tuning.sunScale);
  sun.position.copy(sunDirection).multiplyScalar(1000);
  sun.layers.enable(REFLECTION_LAYER);
  const shadows = quality.shadows && quality.shadowCascades > 0;
  sun.castShadow = shadows;
  sun.shadow.mapSize.set(quality.shadowMapSize, quality.shadowMapSize);
  sun.shadow.bias = -0.00012;
  sun.shadow.normalBias = 0.45;
  sun.shadow.camera.layers.enable(SHADOW_PROXY_LAYER);
  const csm = shadows
    ? new CSMShadowNode(sun, {
      cascades: quality.shadowCascades,
      maxFar: 950,
      mode: "practical",
      lightMargin: 120,
    })
    : undefined;
  if (csm) {
    csm.fade = true;
    // Practical split with higher logarithmic weight (lambda = 0.85) for a tight first cascade (~30 m)
    const csmInternal = csm as unknown as {
      cascades: number;
      maxFar: number;
      camera: { near: number; far: number } | null;
      breaks: number[];
      _getBreaks?: () => void;
    };
    csmInternal._getBreaks = () => {
      if (!csmInternal.camera) return;
      const near = Math.max(0.1, csmInternal.camera.near);
      const far = Math.min(csmInternal.camera.far, csmInternal.maxFar);
      const amount = csmInternal.cascades;
      csmInternal.breaks.length = 0;
      const lambda = 0.85;
      for (let i = 1; i < amount; i++) {
        const u = (near + (far - near) * (i / amount)) / far;
        const l = (near * (far / near) ** (i / amount)) / far;
        csmInternal.breaks.push(MathUtils.lerp(u, l, lambda));
      }
      csmInternal.breaks.push(1);
    };
    sun.shadow.shadowNode = csm;
  }

  // Coloured ambient: cool blue sky fill from above, warm sunlit-ground bounce from below. Shadowed
  // faces therefore read blue-violet on top and warm underneath instead of neutral grey.
  const skyFill = new Color(swatch("sky_blue")).lerp(new Color(swatch("cloud_cream")), 0.40);
  const groundFill = new Color(swatch("stone_weathered")).lerp(new Color(swatch("haze")), 0.5).lerp(new Color(swatch("accent_ochre")), 0.2);
  const hemi = new HemisphereLight(skyFill, groundFill, HEMISPHERE_INTENSITY * tuning.fillScale);
  hemi.layers.enable(REFLECTION_LAYER);
  scene.add(sun, sun.target, hemi);
  return {
    sun,
    clouds: cloudBillboards,
    update: (camera: { position: { x: number; y: number; z: number } }) => {
      cloudBillboards.position.set(camera.position.x, camera.position.y * 0.15, camera.position.z);
    },
    resize: () => { if (csm?.camera) csm.updateFrustums(); },
  };
}
