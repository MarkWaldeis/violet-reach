import {
  Color, DirectionalLight, HemisphereLight, MathUtils, Scene, Vector3, type Node,
} from "three/webgpu";
import { CSMShadowNode } from "three/addons/csm/CSMShadowNode.js";
import {
  Fn, cameraPosition, cameraProjectionMatrixInverse, cameraWorldMatrix, color, dot, mix,
  mx_noise_float, output, positionWorld, screenUV, smoothstep, vec2, vec3, vec4,
} from "three/tsl";
import { worldTime as time } from "./world-time.ts";
import { swatch } from "./palette.ts";
import {
  buildCelestialBodiesNode, createCloudBillboards, createSkyEnvironmentTexture,
} from "./sky-bodies.ts";
import { REFLECTION_LAYER, SHADOW_PROXY_LAYER } from "./quality.ts";

/**
 * Late-morning sun: azimuth unchanged (G2 is framed on it), elevation lowered from ~31.9° to
 * ~26.7° for longer modelling shadows and a warmer, less noon-flat light.
 */
export const sunDirection = new Vector3(-0.56, 0.52, -0.62).normalize();

/**
 * Aerial-perspective tuning. Optical depth = max(d - startM, 0) * (baseDensity + heightDensity *
 * exp(-(yMid - refY) / falloffM)), with yMid the midpoint height of the eye ray. The midpoint
 * approximation is branch- and division-free (a handful of ALU per fragment) and keeps the
 * foreground crisp while distant/low terrain fades into the sky colour.
 */
export const AERIAL_PERSPECTIVE = {
  startM: 140,
  baseDensity: 1.1e-4,
  heightDensity: 3.6e-4,
  refY: 180,
  falloffM: 230,
  maxFog: 0.56,
  valleyMist: 0.10,
} as const;

/** CPU mirror of the shader fog factor (excluding valley mist), used by tests and tooling. */
export function aerialFogFactor(distance: number, cameraY: number, pointY: number): number {
  const a = AERIAL_PERSPECTIVE;
  const yMid = Math.max((cameraY + pointY) * 0.5, a.refY) - a.refY;
  const density = a.baseDensity + a.heightDensity * Math.exp(-yMid / a.falloffM);
  const depth = Math.max(distance - a.startM, 0) * density;
  return Math.min(1 - Math.exp(-depth), a.maxFog);
}

export function aerialFogFactorNode(distance: Node<"float">, cameraY: Node<"float">, pointY: Node<"float">): Node<"float"> {
  const a = AERIAL_PERSPECTIVE;
  const yMid = cameraY.add(pointY).mul(0.5).max(a.refY).sub(a.refY);
  const density = yMid.mul(-1 / a.falloffM).exp().mul(a.heightDensity).add(a.baseDensity);
  return distance.sub(a.startM).max(0).mul(density).negate().exp().oneMinus().min(a.maxFog);
}

/** Background sky gradient (without bodies/clouds/sun) for a normalised world direction. */
export function skyGradientNode(direction: Node<"vec3">): Node<"vec3"> {
  const zenithColor = color(swatch("sky_blue").clone().multiply(new Color(0.42, 0.62, 0.96)));
  const midSkyColor = color(swatch("sky_blue").clone().multiply(new Color(0.76, 0.87, 1.00)));
  const horizonBase = color(swatch("cloud_cream").clone().lerp(swatch("haze"), 0.22).lerp(new Color("#F2E1C0"), 0.24)).mul(1.02);
  const zenithT = smoothstep(0.08, 0.68, direction.y);
  const horizon = smoothstep(-0.02, 0.24, direction.y).oneMinus().pow(1.75);
  const sunDot = direction.dot(vec3(sunDirection)).max(0);
  const horizonGlow = horizon.mul(sunDot.pow(3).mul(0.28).add(0.96));
  const skyGradient = mix(midSkyColor, zenithColor, zenithT);
  return mix(skyGradient, horizonBase.mul(horizonGlow), horizon.mul(0.82));
}

export const SUN_COLOR_HEX = "#FFE7C4";
export const SUN_INTENSITY = 4.6;

export interface ShadowSettings { shadows: boolean; shadowMapSize: number; shadowCascades: number }
export const DEFAULT_SHADOWS: ShadowSettings = { shadows: true, shadowMapSize: 2048, shadowCascades: 4 };

export function setupAtmosphere(scene: Scene, quality: ShadowSettings = DEFAULT_SHADOWS) {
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
  const aerial = aerialFogFactorNode(distance, cameraPosition.y, positionWorld.y);
  const valleyMist = smoothstep(182, 212, positionWorld.y).oneMinus()
    .mul(smoothstep(500, 2200, distance))
    .mul(AERIAL_PERSPECTIVE.valleyMist);
  // Sky colour along the (horizon-clamped) view ray: identical gradient to the background.
  const skyAlongRay = skyGradientNode(vec3(viewDir.x, viewDir.y.max(0.0), viewDir.z));
  const coolPale = color(swatch("sky_blue").clone().lerp(swatch("cloud_cream"), 0.52));
  const hazeBase = mix(skyAlongRay, coolPale, smoothstep(600, 4200, distance).oneMinus().mul(0.35).add(0.25));
  // Sun-coloured forward (Mie-like) inscatter: warm golden haze toward the sun, cool away from it.
  const sunAlign = viewDir.dot(vec3(sunDirection)).max(0);
  const forward = sunAlign.pow(4).mul(0.55).add(sunAlign.pow(18).mul(0.45));
  const warmAerial = color(swatch("cloud_cream").clone().lerp(swatch("accent_ochre"), 0.55)).mul(1.08);
  const hazeColor = mix(hazeBase, warmAerial, forward.mul(0.62).add(valleyMist.mul(0.5)).clamp(0, 0.85));
  const fogAmount = aerial.add(valleyMist).clamp(0, AERIAL_PERSPECTIVE.maxFog);
  // Partial desaturation of the scene colour before the haze blend keeps far terrain from
  // carrying midground chroma through the inscatter.
  const fogOutput = Fn(() => {
    const src = output.rgb;
    const luma = dot(src, vec3(0.2126, 0.7152, 0.0722));
    const desat = mix(src, vec3(luma), fogAmount.mul(0.45));
    return vec4(mix(desat, hazeColor, fogAmount), output.a);
  });
  scene.fogNode = fogOutput();

  // 5. Environment map from our own sky + luminous HemisphereLight (lifts canopy/trunk shadows cleanly)
  scene.environment = createSkyEnvironmentTexture(sunDirection);
  scene.environmentIntensity = 0.68;

  // 6. Warm golden sun + CSM cascades (intensity compensates the lower elevation on flat ground)
  const sunColor = new Color(SUN_COLOR_HEX);
  const sun = new DirectionalLight(sunColor, SUN_INTENSITY);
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
  const hemi = new HemisphereLight(skyFill, groundFill, 0.50);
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
