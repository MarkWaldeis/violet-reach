import {
  ACESFilmicToneMapping, AgXToneMapping, NeutralToneMapping, NodeUpdateType, RedFormat, RenderPipeline,
  Vector2, Vector3, WebGPUCoordinateSystem, type Camera, type Node, type PerspectiveCamera, type Scene,
  type ToneMapping, type WebGPURenderer,
} from "three/webgpu";
import {
  Fn, If, color, dot, float, interleavedGradientNoise, mix, pass, rtt, screenCoordinate,
  screenUV, smoothstep, uniform, vec2, vec3, vec4,
} from "three/tsl";
import { ao } from "three/addons/tsl/display/GTAONode.js";
import { bloom } from "three/addons/tsl/display/BloomNode.js";
import { sunDirection } from "./atmosphere.ts";
import { swatch } from "./palette.ts";
import type { QualityLevel } from "./quality.ts";
import { highSceneScale, temporalResolve } from "./temporal-resolve.ts";

export type ToneMappingName = "aces" | "neutral" | "agx";

export interface ToneMappingConfig {
  name: ToneMappingName;
  toneMapping: ToneMapping;
  exposure: number;
}

export interface PostProcessingConfig {
  enabled: boolean;
  ao: boolean;
  aoResolutionScale: number;
  bloom: boolean;
  bloomStrength: number;
  bloomRadius: number;
  bloomThreshold: number;
  godrays: boolean;
  godrayStrength: number;
  godrayExtent: number;
  godrayLength: number;
  grade: boolean;
  vignette: boolean;
}

const TONE_MAPPINGS: Record<ToneMappingName, ToneMapping> = {
  aces: ACESFilmicToneMapping,
  neutral: NeutralToneMapping,
  agx: AgXToneMapping,
};

export const DEFAULT_TONE_MAPPING: ToneMappingName = "aces";
export const DEFAULT_EXPOSURE = 0.90;

/**
 * Bloom: narrower but slightly more energetic halation. The higher threshold keeps ordinary
 * sky/horizon luminance out of the mip chain (less airborne milk), while the sun disk, light
 * columns and clipped limestone still bloom locally. Resolution stays at 0.2, so the mip-chain
 * cost is unchanged by these uniforms.
 */
export const BLOOM_SETTINGS = { strength: 0.27, radius: 0.52, threshold: 0.90, resolutionScale: 0.2 } as const;

/** Screen-space sunbeam shape. Sample count (12 depth + 12 colour taps) is unchanged. */
export const GODRAY_SETTINGS = {
  strength: 0.60,
  radialExtent: 0.78,
  rayLength: 0.48,
  decay: 0.89,
} as const;

/** Split-tone grade constants (multipliers on linear HDR colour before tonemapping). */
export const GRADE_SPLIT = {
  shadowTint: [0.95, 0.985, 1.07] as [number, number, number],
  shadowAmount: 0.65,
  highlightTint: [1.045, 1.0, 0.93] as [number, number, number],
  highlightAmount: 0.6,
} as const;

function parseBoolFlag(params: URLSearchParams, key: string, fallback: boolean): boolean {
  if (!params.has(key)) return fallback;
  const raw = (params.get(key) ?? "").trim().toLowerCase();
  if (["0", "false", "no", "off"].includes(raw)) return false;
  if (["", "1", "true", "yes", "on"].includes(raw)) return true;
  throw new Error(`${key}: 0|1|true|false erwartet`);
}

function parseNumberParam(params: URLSearchParams, key: string, fallback: number, min: number, max: number): number {
  if (!params.has(key)) return fallback;
  const value = Number(params.get(key));
  if (!Number.isFinite(value) || value < min || value > max) throw new Error(`${key}: Zahl ${min}–${max} erwartet`);
  return value;
}

export function resolveToneMapping(params: URLSearchParams): ToneMappingConfig {
  const rawName = (params.get("tonemapping") ?? DEFAULT_TONE_MAPPING).trim().toLowerCase() || DEFAULT_TONE_MAPPING;
  if (!(rawName in TONE_MAPPINGS)) {
    throw new Error("tonemapping: aces|neutral|agx erwartet");
  }
  const name = rawName as ToneMappingName;
  const exposure = params.has("exposure") ? Number(params.get("exposure")) : DEFAULT_EXPOSURE;
  if (!Number.isFinite(exposure) || exposure < 0.1 || exposure > 5) {
    throw new Error("exposure: Zahl zwischen 0.1 und 5 erwartet");
  }
  return { name, toneMapping: TONE_MAPPINGS[name], exposure };
}

export function resolvePostConfig(quality: QualityLevel, params: URLSearchParams): PostProcessingConfig {
  const tier = quality.name;
  const tierPost = tier !== "low";
  const postMaster = parseBoolFlag(params, "post", tierPost);
  const bloomStrength = parseNumberParam(params, "bloomstrength", BLOOM_SETTINGS.strength, 0, 1.5);
  const bloomRadius = parseNumberParam(params, "bloomradius", BLOOM_SETTINGS.radius, 0, 1.5);
  const bloomThreshold = parseNumberParam(params, "bloomthreshold", BLOOM_SETTINGS.threshold, 0, 2);
  const godrayStrength = parseNumberParam(params, "godraystrength", GODRAY_SETTINGS.strength, 0, 2);
  const godrayExtent = parseNumberParam(params, "godrayextent", GODRAY_SETTINGS.radialExtent, 0.2, 1.4);
  const godrayLength = parseNumberParam(params, "godraylength", GODRAY_SETTINGS.rayLength, 0.1, 1.0);
  if (!postMaster) {
    return {
      enabled: false,
      ao: false,
      aoResolutionScale: tier === "ultra" ? 0.75 : 0.5,
      bloom: false,
      bloomStrength,
      bloomRadius,
      bloomThreshold,
      godrays: false,
      godrayStrength,
      godrayExtent,
      godrayLength,
      grade: false,
      vignette: false,
    };
  }
  const aoEnabled = parseBoolFlag(params, "ao", tier === "high" || tier === "ultra");
  const bloomEnabled = parseBoolFlag(params, "bloom", tier !== "low");
  const godraysEnabled = parseBoolFlag(params, "godrays", tier === "high" || tier === "ultra");
  const gradeEnabled = parseBoolFlag(params, "grade", tier !== "low");
  const vignetteEnabled = parseBoolFlag(params, "vignette", tier !== "low");
  const anyActive = aoEnabled || bloomEnabled || godraysEnabled || gradeEnabled || vignetteEnabled;

  return {
    enabled: anyActive,
    ao: aoEnabled,
    aoResolutionScale: tier === "ultra" ? 0.75 : 0.5,
    bloom: bloomEnabled,
    bloomStrength,
    bloomRadius,
    bloomThreshold,
    godrays: godraysEnabled,
    godrayStrength,
    godrayExtent,
    godrayLength,
    grade: gradeEnabled,
    vignette: vignetteEnabled,
  };
}

export function createPostProcessing(
  renderer: WebGPURenderer,
  scene: Scene,
  camera: PerspectiveCamera,
  quality: QualityLevel,
  params: URLSearchParams,
  overlay?: { scene: Scene; camera: Camera },
) {
  const config = resolvePostConfig(quality, params);
  let overlayEnabled = false;
  if (!config.enabled) {
    return {
      config,
      enabled: false,
      renderTarget: undefined,
      setOverlayActive: (active: boolean) => {
        overlayEnabled = active;
        if (overlay) overlay.scene.visible = active;
      },
      render: () => {
        renderer.render(scene, camera);
        if (overlay && overlayEnabled) {
          const prevAutoClear = renderer.autoClear;
          const prevAutoClearColor = renderer.autoClearColor;
          const prevAutoClearDepth = renderer.autoClearDepth;
          renderer.autoClear = true;
          renderer.autoClearColor = false;
          renderer.autoClearDepth = true;
          renderer.render(overlay.scene, overlay.camera);
          renderer.autoClear = prevAutoClear;
          renderer.autoClearColor = prevAutoClearColor;
          renderer.autoClearDepth = prevAutoClearDepth;
        }
      },
      dispose: () => {},
    };
  }

  // One HDR scene pass; depth-only occluders share its depth buffer.
  // Force samples = 1 on the pass renderTarget so depthTexture is single-sampled (texture_depth_2d),
  // which WGSL requires for GTAO's depth gather / textureLoad normal reconstruction.
  const scenePass = pass(scene, camera, { samples: 1 } as never);
  (scenePass as unknown as { options: { samples?: number }; renderTarget: { samples: number } }).options.samples = 1;
  (scenePass as unknown as { renderTarget: { samples: number } }).renderTarget.samples = 1;

  const canResolve = renderer.coordinateSystem === WebGPUCoordinateSystem && quality.name === "high" &&
    !parseBoolFlag(params, "native", false);
  const scenePassColor = scenePass.getTextureNode("output");
  const scenePassDepth = scenePass.getTextureNode("depth");

  let temporal: ReturnType<typeof temporalResolve> | undefined;
  let aoNode: ReturnType<typeof ao> | undefined;
  let occlusion: Node<"float"> | undefined;

  // 1. Screen-Space Ambient Occlusion (GTAO tightened near camera so distant ridges never get dark halos)
  if (config.ao) {
    const aoPass = ao(scenePassDepth, null as unknown as Node, camera);
    aoNode = aoPass;
    aoPass.resolutionScale = config.aoResolutionScale;
    aoPass.radius.value = 1.6;
    aoPass.thickness.value = 2.6;
    aoPass.samples.value = quality.name === "ultra" ? 12 : 6;
    const aoTex = aoPass.getTextureNode();

    const o1 = vec2(0.0012, 0.0021);
    const o2 = vec2(-0.0012, 0.0021);
    const aoSmooth = aoTex.sample(screenUV).r
      .add(aoTex.sample(screenUV.add(o1)).r)
      .add(aoTex.sample(screenUV.sub(o1)).r)
      .add(aoTex.sample(screenUV.add(o2)).r)
      .mul(0.25);

    const depthCenter = scenePassDepth.sample(screenUV).r;
    const nearAO = smoothstep(0.9978, 0.9942, depthCenter);
    occlusion = mix(float(1.0), aoSmooth, nearAO.mul(0.56));
  }

  // 2. Screen-Space Sunbeams / Godrays when looking toward the sun (e.g. G2 canopy backlight)
  const sunScreenUV = uniform(new Vector2(0.5, 0.25));
  const sunVisibility = uniform(0);
  const camForward = new Vector3();
  const sunWorldPos = new Vector3();
  let shafts: ReturnType<typeof rtt> | undefined;
  let rays: Node<"vec3"> | undefined;

  if (config.godrays) {
    const computeShaft = Fn(() => {
      const shaftOut = float(0).toVar();
      const toSun = sunScreenUV.sub(screenUV);
      const distToSun = toSun.length();
      If(sunVisibility.greaterThan(0.01).and(distToSun.lessThan(config.godrayExtent)), () => {
        const radialFalloff = smoothstep(config.godrayExtent, 0.0, distToSun);
        const clampedRay = toSun.div(distToSun.max(0.001)).mul(distToSun.min(config.godrayLength));
        const jitter = interleavedGradientNoise(screenCoordinate);

        let shaftAcc: Node<"float"> = float(0);
        const STEPS = 12;
        let weightSum = 0;
        for (let i = 1; i <= STEPS; i++) {
          const w = GODRAY_SETTINGS.decay ** i;
          weightSum += w;
          const t = float(i - 0.5).add(jitter.sub(0.5)).div(STEPS);
          const sampleUV = screenUV.add(clampedRay.mul(t)).clamp(vec2(0.002, 0.002), vec2(0.998, 0.998));
          const d = scenePassDepth.sample(sampleUV).r;
          const skyMask = smoothstep(0.9965, 0.9998, d);
          const sampleCol = scenePassColor.sample(sampleUV).rgb;
          const sampleLuma = dot(sampleCol, vec3(0.2126, 0.7152, 0.0722)).clamp(0, 2.5);
          shaftAcc = shaftAcc.add(skyMask.mul(sampleLuma).mul(w));
        }
        shaftOut.assign(shaftAcc.div(weightSum).mul(radialFalloff));
      });
      return shaftOut;
    });
    const rayColor = mix(color(swatch("cloud_cream")), color(swatch("accent_ochre")), 0.62);
    // Shafts are low frequency. Filter their jittered irradiance, not the scene or the silhouettes.
    shafts = rtt(computeShaft(), null, null, { depthBuffer: false, format: RedFormat });
    const visibility = sunVisibility.greaterThan(0.01).select(sunVisibility, float(0));
    rays = rayColor.mul(shafts.r.mul(visibility).mul(config.godrayStrength));
  }

  // 3. Soft sunlit highlight halation bloom at 1/5 resolution (cost independent of the tuning)
  const bloomPass = config.bloom ? bloom(scenePassColor, config.bloomStrength, config.bloomRadius, config.bloomThreshold) : undefined;
  bloomPass?.setResolutionScale(BLOOM_SETTINGS.resolutionScale);

  const overlayActive = uniform(0);
  const overlayPass = overlay ? pass(overlay.scene, overlay.camera, { samples: 1 } as never) : undefined;
  if (overlayPass) {
    overlayPass.renderTarget.samples = 1;
    // Keep the pass in the graph for disembarking, but skip the HDR clear in flight.
    overlayPass.getUpdateBeforeType = () => overlayActive.value ? NodeUpdateType.FRAME : NodeUpdateType.NONE;
  }

  function composite(source: Node<"vec3">) {
    let worldColor = occlusion ? source.mul(occlusion) : source;
    if (rays) worldColor = worldColor.add(rays);
    if (bloomPass) worldColor = worldColor.add(bloomPass.rgb);
    const graded = grade(worldColor, config);
    if (!overlayPass) return vec4(graded, 1);

    // Composite the first-person overlay at native resolution, never into feedback.
    const vmColor = overlayPass.getTextureNode("output").rgb;
    const vmDepth = overlayPass.getTextureNode("depth").r;
    return Fn(() => {
      const result = graded.toVar();
      If(overlayActive.greaterThan(0.5), () => {
        result.assign(mix(graded.add(vmColor), vmColor, vmDepth.lessThan(0.9999).toFloat()));
      });
      return vec4(result, 1);
    })();
  }

  const nativeOutput = composite(scenePassColor.rgb);
  const pipeline = new RenderPipeline(renderer, nativeOutput);
  const draw = () => pipeline.render();

  function updateSunUniforms() {
    if (!config.godrays) return;
    camera.getWorldDirection(camForward);
    const cosAngle = camForward.dot(sunDirection);
    if (cosAngle <= 0.15) {
      sunVisibility.value = 0;
      return;
    }
    sunWorldPos.copy(camera.position).addScaledVector(sunDirection, 1000).project(camera);
    const u = sunWorldPos.x * 0.5 + 0.5;
    const v = 0.5 - sunWorldPos.y * 0.5;
    sunScreenUV.value.set(Math.max(-0.35, Math.min(1.35, u)), Math.max(-0.35, Math.min(1.35, v)));
    const angleFade = Math.min(1, Math.max(0, (cosAngle - 0.18) / 0.62));
    const edgeDist = Math.max(Math.abs(sunWorldPos.x), Math.abs(sunWorldPos.y));
    const screenFade = Math.min(1, Math.max(0, (1.45 - edgeDist) / 0.55));
    sunVisibility.value = angleFade * screenFade;
  }

  return {
    config,
    enabled: true,
    renderTarget: (scenePass as unknown as { renderTarget?: unknown }).renderTarget,
    setOverlayActive: (active: boolean) => {
      overlayActive.value = active ? 1 : 0;
      if (overlay) overlay.scene.visible = active;
    },
    render: () => {
      updateSunUniforms();
      const { width, height } = renderer.domElement;
      if (!width || !height) return;
      const scale = canResolve ? highSceneScale(width, height) : 1;
      if ((scale < 1) !== !!temporal) {
        temporal?.dispose();
        temporal = scale < 1 ? temporalResolve(renderer, camera, scenePassColor, scenePassDepth) : undefined;
        pipeline.outputNode = temporal ? composite(temporal.color) : nativeOutput;
        pipeline.needsUpdate = true;
      }
      scenePass.setResolutionScale(scale);
      if (aoNode) aoNode.resolutionScale = config.aoResolutionScale * scale;
      if (shafts) {
        shafts.setResolutionScale(temporal ? Math.min(1, 1080 / height) : 1);
        shafts.autoUpdate = sunVisibility.value > 0.01;
      }
      if (temporal) temporal.render(scale, draw);
      else draw();
    },
    dispose: () => {
      pipeline.dispose();
      temporal?.dispose();
      shafts?.dispose();
      aoNode?.dispose();
      bloomPass?.dispose();
      overlayPass?.dispose();
      scenePass.dispose();
    },
  };
}

function grade(colorOut: Node<"vec3">, config: PostProcessingConfig) {
  // Gentle shadow floor recovery + smooth highlight rolloff
  if (config.grade) {
    const luma = dot(colorOut, vec3(0.2126, 0.7152, 0.0722)).max(0.0001);
    const blackLift = smoothstep(0.04, 0.0, luma).mul(0.008);
    colorOut = colorOut.add(vec3(blackLift));
    const lumaLifted = luma.add(blackLift);
    const toe = mix(float(0.96), float(1.02), smoothstep(0.03, 0.25, lumaLifted));
    const highlightCompress = mix(float(1.0), float(0.80), smoothstep(0.55, 1.18, lumaLifted));
    colorOut = colorOut.mul(toe.mul(highlightCompress)).mul(vec3(1.015, 1.005, 0.975));
    // Painterly warm/cool split: shadows lean sky-blue/violet, sunlit highlights lean golden.
    const shadowTone = smoothstep(0.28, 0.02, lumaLifted).mul(GRADE_SPLIT.shadowAmount);
    const highlightTone = smoothstep(0.35, 1.2, lumaLifted).mul(GRADE_SPLIT.highlightAmount);
    colorOut = colorOut
      .mul(mix(vec3(1), vec3(...GRADE_SPLIT.shadowTint), shadowTone))
      .mul(mix(vec3(1), vec3(...GRADE_SPLIT.highlightTint), highlightTone));

    const yGraded = dot(colorOut, vec3(0.2126, 0.7152, 0.0722));
    colorOut = mix(vec3(yGraded), colorOut, float(1.05)).max(vec3(0));
  }

  if (config.vignette) {
    const centered = screenUV.sub(vec2(0.5, 0.5)).mul(vec2(1.15, 1.0));
    const vig = float(1.0).sub(dot(centered, centered).mul(0.24)).clamp(0.78, 1.0);
    colorOut = colorOut.mul(vig);
  }
  return colorOut;
}
