import {
  Color, DoubleSide, MeshBasicNodeMaterial, MeshPhysicalMaterial, MeshPhysicalNodeMaterial, MeshStandardMaterial,
  MeshStandardNodeMaterial, type Material, type Node, type Texture,
} from "three/webgpu";
import {
  attribute, cameraPosition, clamp, cos, dot, faceDirection, float, frontFacing, fwidth, length, log2,
  materialColor, materialNormal, max, mix, normalViewGeometry, normalWorld, positionGeometry,
  positionLocal, positionViewDirection, positionWorld, pow, renderGroup, sin, smoothstep, texture,
  transformNormalToView, uniform, uv, vec3, vec4, vertexColor,
} from "three/tsl";
import { worldTime } from "./world-time.ts";

// Keep foliage-material importable in bare Node tests (atmosphere.ts imports Vite-only raw JSON).
// Matches normalized atmosphere.ts sunDirection (-0.56, 0.52, -0.62).
const FOLIAGE_SUN_DIRECTION = vec3(-0.5690634, 0.5284160, -0.6300345);
const FOLIAGE_SUN_CPU = [-0.5690634, 0.5284160, -0.6300345] as const;

export type TreeFoliageSpecies = "oak" | "beech" | "willow" | "ancient";

/** The shore GLB packs stone, sand and sedge in one draw. Its thin blades bake
 * almost black in the atlas, but retain the original linear grass_tone in COLOR_3.
 * All non-blade vertices in that channel are white. */
export function shoreSedgeMaterial(material: Material): Material {
  if (!(material instanceof MeshStandardMaterial)) return material;
  const mat = new MeshStandardNodeMaterial().copy(material);
  const tint = attribute("color_3", "vec4").rgb;
  const sedge = smoothstep(0.45, 0.95, tint.r).oneMinus();
  mat.colorNode = mix(materialColor.rgb, tint, sedge);
  // Match the soft upward normals on the adjacent instanced grass carpet.
  mat.normalNode = mix(materialNormal, transformNormalToView(vec3(0, 1, 0)), sedge.mul(0.85)).normalize();
  mat.side = DoubleSide;
  return mat;
}

export interface TreeFoliageTuning {
  readonly species: TreeFoliageSpecies;
  /** Grounding RGB multiplier on linear leaf albedo so sunlit crowns stay rich forest green under 4.85 sun. */
  readonly albedoGround: readonly [number, number, number];
  /** Warm chlorophyll backlight scattering multiplier (view-toward-sun contre-jour). */
  readonly sssStrength: number;
  /** RGB tint for transmitted sunlight (low blue <= 0.20 prevents cream/beige ACES blowout). */
  readonly sssTint: readonly [number, number, number];
  /** Soft wrap-diffuse multi-scatter green bounce inside the crown. */
  readonly wrapBounce: number;
  /** Subtle ambient shadow floor replacing the flat baked cardboard emissive. */
  readonly shadowFloor: number;
  /** Upper-surface leaf cuticle roughness range [sunlitBright, shadedBase] (canopy-scale satin-matte). */
  readonly frontRoughness: readonly [number, number];
  /** Spongy underside matte roughness range [sunlitBright, shadedBase]. */
  readonly backRoughness: readonly [number, number];
  /** Physical specularIntensity (scales both F0 and grazing F90 on front leaf cuticles). */
  readonly specularIntensity: number;
  /** Blend weight of tangent-space leaf-vein normal map over smooth crown volume normal. */
  readonly normalDetailWeight: number;
  /** Minimum dot(N, V) clamp in view space (>= 0.40 suppresses grazing Fresnel blowout). */
  readonly minNormalViewDot: number;
  /** Scaled IBL environment intensity so oblique cards do not mirror milky sky haze. */
  readonly envMapIntensity: number;
  /** Mip-level alpha-cutoff relaxation slope (compensates mipmap alpha thinning without stipple). */
  readonly mipAlphaRelax: number;
  /** World-space clump brightness variation amplitude (±). */
  readonly clumpValueVar: number;
  /** Fine leaf-cluster brightness variation amplitude (±). */
  readonly leafValueVar: number;
  /** Slow world-coherent branch sway amplitude in metres (LOD0-1 only). */
  readonly windSwayAmp: number;
  /** High-frequency leaf sprig flutter amplitude in metres (LOD0-1 only). */
  readonly windFlutterAmp: number;
  /** True for drooping curtain canopies (weeping willow), which sway strongest at hanging tips. */
  readonly hangingCurtain: boolean;
}

function freezeTuning(tuning: TreeFoliageTuning): TreeFoliageTuning {
  return Object.freeze(tuning);
}

export const TREE_FOLIAGE_TUNING: Readonly<Record<TreeFoliageSpecies, TreeFoliageTuning>> = Object.freeze({
  oak: freezeTuning({
    species: "oak",
    albedoGround: Object.freeze([0.76, 0.80, 0.68] as const),
    sssStrength: 0.36,
    sssTint: Object.freeze([1.08, 1.38, 0.16] as const),
    wrapBounce: 0.052,
    shadowFloor: 0.026,
    frontRoughness: Object.freeze([0.76, 0.88] as const),
    backRoughness: Object.freeze([0.88, 0.95] as const),
    specularIntensity: 0.20,
    normalDetailWeight: 0.66,
    minNormalViewDot: 0.42,
    envMapIntensity: 0.20,
    mipAlphaRelax: 0.095,
    clumpValueVar: 0.065,
    leafValueVar: 0.035,
    windSwayAmp: 0.055,
    windFlutterAmp: 0.016,
    hangingCurtain: false,
  }),
  beech: freezeTuning({
    species: "beech",
    albedoGround: Object.freeze([0.78, 0.82, 0.70] as const),
    sssStrength: 0.40,
    sssTint: Object.freeze([1.14, 1.42, 0.18] as const),
    wrapBounce: 0.056,
    shadowFloor: 0.028,
    frontRoughness: Object.freeze([0.74, 0.86] as const),
    backRoughness: Object.freeze([0.86, 0.94] as const),
    specularIntensity: 0.22,
    normalDetailWeight: 0.68,
    minNormalViewDot: 0.42,
    envMapIntensity: 0.22,
    mipAlphaRelax: 0.095,
    clumpValueVar: 0.068,
    leafValueVar: 0.036,
    windSwayAmp: 0.060,
    windFlutterAmp: 0.018,
    hangingCurtain: false,
  }),
  willow: freezeTuning({
    species: "willow",
    albedoGround: Object.freeze([0.72, 0.77, 0.68] as const),
    sssStrength: 0.38,
    sssTint: Object.freeze([1.06, 1.34, 0.18] as const),
    wrapBounce: 0.055,
    shadowFloor: 0.028,
    frontRoughness: Object.freeze([0.80, 0.90] as const),
    backRoughness: Object.freeze([0.90, 0.96] as const),
    specularIntensity: 0.16,
    normalDetailWeight: 0.60,
    minNormalViewDot: 0.44,
    envMapIntensity: 0.18,
    mipAlphaRelax: 0.115,
    clumpValueVar: 0.058,
    leafValueVar: 0.032,
    windSwayAmp: 0.095,
    windFlutterAmp: 0.024,
    hangingCurtain: true,
  }),
  ancient: freezeTuning({
    species: "ancient",
    albedoGround: Object.freeze([0.74, 0.78, 0.66] as const),
    sssStrength: 0.32,
    sssTint: Object.freeze([1.06, 1.34, 0.16] as const),
    wrapBounce: 0.048,
    shadowFloor: 0.024,
    frontRoughness: Object.freeze([0.78, 0.89] as const),
    backRoughness: Object.freeze([0.88, 0.95] as const),
    specularIntensity: 0.18,
    normalDetailWeight: 0.68,
    minNormalViewDot: 0.42,
    envMapIntensity: 0.20,
    mipAlphaRelax: 0.095,
    clumpValueVar: 0.070,
    leafValueVar: 0.036,
    windSwayAmp: 0.045,
    windFlutterAmp: 0.014,
    hangingCurtain: false,
  }),
});

export const FOLIAGE_TEXTURE_ANISOTROPY = 4;

// The reconstruction collects samples at display-pixel spacing. Choose the
// atlas mip for that spacing in both the depth cutout and the lit leaf pass.
const leafMipBias = uniform(0).setGroup(renderGroup).onRenderUpdate(({ renderer }) => {
  const target = renderer?.getRenderTarget();
  return target && renderer ? Math.log2(Math.max(2 / 3, Math.min(1, target.width / renderer.domElement.width))) : 0;
});

export interface ApplyTreeFoliageOptions {
  /** Exported LOD index (0 = closest hero, 3 = coarsest impostor). Wind is enabled on LOD0-1. */
  lodLevel?: number;
  /** Whether the mesh geometry carries a `color` (COLOR_0) vertex attribute with RGB crown AO. */
  hasVertexColor?: boolean;
  /** Source foliage atlas resolution in pixels (used for screen-space mip-coverage alpha preservation). */
  atlasResolution?: number;
  /** Optional explicit wind override (defaults to true for LOD0-1, false for LOD2+). */
  enableWind?: boolean;
}

const patchedFoliageCache = new WeakMap<Material, Map<string, Material>>();

/** Identify tree foliage species from an asset ID, or null for non-tree assets. */
export function treeFoliageSpeciesForAsset(assetId: string): TreeFoliageSpecies | null {
  if (!assetId.startsWith("tree_")) return null;
  if (assetId.includes("beech")) return "beech";
  if (assetId.includes("willow")) return "willow";
  if (assetId.includes("ancient")) return "ancient";
  return "oak";
}

export function treeFoliageTuningForAsset(assetId: string): TreeFoliageTuning | null {
  const species = treeFoliageSpeciesForAsset(assetId);
  return species ? TREE_FOLIAGE_TUNING[species] : null;
}

/** Configure anisotropic filtering on foliage textures so oblique leaf silhouettes stay crisp. */
export function configureFoliageTextureFiltering(material: Material, anisotropy = FOLIAGE_TEXTURE_ANISOTROPY): void {
  const std = material as Partial<MeshStandardMaterial>;
  for (const tex of [std.map, std.normalMap, std.roughnessMap, std.aoMap] as Array<Texture | null | undefined>) {
    if (!tex) continue;
    if ((tex.anisotropy ?? 1) < anisotropy) {
      tex.anisotropy = anisotropy;
      tex.needsUpdate = true;
    }
  }
}

/**
 * Pure CPU mirror of the mip-coverage alpha threshold relaxation.
 * At mip 0 (close-up), returns the exact authored alpha cutoff; as texel footprint grows
 * at mid-distance, gently relaxes the cutoff to preserve thin leaf lobes and twigs without stipple.
 */
export function evaluateMipAlphaCutoff(baseCutoff: number, texelsPerPixel: number, mipAlphaRelax: number): number {
  const mip = Math.min(3.5, Math.max(0, Math.log2(Math.max(texelsPerPixel, 1))));
  const raw = baseCutoff * (1 - mip * mipAlphaRelax);
  return Math.min(0.65, Math.max(0.14, raw));
}

/**
 * Pure CPU mirror of the zero-at-t=0 foliage wind displacement.
 * Returns exactly [0, 0, 0] when time === 0 (`?freeze=1`), guaranteeing deterministic captures.
 */
export function evaluateFoliageWindOffset(
  worldPos: readonly [number, number, number],
  localPos: readonly [number, number, number],
  crownExposure: number,
  time: number,
  tuning: Pick<TreeFoliageTuning, "windSwayAmp" | "windFlutterAmp" | "hangingCurtain">,
): [number, number, number] {
  const smoothstepCPU = (a: number, b: number, x: number) => {
    const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
    return t * t * (3 - 2 * t);
  };
  const radial = Math.hypot(localPos[0], localPos[2]);
  let branchWeight: number;
  let flutterWeight: number;
  if (tuning.hangingCurtain) {
    const radialW = smoothstepCPU(0.6, 3.8, radial);
    const tipW = (1 - smoothstepCPU(1.2, 6.5, localPos[1])) * 0.55 + 0.45;
    branchWeight = radialW * tipW;
    flutterWeight = branchWeight * (crownExposure * 0.5 + 0.5);
  } else {
    const heightW = smoothstepCPU(1.8, 9.2, localPos[1]);
    const radialW = smoothstepCPU(0.5, 4.4, radial);
    branchWeight = heightW * (radialW * 0.65 + 0.35);
    flutterWeight = branchWeight * (crownExposure * 0.6 + 0.4);
  }
  const swayPhase = worldPos[0] * 0.14 + worldPos[2] * 0.11;
  const swayOscX = Math.sin(swayPhase + time * 1.15) - Math.sin(swayPhase);
  const swayOscZ = Math.cos(swayPhase * 0.83 + time * 0.92 + 1.3) - Math.cos(swayPhase * 0.83 + 1.3);
  const flutterPhase = localPos[0] * 6.7 + localPos[1] * 5.3 + localPos[2] * 7.1 + worldPos[0] * 0.35;
  const flutterOsc = Math.sin(flutterPhase + time * 3.4) - Math.sin(flutterPhase);
  return [
    (swayOscX * tuning.windSwayAmp * branchWeight + flutterOsc * tuning.windFlutterAmp * flutterWeight) || 0,
    (flutterOsc * tuning.windFlutterAmp * 0.45 * flutterWeight) || 0,
    (swayOscZ * tuning.windSwayAmp * 0.78 * branchWeight + flutterOsc * tuning.windFlutterAmp * 0.72 * flutterWeight) || 0,
  ];
}

/**
 * Pure CPU mirror of the physical SSS translucency + canopy bounce emissive term.
 * Used by unit tests to confirm backlit canopies glow warm green-gold without cream/beige blowout.
 */
export function evaluateFoliageBacklight(
  albedo: readonly [number, number, number],
  viewToFrag: readonly [number, number, number],
  worldNormal: readonly [number, number, number],
  crownExposure: number,
  tuning: Pick<TreeFoliageTuning, "sssStrength" | "sssTint" | "wrapBounce" | "shadowFloor">,
): [number, number, number] {
  const dot3 = (a: readonly [number, number, number], b: readonly [number, number, number]) =>
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const clamp01 = (v: number) => Math.min(1, Math.max(0, v));
  const smoothstepCPU = (a: number, b: number, x: number) => {
    const t = clamp01((x - a) / (b - a));
    return t * t * (3 - 2 * t);
  };
  const viewSunDot = clamp01(dot3(viewToFrag, FOLIAGE_SUN_CPU));
  const backlightLobe = Math.pow(viewSunDot, 4.0) * 0.85 + Math.pow(viewSunDot, 1.8) * 0.28;
  const sunFacing = clamp01(dot3(worldNormal, FOLIAGE_SUN_CPU));
  const backsideWeight = 1.0 + (0.10 - 1.0) * sunFacing;
  const leafLuma = albedo[0] * 0.2126 + albedo[1] * 0.7152 + albedo[2] * 0.0722;
  const veinThickness = smoothstepCPU(0.02, 0.24, leafLuma) * 0.55 + 0.45;
  const exposureSss = 0.28 + 0.72 * crownExposure;
  const sssGain = backlightLobe * backsideWeight * veinThickness * exposureSss * tuning.sssStrength;

  const wrapSun = clamp01((dot3(worldNormal, FOLIAGE_SUN_CPU) + 0.55) / 1.55);
  const bounceGain = wrapSun * (0.25 + 0.75 * crownExposure) * tuning.wrapBounce;
  const floorGain = tuning.shadowFloor * (0.65 + 0.65 * crownExposure);

  return [
    albedo[0] * (tuning.sssTint[0] * sssGain + 0.88 * bounceGain + 0.76 * floorGain),
    albedo[1] * (tuning.sssTint[1] * sssGain + 1.06 * bounceGain + 0.94 * floorGain),
    albedo[2] * (tuning.sssTint[2] * sssGain + 0.52 * bounceGain + 0.62 * floorGain),
  ];
}

/**
 * Upgrade a tree foliage PBR material to a deterministic WebGPU TSL canopy shader:
 *  - Unflipped crown-blended double-sided normals (eliminates harsh card-plane faceting)
 *    with view-dot stabilization (eliminates milky sky-Fresnel glare on grazing/back cards).
 *  - Physical sun-directional chlorophyll SSS translucency + canopy wrap bounce (replaces
 *    the flat baked cardboard emissive floor; glows emerald/gold-green in G2 contre-jour).
 *  - Waxy upper leaf cuticle roughness vs matte spongy underside roughness.
 *  - Screen-space mip-coverage alpha-cutoff preservation (keeps fine leaf lobes/twigs sharp
 *    at mid-distance with zero stipple/alphaHash noise).
 *  - Subtle deterministic world-space clump & leaf-cluster tonal variation.
 *  - Gentle 2-tier world-coherent wind (branch sway + leaf flutter) via `positionLocal.add(...)`
 *    preserving `instanceMatrix` & `pipeline-sharing.ts`, with exact zero offset at `worldTime = 0`.
 */
export function applyTreeFoliageMaterial(
  material: Material,
  assetId: string,
  options: ApplyTreeFoliageOptions = {},
): Material {
  const tuning = treeFoliageTuningForAsset(assetId);
  if (!tuning) return material;
  if (!(material instanceof MeshStandardMaterial) && !(material instanceof MeshStandardNodeMaterial)) {
    return material;
  }

  const lodLevel = options.lodLevel ?? 0;
  const hasVertexColor = !!options.hasVertexColor;
  const atlasResolution = Math.max(256, Math.round(options.atlasResolution ?? (lodLevel >= 3 ? 1024 : 2048)));
  const enableWind = options.enableWind ?? (lodLevel <= 1);
  const cacheKey = `${tuning.species}:lod${lodLevel}:vc${hasVertexColor ? 1 : 0}:res${atlasResolution}:w${enableWind ? 1 : 0}`;

  let byKey = patchedFoliageCache.get(material);
  if (byKey?.has(cacheKey)) return byKey.get(cacheKey)!;

  configureFoliageTextureFiltering(material);

  // Use MeshPhysicalNodeMaterial so specularIntensityNode scales BOTH F0 and grazing F90
  // (MeshStandardNodeMaterial hardcodes F90 = 1.0, which caused milky-white Fresnel glare on
  // grazing willow strands and oak crests).
  const nodeMat = material instanceof MeshPhysicalNodeMaterial
    ? (material.clone() as MeshPhysicalNodeMaterial)
    : new MeshPhysicalNodeMaterial().copy(material);

  // Explicitly preserve cutout, transparency, vertexColors & PBR state across Three r186 copy.
  nodeMat.alphaTest = material.alphaTest > 0 ? material.alphaTest : 0.36;
  nodeMat.depthWrite = material.depthWrite;
  nodeMat.depthTest = material.depthTest;
  nodeMat.opacity = material.opacity;
  nodeMat.alphaHash = false;
  nodeMat.alphaToCoverage = false;
  nodeMat.colorWrite = material.colorWrite;
  nodeMat.transparent = false;
  nodeMat.side = DoubleSide;
  nodeMat.vertexColors = hasVertexColor;
  nodeMat.metalness = 0;
  nodeMat.ior = 1.45;
  nodeMat.clearcoat = 0;
  nodeMat.transmission = 0;
  nodeMat.specularIntensity = tuning.specularIntensity;
  nodeMat.envMapIntensity = tuning.envMapIntensity;
  // Clear baked flat emissive map/factor; emissiveNode provides directional SSS + bounce.
  nodeMat.emissive = new Color(0, 0, 0);
  nodeMat.emissiveIntensity = 1;
  nodeMat.emissiveMap = null;
  if (material instanceof MeshPhysicalMaterial) {
    nodeMat.roughness = tuning.frontRoughness[1];
  }

  // Crown-depth exposure in [0, 1]: driven by authored COLOR_0 RGB crown AO when present,
  // or a deterministic local-crown height/radial fallback when COLOR_0 is absent (e.g. LOD3).
  const radialLocal = length(positionGeometry.xz);
  const fallbackExposure = tuning.hangingCurtain
    ? smoothstep(0.6, 3.8, radialLocal).mul(0.65).add(smoothstep(1.2, 6.5, positionGeometry.y).mul(0.35)).clamp(0.15, 1.0)
    : smoothstep(2.0, 9.5, positionGeometry.y).mul(0.52).add(smoothstep(0.5, 4.2, radialLocal).mul(0.48)).clamp(0.15, 1.0);
  const crownExposure = (hasVertexColor
    ? smoothstep(0.56, 0.96, vertexColor().r)
    : fallbackExposure) as unknown as Node<"float">;

  // 1. Gentle 2-tier wind on LOD0-1 using positionLocal (already includes instanceMatrix).
  // Zero displacement at worldTime = 0 so ?freeze=1 QA captures remain deterministic & shadow-aligned.
  if (enableWind) {
    const t = worldTime;
    const branchWeight = tuning.hangingCurtain
      ? smoothstep(0.6, 3.8, radialLocal).mul(smoothstep(1.2, 6.5, positionGeometry.y).oneMinus().mul(0.55).add(0.45))
      : smoothstep(1.8, 9.2, positionGeometry.y).mul(smoothstep(0.5, 4.4, radialLocal).mul(0.65).add(0.35));
    const flutterWeight = tuning.hangingCurtain
      ? branchWeight.mul(crownExposure.mul(0.5).add(0.5))
      : branchWeight.mul(crownExposure.mul(0.6).add(0.4));
    const swayPhase = positionLocal.x.mul(0.14).add(positionLocal.z.mul(0.11));
    const swayOscX = sin(swayPhase.add(t.mul(1.15))).sub(sin(swayPhase));
    const swayOscZ = cos(swayPhase.mul(0.83).add(t.mul(0.92)).add(1.3)).sub(cos(swayPhase.mul(0.83).add(1.3)));
    const flutterPhase = positionGeometry.x.mul(6.7)
      .add(positionGeometry.y.mul(5.3))
      .add(positionGeometry.z.mul(7.1))
      .add(positionLocal.x.mul(0.35));
    const flutterOsc = sin(flutterPhase.add(t.mul(3.4))).sub(sin(flutterPhase));
    const dx = swayOscX.mul(tuning.windSwayAmp).mul(branchWeight)
      .add(flutterOsc.mul(tuning.windFlutterAmp).mul(flutterWeight));
    const dz = swayOscZ.mul(tuning.windSwayAmp * 0.78).mul(branchWeight)
      .add(flutterOsc.mul(tuning.windFlutterAmp * 0.72).mul(flutterWeight));
    const dy = flutterOsc.mul(tuning.windFlutterAmp * 0.45).mul(flutterWeight);
    nodeMat.positionNode = positionLocal.add(vec3(dx, dy, dz));
  }

  // 2. Smooth double-sided crown normals:
  // Undo DoubleSide normal inversion on backfaces so intersecting/curved leaf cards share one
  // coherent 3D crown lighting volume, while preserving leaf-vein normal-map micro-relief.
  // Stabilize dot(N, V) >= minNormalViewDot so grazing backfaces never trigger sky-Fresnel whiteout.
  const hasNormalMap = !!(material.normalMap || material.bumpMap);
  const geoNormalView = normalViewGeometry.normalize();
  const detailNormalView = (hasNormalMap
    ? mix(geoNormalView, materialNormal.mul(faceDirection), float(tuning.normalDetailWeight)).normalize()
    : geoNormalView) as unknown as Node<"vec3">;
  const viewDirView = positionViewDirection.normalize();
  const ndotv = dot(detailNormalView, viewDirView);
  const viewNudge = max(float(0.0), float(tuning.minNormalViewDot).sub(ndotv));
  const stabilizedNormalView = detailNormalView.add(viewDirView.mul(viewNudge)).normalize();
  nodeMat.normalNode = stabilizedNormalView;

  // Reuse Three's built-in post-normalNode world normal (avoids re-evaluating normalMap outside NORMAL subBuild).
  const crownWorldNormal = normalWorld;

  // 3. Albedo with subtle deterministic world-space clump & leaf-cluster variation.
  // Note: Three.js auto-multiplies diffuseColor by vertexColor() and instanceColor, so we never
  // re-apply them to colorNode. When COLOR_0 is absent, apply a soft analytic crown-depth AO.
  const p = positionWorld;
  const clumpWave = sin(p.x.mul(2.1).add(p.z.mul(1.7)).add(p.y.mul(1.3))).mul(0.55)
    .add(cos(p.x.mul(1.3).sub(p.z.mul(2.4)).add(p.y.mul(1.9))).mul(0.45));
  const leafWave = sin(p.x.mul(8.3).sub(p.y.mul(6.7)).add(p.z.mul(7.9)));
  const valueMod = float(1.0).add(clumpWave.mul(tuning.clumpValueVar)).add(leafWave.mul(tuning.leafValueVar)).clamp(0.88, 1.12);
  const hueMod = mix(vec3(0.955, 1.010, 1.035), vec3(1.045, 1.015, 0.925), clumpWave.mul(0.5).add(0.5));
  const analyticAO = hasVertexColor ? float(1.0) : mix(float(0.68), float(1.0), crownExposure);

  const existingColorNode = material instanceof MeshStandardNodeMaterial ? material.colorNode : null;
  const leafColor = nodeMat.map ? texture(nodeMat.map).bias(leafMipBias).mul(vec4(uniform(nodeMat.color), 1)) : materialColor;
  const baseDiffuse = vec4((existingColorNode ?? leafColor) as unknown as Node<"vec4">);
  const groundedAlbedo = baseDiffuse.rgb.mul(vec3(...tuning.albedoGround));
  const modulatedAlbedo = groundedAlbedo.mul(valueMod).mul(hueMod).mul(analyticAO);
  nodeMat.colorNode = vec4(modulatedAlbedo, baseDiffuse.a);

  // 4. Canopy-scale satin-matte upper cuticle vs velvety matte underside roughness & damped specular.
  // Keeping back-face specularIntensity at 0.05 eliminates frosted sky-Fresnel glare on undersides.
  const leafLuma = dot(modulatedAlbedo, vec3(0.2126, 0.7152, 0.0722));
  const lumaT = smoothstep(0.03, 0.24, leafLuma);
  const lodRoughLift = float(lodLevel >= 2 ? 0.06 : 0.0);
  const frontRough = mix(float(tuning.frontRoughness[1]), float(tuning.frontRoughness[0]), lumaT)
    .add(leafWave.mul(0.035))
    .add(lodRoughLift)
    .clamp(0.70, 0.94);
  const backRough = mix(float(tuning.backRoughness[1]), float(tuning.backRoughness[0]), lumaT)
    .add(lodRoughLift)
    .clamp(0.84, 0.98);
  nodeMat.roughnessNode = mix(backRough, frontRough, float(frontFacing));
  nodeMat.specularIntensityNode = mix(float(0.05), float(tuning.specularIntensity), float(frontFacing));

  // 5. Physical sun-directional SSS backlight translucency + canopy wrap multi-scatter bounce.
  // Replaces flat emissiveFactor; modulated by leaf luma (veins stay darker than thin lamina)
  // and suppressed on directly front-lit faces so sunlit crowns stay deep realistic forest green.
  const viewToFrag = p.sub(cameraPosition).normalize();
  const viewSunDot = clamp(dot(viewToFrag, FOLIAGE_SUN_DIRECTION), 0.0, 1.0);
  const backlightLobe = pow(viewSunDot, 4.0).mul(0.85).add(pow(viewSunDot, 1.8).mul(0.28));
  const sunFacing = clamp(dot(crownWorldNormal, FOLIAGE_SUN_DIRECTION), 0.0, 1.0);
  const backsideWeight = mix(float(1.0), float(0.10), sunFacing);
  const veinThickness = smoothstep(0.02, 0.24, leafLuma).mul(0.55).add(0.45);
  const exposureSss = crownExposure.mul(0.72).add(0.28);
  const sssTerm = modulatedAlbedo
    .mul(vec3(...tuning.sssTint))
    .mul(backlightLobe)
    .mul(backsideWeight)
    .mul(veinThickness)
    .mul(exposureSss)
    .mul(tuning.sssStrength);

  const wrapSun = clamp(dot(crownWorldNormal, FOLIAGE_SUN_DIRECTION).add(0.55).div(1.55), 0.0, 1.0);
  const bounceTerm = modulatedAlbedo
    .mul(vec3(0.88, 1.06, 0.52))
    .mul(wrapSun)
    .mul(crownExposure.mul(0.75).add(0.25))
    .mul(tuning.wrapBounce);
  const floorTerm = modulatedAlbedo
    .mul(vec3(0.76, 0.94, 0.62))
    .mul(crownExposure.mul(0.65).add(0.65))
    .mul(tuning.shadowFloor);
  // Emissive is not auto-multiplied by vertexColor(), so apply crownAO explicitly when COLOR_0 is present.
  const emissiveAO = hasVertexColor ? vertexColor().rgb : vec3(1.0, 1.0, 1.0);
  nodeMat.emissiveNode = sssTerm.add(bounceTerm).add(floorTerm).mul(emissiveAO);

  // 6. Mipmap-preserving alpha cutout (screen-space derivative mip estimate, zero stipple noise).
  const baseCutoff = nodeMat.alphaTest;
  const uvDeriv = fwidth(uv());
  const texelsPerPx = max(uvDeriv.x, uvDeriv.y).mul(float(atlasResolution));
  const mipLevel = log2(max(texelsPerPx, float(1.0))).add(leafMipBias).clamp(0.0, 3.5);
  nodeMat.alphaTestNode = float(baseCutoff)
    .mul(float(1.0).sub(mipLevel.mul(tuning.mipAlphaRelax)))
    .clamp(0.14, 0.65);

  if (!byKey) {
    byKey = new Map<string, Material>();
    patchedFoliageCache.set(material, byKey);
  }
  byKey.set(cacheKey, nodeMat);
  return nodeMat;
}

/** Match the moving leaf cutout before running the expensive lighting on overlapping cards. */
export function canopyDepthMaterial(material: MeshPhysicalNodeMaterial) {
  const depth = new MeshBasicNodeMaterial({
    colorWrite: false, fog: false, side: material.side, vertexColors: material.vertexColors,
    map: material.map, alphaMap: material.alphaMap, opacity: material.opacity, alphaTest: material.alphaTest,
  });
  if (material.map) depth.colorNode = texture(material.map).bias(leafMipBias);
  depth.alphaTestNode = material.alphaTestNode;
  depth.positionNode = material.positionNode;
  return depth;
}
