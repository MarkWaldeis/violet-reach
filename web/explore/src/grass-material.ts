// TSL material for the GPU grass system — port of the proven Fantasy-open-world
// grass_blade.gdshader architecture (docs/grafik/FANTASY_OPEN_WORLD_REUSE.md §3):
//   · 3-component wind (main wave + cross gust + per-blade flutter) weighted by height²
//   · mid-range width boost so coverage closes before blending into the ground texture
//   · root-to-tip colour gradient, dark blade feet instead of shadow casting
//   · base colour coupled per-instance to the macro ground colour (baked at generation)
//   · warm backlight translucency toward the sun, softened up-tilted normals
// Instanced attributes per cell geometry:
//   aInfo  = vec4(worldX, worldY, worldZ, instanceHash)
//   aShade = vec4(canopyShadow, dryMix, heightScale, widthMul)
//   aTint  = vec4(macro-matched linear ground tint rgb, unused alpha)
import { Color, DoubleSide, MeshStandardNodeMaterial } from "three/webgpu";
import {
  cameraPosition, clamp, dot, float, fract, instancedBufferAttribute, mix, normalGeometry, positionGeometry,
  sin, cos, smoothstep, sqrt, step, transformNormalToView, uniform, vec3, vertexStage, abs as tslAbs, attribute,
} from "three/tsl";
import type { InstancedBufferAttribute, Node } from "three/webgpu";
import { washLight, washWind } from "./aircraft-wash.ts";

export interface GrassInstanceData {
  aInfo: InstancedBufferAttribute;
  aShade: InstancedBufferAttribute;
}
import { sunDirection } from "./atmosphere.ts";
import { worldTime } from "./world-time.ts";

export interface GrassMaterialOptions {
  fadeStart?: number;
  fadeEnd?: number;
  windStrength?: number;
  windSpeed?: number;
}

// Colour tuning constants — shared between the shader pipeline and the test probe.
// Hue correction multipliers applied to the (externally auto-multiplied) linear macro tint:
// green boosted, blue compressed → the olive macro tint shifts to fresh saturated meadow green.
const LUSH_K = [0.82, 1.38, 0.60] as const;
const STRAW_K = [1.12, 1.02, 0.45] as const;
/** tip warming: red rises relative to green, blue stays compressed (sun-lit yellow-green tips). */
const TIP_WARM = [1.28, 1.18, 0.88] as const;
/** root brightness fraction of mid brightness. */
export const GRASS_ROOT_SHADE = 0.68;
/** distance width compensation range; kept low so distant grass stays blade-like instead of fin-like. */
export const GRASS_WIDTH_BOOST_NEAR = 1.22;
export const GRASS_WIDTH_BOOST_FAR = 1.32;
/** across-blade centre/edge contrast (base is the edge brightness). */
export const GRASS_ACROSS_SHADE_STRENGTH = 0.14;
export const GRASS_ACROSS_SHADE_BASE = 0.90;
/** 0 = purely per-blade static hash, 1 = purely per-instance hash for colour variation. */
export const GRASS_COLOR_INSTANCE_MIX = 0.70;
/** fraction of the sqrt width compensation used in the distance fade; 1 was visually good but too fill-heavy. */
export const GRASS_WIDTH_FADE_DECOUPLE = 0.45;
/** ± per-instance re-roll of every blade height, so clumps sharing one arrangement get distinct profiles. */
export const GRASS_BLADE_HEIGHT_VARIATION = 0.22;
/** Instance share of the tall-stem archetype; within it, blades with role < GRASS_STEM_ROLE grow into stems. */
export const GRASS_STEM_ARCHETYPE_SHARE = 0.30;
export const GRASS_STEM_ROLE = 0.35;
/** Stem archetype height multipliers: emergent stems vs the shortened under-tuft around them. */
export const GRASS_STEM_HEIGHT = 1.40;
export const GRASS_STEM_TUFT_HEIGHT = 0.72;
/** Canopy depth shading: blade parts low inside the carpet darken to this fraction (metres ramp below). */
export const GRASS_CANOPY_AO_MIN = 0.84;
export const GRASS_CANOPY_AO_HEIGHT = 0.30;
/** Tip desaturation toward luminance; stem tips use the stronger seed-head value. */
export const GRASS_TIP_DESATURATION = 0.14;
export const GRASS_SEED_HEAD_DESATURATION = 0.38;
/** Extra backlight gain when looking toward the sun (contre-jour), on top of the omni sun-elevation term. */
export const GRASS_BACKLIGHT_CONTRE_JOUR = 1.2;
/** representative linear-light meadow macro tint (srgb ~#686a43), for documentation/probe. */
const REFERENCE_TINT = [0.134, 0.144, 0.054] as const;

export function grassMaterial(instanceData?: GrassInstanceData, options: GrassMaterialOptions = {}) {
  const fadeStart = uniform(float(options.fadeStart ?? 70));
  const fadeEnd = uniform(float(options.fadeEnd ?? 96));
  const windStrength = uniform(float(options.windStrength ?? 0.22));
  const windSpeed = uniform(float(options.windSpeed ?? 1.55));

  const material = new MeshStandardNodeMaterial({ roughness: 0.88, metalness: 0, side: DoubleSide });

  const uv = attribute("uv", "vec2");
  const vcol = attribute("color", "vec4");
  const aInfo = (instanceData ? instancedBufferAttribute(instanceData.aInfo, "vec4") : attribute("aInfo", "vec4")) as Node<"vec4">;
  const aShade = (instanceData ? instancedBufferAttribute(instanceData.aShade, "vec4") : attribute("aShade", "vec4")) as Node<"vec4">;
  const aTint = attribute("aTint", "vec4") as Node<"vec4">;
  const hFrac = uv.y;
  const bladeHash = vcol.r;
  const flex = vcol.g;
  const bladeRole = vcol.b;

  const instPos = aInfo.xyz;
  const camDist = cameraPosition.sub(instPos).length();

  // three.js semantics (NodeMaterial.setupPosition): a custom positionNode OVERWRITES the
  // instanced position — instanceMatrix never applies in the shader. The full instance
  // transform is therefore rebuilt manually here from the instanced attributes. The mesh
  // sits at world identity, so attribute world positions are correct output positions.
  // Per-instance yaw is derived deterministically from the instance hash (statistically
  // identical to a CPU-side random yaw, and the matrix rotation never reaches the shader).
  const distFade = smoothstep(fadeStart, fadeEnd, camDist).oneMinus();
  // Height must collapse into the macro ground, but applying the same linear fade to blade width
  // double-thins the carpet exactly where the CPU prefix count is also reduced. A sqrt width fade
  // keeps part of the already sparse blades' area without changing the zero endpoint.
  const widthFade = mix(distFade, sqrt(distFade.max(0)), float(GRASS_WIDTH_FADE_DECOUPLE));
  const widthBoost = mix(float(GRASS_WIDTH_BOOST_NEAR), float(GRASS_WIDTH_BOOST_FAR), smoothstep(14, 72, camDist)).mul(aShade.w);
  // All clumps share one generated blade arrangement. A deterministic per-instance mirror plus
  // small non-uniform xz shape variation breaks the repeated pinwheel silhouette for free.
  const shapeHash = fract(aInfo.w.mul(7.173));
  const shapeAsym = shapeHash.sub(0.5);
  const widthX = float(1).add(shapeAsym.mul(0.44));
  const widthZ = float(1).sub(shapeAsym.mul(0.34));
  const mirrorSign = step(0.5, aInfo.w).mul(2).sub(1);
  // Per-instance blade height re-roll plus a deterministic two-archetype split: most clumps stay
  // dense uniform tufts, the stem archetype grows a few evenly spread blades (golden-ratio role)
  // into tall seed stems above a shortened under-tuft. Same vertices, no extra draw call.
  const stemArchetype = step(fract(aInfo.w.mul(3.917)), float(GRASS_STEM_ARCHETYPE_SHARE));
  const stemBlade = step(bladeRole, float(GRASS_STEM_ROLE)).mul(stemArchetype);
  const archetypeHeight = mix(mix(float(1), float(GRASS_STEM_TUFT_HEIGHT), stemArchetype), float(GRASS_STEM_HEIGHT), stemBlade);
  const bladeReroll = fract(bladeHash.mul(91.7).add(aInfo.w.mul(47.3))).sub(0.5).mul(2 * GRASS_BLADE_HEIGHT_VARIATION).add(1);
  const lx = positionGeometry.x.mul(widthBoost).mul(widthFade).mul(widthX).mul(mirrorSign);
  const ly = positionGeometry.y.mul(aShade.z).mul(distFade).mul(archetypeHeight).mul(bladeReroll);
  const lz = positionGeometry.z.mul(widthBoost).mul(widthFade).mul(widthZ);
  // Static per-clump lean: the shared radial rosette otherwise stays upright even when
  // mirrored. Leaning in local space is randomly oriented by the per-instance yaw below,
  // while scaling with ly keeps every blade rooted at the ground contact point.
  const leanX = ly.mul(shapeHash.mul(0.30).add(0.06));
  const leanZ = ly.mul(shapeAsym.mul(0.36));
  const lxLean = lx.add(leanX);
  const lzLean = lz.add(leanZ);
  const yaw = aInfo.w.mul(6.2831);
  const cy = cos(yaw);
  const sy = sin(yaw);
  const rx = lxLean.mul(cy).sub(lzLean.mul(sy));
  const rz = lxLean.mul(sy).add(lzLean.mul(cy));

  // 3-component wind, coherent world-space phase, h² weighting, length-preserving y drop
  const hf = hFrac.mul(hFrac).mul(flex).mul(distFade);
  const tNow = worldTime.mul(windSpeed);
  const waveMain = sin(instPos.x.mul(0.10).add(instPos.z.mul(0.07)).sub(tNow));
  const waveGust = cos(instPos.x.mul(0.045).sub(instPos.z.mul(0.06)).sub(tNow.mul(0.68)).add(1.4));
  const flutter = sin(tNow.mul(2.4).add(instPos.x.mul(0.41)).add(instPos.z.mul(0.37)).add(bladeHash.mul(6.2831))).mul(0.26);
  const dx = waveMain.mul(0.72).add(waveGust.mul(0.38)).add(flutter).mul(windStrength).mul(hf);
  const dz = waveMain.mul(0.48).sub(waveGust.mul(0.32)).add(flutter.mul(0.65)).mul(windStrength).mul(hf);
  const dy = tslAbs(dx).add(tslAbs(dz)).mul(-0.22).mul(hFrac);

  const gust = washWind(instPos);
  material.positionNode = vec3(
    instPos.x.add(rx).add(dx).add(gust.x.mul(ly)),
    instPos.y.add(ly.div(gust.dot(gust).add(1))).add(dy),
    instPos.z.add(rz).add(dz).add(gust.y.mul(ly)),
  );

  // fragment: root-to-tip gradient shaping. The macro tint arrives as proper linear colour
  // in aTint (CPU-linearised in grass-system.ts). It is carried in a vec4 attribute instead of
  // instanceColor because WebGPU otherwise pads every vec3 colour update through a full-capacity copy.
  const dry = aShade.y;
  const hclamped = clamp(hFrac, 0, 1);

  // hue correction: the olive macro tint is shifted toward fresh saturated meadow green
  // (green boosted, blue compressed — constant multipliers commute with the external tint).
  // dry instances lean toward golden straw instead.
  const lushK = vec3(...LUSH_K);
  const strawK = vec3(...STRAW_K);
  const hueK = mix(lushK, strawK, dry);

  // two-segment brightness gradient: shaded roots, vivid mid, sun-lit yellow-green tips
  // (red rises relative to green toward the tip, blue stays compressed — fresh straw-lit tips
  // instead of washed-out pale ones)
  const rootToMid = mix(float(GRASS_ROOT_SHADE), float(1.0), smoothstep(0.0, 0.45, hclamped));
  const tipWarm = mix(vec3(1, 1, 1), vec3(...TIP_WARM), smoothstep(0.42, 1.0, hclamped));

  // across-blade shading: edges darker, centre catches the light (plasticity). The amplitude is
  // deliberately modest; strong centre stripes made narrow blades read as hard metallic fins.
  const across = tslAbs(uv.x.sub(0.5)).mul(2);
  const acrossShade = across.oneMinus().mul(GRASS_ACROSS_SHADE_STRENGTH).add(GRASS_ACROSS_SHADE_BASE);

  // Per-blade variation mixed with the per-instance hash. Pure bladeHash repeats the exact same
  // brightness/hue pattern on every clump because all instances share this vertex data; aInfo.w
  // decorrelates neighbouring instances while preserving blade-to-blade variance inside a clump.
  const colourHash = mix(bladeHash, aInfo.w, float(GRASS_COLOR_INSTANCE_MIX));
  const hashVar = mix(float(0.88), float(1.12), colourHash);
  const hueVarK = mix(hueK, strawK, colourHash.mul(0.22));

  // per-instance variation + canopy shadow
  // canopy depth: absolute height above ground (not blade fraction), so short under-tuft blades
  // sit visibly inside the carpet while emergent stems catch full light.
  const canopyAO = mix(float(GRASS_CANOPY_AO_MIN), float(1), smoothstep(0.0, GRASS_CANOPY_AO_HEIGHT, vertexStage(ly)));
  const alb = hueVarK.mul(rootToMid).mul(tipWarm).mul(acrossShade)
    .mul(hashVar).mul(aShade.x.mul(0.55).add(0.45)).mul(canopyAO);
  // tip desaturation (sheen/drying tips); stems read as pale seed heads
  const tipDesat = smoothstep(0.55, 1.0, hclamped).mul(mix(float(GRASS_TIP_DESATURATION), float(GRASS_SEED_HEAD_DESATURATION), stemBlade));
  const albedo = aTint.rgb.mul(alb);
  const albedoLuma = dot(albedo, vec3(0.2126, 0.7152, 0.0722));
  const albedoTip = mix(albedo, vec3(albedoLuma, albedoLuma, albedoLuma), tipDesat);
  material.colorNode = albedoTip;

  // Meadow lighting normals. NOTE: normalNode is interpreted in VIEW space (three.js
  // materialNormal semantics) — a constant vec3(0,1,0) here would mean screen-space up,
  // not world up, so lighting would wrongly depend on camera orientation. World-up is
  // therefore converted properly. A modest share of the per-blade geometry normal
  // (rotated by the same instance yaw as the positions) is mixed in toward the tips:
  // keeps the coherent meadow look but gives individual blades plastic depth.
  const nx = normalGeometry.x.mul(mirrorSign).mul(cy).sub(normalGeometry.z.mul(sy));
  const nz = normalGeometry.x.mul(mirrorSign).mul(sy).add(normalGeometry.z.mul(cy));
  const bladeNrm = vec3(nx, normalGeometry.y, nz).normalize();
  const nrmMix = hFrac.mul(0.18).add(0.10);
  const worldNrm = mix(vec3(0, 1, 0), bladeNrm, nrmMix).normalize();
  material.normalNode = transformNormalToView(worldNrm);

  // warm backlight toward the sun at blade tips (translucency), strongest in contre-jour.
  // Emissive bypasses diffuse colour and therefore applies the same linear tint explicitly.
  const sunDot = clamp(dot(vec3(sunDirection), vec3(0, 1, 0)), 0, 1);
  const contreJour = clamp(dot(instPos.sub(cameraPosition).normalize(), vec3(sunDirection)), 0, 1).pow(3);
  const backlight = contreJour.mul(GRASS_BACKLIGHT_CONTRE_JOUR).add(1);
  material.emissiveNode = albedoTip.mul(vec3(1.08, 1.14, 0.70)).mul(hclamped.mul(hclamped)).mul(sunDot).mul(backlight).mul(0.16)
    .add(vertexStage(washLight(instPos)));

  material.roughnessNode = mix(float(0.92), float(0.62), hclamped);
  return material;
}

/**
 * Palette probe used by tests: representative final blade colours (linear light) of the
 * actual shader pipeline at the reference meadow tint — confirms grass tones stay inside
 * STYLE.md hues. root = shaded blade foot, lushTip/dryTip = sun-lit blade tips.
 */
export function grassPaletteProbe() {
  const scale = (k: readonly number[], brightness: number, warm: readonly number[] = [1, 1, 1]) =>
    new Color(
      REFERENCE_TINT[0] * k[0] * warm[0] * brightness,
      REFERENCE_TINT[1] * k[1] * warm[1] * brightness,
      REFERENCE_TINT[2] * k[2] * warm[2] * brightness,
    );
  return {
    root: scale(LUSH_K, GRASS_ROOT_SHADE),
    lushTip: scale(LUSH_K, 1.0, TIP_WARM),
    dryTip: scale(STRAW_K, 1.0, TIP_WARM),
  };
}
