import {
  ClampToEdgeWrapping, Color, DataArrayTexture, DataTexture, LinearFilter, LinearMipmapLinearFilter,
  LinearSRGBColorSpace, MeshBasicNodeMaterial, MeshPhysicalNodeMaterial, RepeatWrapping, RGBAFormat,
  SRGBColorSpace, Texture, UnsignedByteType, type Node,
} from "three/webgpu";
import {
  abs, cameraPosition, color, cos, dot, float, int, max, mix, mx_noise_float, normalWorldGeometry,
  positionWorld, select, sin, smoothstep, texture, transformNormalToView, vec2, vec3,
} from "three/tsl";
import { sunDirection } from "./atmosphere.ts";
import { swatch } from "./palette.ts";
import type { SurfaceData } from "./surface-data.ts";
import type { TerrainContactMap } from "./terrain-contacts.ts";

interface GroundManifestEntry {
  tile_m: number;
  files: string[];
}
interface GroundManifest {
  textures: Record<string, GroundManifestEntry>;
}

const LAYER_NAMES = [
  "grass",
  "grass_dry",
  "soil",
  "sand",
  "sand_wet",
  "gravel_path",
  "chalk_rock",
  "strata_rock",
  "moss",
] as const;

const DEFAULT_TILE_M = [3.0, 3.0, 2.5, 3.0, 3.0, 2.0, 4.0, 4.0, 2.0];
const LAYER_COUNT = LAYER_NAMES.length;
const ARRAY_RESOLUTION = 1024;
const MACRO_MIN = -4096;
const MACRO_SIZE = 8192;

// CPU mirrors of the small geological scalars used by the TSL shader below.
// Keeping the thresholds in one place lets the Node tests verify the slope/height-led
// rock model without evaluating WebGPU nodes in a browser.
// Aligned with mountains-geo escarpment/tableland contract: flat/gentle plateau caps (0..25 deg)
// stay lush green even at 500..700m+, while steep escarpment walls (33..43 deg lowland, 27..36 deg
// alpine faces/chutes) cleanly expose bright white stratified chalk limestone.
const FAR_ROCK_SLOPE_START = 0.160; // 1 - normal.y; escarpment cliff onset near 32.9 deg
const FAR_ROCK_SLOPE_END = 0.265; // fully exposed white chalk wall near 42.7 deg
const FAR_ROCK_ALPINE_SLOPE_START = 0.110; // ~27.1 deg: keeps <25 deg tableland caps lush green
const FAR_ROCK_ALPINE_SLOPE_END = 0.195; // ~36.4 deg: crisp mountain cliff faces & MFD gullies
const FAR_ROCK_ALPINE_HEIGHT_START = 340;
const FAR_ROCK_ALPINE_HEIGHT_END = 480;
const FAR_ROCK_MACRO_BASE = 0.92;
const FAR_ROCK_MACRO_RANGE = 0.16;
const FAR_ROCK_NOISE_JITTER = 0.026;
const FAR_ROCK_GRAIN_JITTER = 0.016;
const FAR_ROCK_HEIGHT_JITTER_M = 28.0;
// Near cliffs: slope noise may erode the rock boundary, but it must not create chalk exposure
// downhill of the geological slope threshold. Positive breakup is therefore gated on slopes that
// are already at/inside the cliff band; negative breakup remains omnidirectional edge erosion.
const NEAR_CLIFF_SLOPE_START = 0.228;
const NEAR_CLIFF_SLOPE_END = 0.278;
const NEAR_CLIFF_POSITIVE_GATE_END = NEAR_CLIFF_SLOPE_START + 0.030;
const NEAR_CLIFF_POSITIVE_GAIN = 0.85;
const NEAR_CLIFF_NEGATIVE_GAIN = 1.05;
// Reuse the existing farLod ramp for midfield scree detail; full soil-matrix consolidation by farLod 0.30 (~140 m).
const NEAR_SCREE_DETAIL_FAR_LOD_END = 0.30;
const STRATA_FOLD_PER_TILE = 0.16;
const STRATA_RELIEF_WEIGHT = 0.75;
const STRATA_SLOPE_PER_TILE = 0.12;
const DISTANT_CLIFF_CALM_START = 280;
const DISTANT_CLIFF_CALM_END = 950;
const MACRO_GROUND_BLEND_START = 280;
const MACRO_GROUND_BLEND_END = 1050;
const MACRO_GROUND_BLEND_STRENGTH = 0.68;
const MACRO_GROUND_ALPINE_BOOST = 0.18;
const MACRO_GROUND_COLOR_MIX = 0.44;
export const PATH_INFLUENCE_M = 4.5; // > shoulder reach 3.0 m + max edge jitter
const PATH_CHUNK_SEGMENTS = 4;
// Organic hydrology/path edges: a signed -1..1 break field shifts edge thresholds by bounded horizontal metres.
const EDGE_BREAK_SMALL = 1.2;
const EDGE_BREAK_GRAIN = 0.8;
const EDGE_BREAK_MACRO = 0.4;
const PATH_EDGE_WARP_M = 0.45;
const PATH_EDGE_WARP_START = -0.8; // signed path distance (m): trail centre stays continuous
const PATH_EDGE_WARP_END = -0.1;
const SHORE_EDGE_WARP_M = 1.2;
const SHORE_EDGE_MAX_TAN = 0.35;
const RIVER_EDGE_WARP_M = 0.9;
const SHORE_LAND_WET_DARKEN = 0.10;
const SHORE_LAND_WET_REACH_MIN_M = 1.6;
const SHORE_LAND_WET_REACH_MAX_M = 3.2;
/**
 * Intertidal wet-sand persistence below the waterline. The dark `sand_wet` layer is correct in the
 * narrow meniscus/land rim, but without a submerged fade it covers every shallow bed texel and reads
 * through the transparent water as a broad chocolate-brown/milky band. A gentle depth fade keeps the
 * immediate waterline dark while letting the bed return to pale cove sand below ~0.55 m; the small
 * floor acknowledges genuinely submerged sediment instead of creating a binary contour.
 */
export const SHORE_SUBMERGED_WET_FADE = Object.freeze({
  fullUntilDepthM: 0.06,
  floorAfterDepthM: 0.55,
  floor: 0.18,
});

/**
 * Pale sediment belongs to the shallow shelf, not to the whole lake bed. The wetness complement is
 * full sand immediately below the meniscus, then hands over to earthy submerged sediment by ~1.65 m.
 * This removes the broad pale/cyan terraced sheets while keeping the first transparent half metre bright.
 */
export const SHORE_SUBMERGED_SEDIMENT = Object.freeze({
  sandFullUntilDepthM: 0.35,
  sandFadeEndDepthM: 1.65,
  sandFloor: 0.10,
  soilShare: 0.46,
  mossShare: 0.18,
});
// Slope-aware far rock projection: |normal.y| above ~0.79 (< 38 deg) uses the top projection, below
// ~0.56 (> 56 deg) the vertical X/Z walls, so fall-line texel stretch stays <= ~1.4x instead of 1/sin(slope).
// Distance-gated: near cliffs keep the exact X/Z wall projection and never see a slot-switch mip seam.
const ROCK_TOP_PROJECTION_NY_START = 0.56;
const ROCK_TOP_PROJECTION_NY_END = 0.79;
const ROCK_TOP_PROJECTION_JITTER = 0.06;
const ROCK_TOP_PROJECTION_DIST_START = 120;
const ROCK_TOP_PROJECTION_DIST_END = 260;

// Midfield meadow mosaic: one extra planar ~95 m Perlin octave crossed with the existing 55 m field splits
// open meadow into distinct ground families (dry straw, dark clover, moss, flower tint, bare soil spots).
// Noise units -> metres: a 0.055 edge on a ~0.014/m noise gradient is a ~4 m natural but crisp boundary.
const MEADOW_MOSAIC_FREQ = 0.0105;
const MEADOW_MOSAIC_EDGE = 0.055;
const MEADOW_MOSAIC_HI = 0.58;
const MEADOW_MOSAIC_LO = 0.42;
const MEADOW_MOSAIC_SPLIT = 0.50;
const MEADOW_MOSAIC_RAG_MACRO = 0.12;
const MEADOW_MOSAIC_RAG_SMALL = 0.06;
const MEADOW_MOSAIC_MOIST_BIAS = 0.14;
const MEADOW_SOIL_SPOT_START = 0.70;
const MEADOW_SOIL_SPOT_END = 0.76;
export const MEADOW_MOSAIC_WEIGHTS = { dry: 0.62, moss: 0.55, soil: 0.50, grassSuppress: 0.55 } as const;
const MEADOW_TINT_NEAR_START = 14;
const MEADOW_TINT_NEAR_END = 40;
const MEADOW_TINT_FAR_START = 520;
const MEADOW_TINT_FAR_END = 900;
// Linear-RGB multipliers per family (hue/value families, not brightness wobble).
export const MEADOW_MOSAIC_TINTS = {
  dry: [1.07, 1.02, 0.86],
  lush: [0.74, 0.86, 0.66],
  moss: [0.86, 0.88, 0.66],
  flowerYellow: [1.10, 1.07, 0.88],
  flowerLilac: [1.06, 0.96, 1.08],
} as const;

// Midfield relief shading: three analytic directional undulations (14/23/37 m) on the warped macro domain,
// phase-broken by macro55/mosaic and amplitude-modulated by the mosaic octave (tussocky vs. smooth meadows).
// Only the gradient is needed (cos terms), each wave fades out before its wavelength aliases.
export const MEADOW_RELIEF_WAVES = [
  { dir: [0.83, 0.56], wavelengthM: 14, amplitudeM: 0.10, fadeEndM: 220, phase: 0.7 },
  { dir: [-0.42, 0.91], wavelengthM: 23, amplitudeM: 0.26, fadeEndM: 380, phase: 2.9 },
  { dir: [0.97, -0.24], wavelengthM: 37, amplitudeM: 0.50, fadeEndM: 600, phase: 5.1 },
] as const;
const MEADOW_RELIEF_NEAR_START = 12;
const MEADOW_RELIEF_NEAR_END = 30;
const MEADOW_RELIEF_PHASE_MACRO = 4.0;
const MEADOW_RELIEF_PHASE_MOSAIC = 3.0;

// Distant mountains: crisp bright chalk limestone walls with cool slate-blue shadows and lush green caps
// (ref_17, ref_20, ref_22) — zero warm sand-dune ochre wash. Sun-facing chalk stays luminous ivory-white;
// shaded cliff faces and gullies pull cool sky-blue-slate.
const MOUNTAIN_TINT_DIST_START = 180;
const MOUNTAIN_TINT_DIST_END = 520;
const MOUNTAIN_ASPECT_GAIN = 2.4; // |n.xz| ~0.4 on 25 deg slopes reaches full bright/cool split
const MOUNTAIN_VEG_ASPECT_SHARE = 0.35;
const MOUNTAIN_RIDGE_AO_START = 0.78;
const MOUNTAIN_RIDGE_AO_END = 0.92;
const MOUNTAIN_GULLY_AO_START = 0.68;
const MOUNTAIN_GULLY_AO_END = 0.44;
export const MOUNTAIN_TINTS = {
  sunWarm: [1.05, 1.04, 1.01],
  shadeCool: [0.80, 0.88, 0.98],
  ridge: [1.09, 1.10, 1.10],
  gully: [0.75, 0.81, 0.88],
  lichen: [0.83, 0.94, 0.82],
  ochre: [0.94, 0.96, 0.98],
} as const;
const FAR_SCREE_MAX = 0.38;
// Bright cool-neutral chalk baseline for distant cliffs & talus (linear RGB -> ~#DFDFE0 sRGB).
const CHALK_DISTANT_LINEAR = [0.75, 0.76, 0.77] as const;
const CHALK_CREVICE_TINT = [0.70, 0.76, 0.84] as const;
const GREEN_CAP_HEIGHT_START = 235;
const GREEN_CAP_HEIGHT_END = 330;
const GREEN_CAP_SLOPE_FLAT = 0.06;
const GREEN_CAP_SLOPE_MAX = 0.17;

function clampNumber(value: number, min = 0, max = 1): number {
  return Math.min(max, Math.max(min, value));
}

function smoothstepNumber(edge0: number, edge1: number, value: number): number {
  const t = clampNumber((value - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
}

/**
 * Numeric mirror of the distant-rock mask. `slope01` is the shader's `1 - normal.y`
 * measure, not degrees. Strictly slope-led so flat/gentle plateau tops (0..25 deg) stay
 * lush green caps even at 500..700m+, while steep escarpment walls cleanly expose white chalk.
 * Macro weight only modulates an existing geological exposure; it never creates rock on flatland.
 */
export function evaluateFarRockMask(
  heightM: number,
  slope01: number,
  macroHint: number,
  variation = 0.5,
  grain = 0.5,
  broadVariation = variation,
): number {
  const jitter = (variation - 0.5) * FAR_ROCK_NOISE_JITTER + (grain - 0.5) * FAR_ROCK_GRAIN_JITTER;
  const organicHeightM = heightM + (broadVariation - 0.5) * FAR_ROCK_HEIGHT_JITTER_M;
  const slopeExposure = smoothstepNumber(FAR_ROCK_SLOPE_START, FAR_ROCK_SLOPE_END, slope01 + jitter);
  const alpineSlopeExposure = smoothstepNumber(FAR_ROCK_ALPINE_HEIGHT_START, FAR_ROCK_ALPINE_HEIGHT_END, organicHeightM)
    * smoothstepNumber(FAR_ROCK_ALPINE_SLOPE_START, FAR_ROCK_ALPINE_SLOPE_END, slope01 + jitter * 0.5);
  const geologicalExposure = Math.max(slopeExposure, alpineSlopeExposure);
  const macroModulation = FAR_ROCK_MACRO_BASE + FAR_ROCK_MACRO_RANGE * clampNumber(macroHint);
  return clampNumber(geologicalExposure * macroModulation);
}

/**
 * Numeric mirror of the elevated green plateau/ledge cap boost. Active on flatter non-cliff
 * tablelands and mountain benches above the valley floor, zero on lowland meadows and sheer cliffs.
 */
export function evaluateGreenCapMask(heightM: number, slope01: number, cliffMask: number): number {
  const elevation = smoothstepNumber(GREEN_CAP_HEIGHT_START, GREEN_CAP_HEIGHT_END, heightM);
  const flatness = 1 - smoothstepNumber(GREEN_CAP_SLOPE_FLAT, GREEN_CAP_SLOPE_MAX, slope01);
  return clampNumber(elevation * flatness * (1 - clampNumber(cliffMask)));
}

/**
 * Numeric mirror of the near-cliff slope mask. The three noise inputs have the same ranges as the
 * shader fields. Negative noise still erodes the boundary in either direction, while positive noise
 * is admitted only once the unjittered terrain slope already reaches the geological cliff band.
 * That keeps the organic rock edge but prevents speckled chalk from being synthesised on the
 * moderate scree slope below it (the F4 fan corridor is typically slope01 0.18-0.23).
 */
export function evaluateNearCliffMask(slope01: number, rockGrain01 = 0.5, smallNoise01 = 0.5, macro18 = 0.5): number {
  const breakup = (rockGrain01 - 0.5) * 0.085 + (smallNoise01 - 0.5) * 0.042 + (macro18 - 0.5) * 0.038;
  const positiveGate = smoothstepNumber(NEAR_CLIFF_SLOPE_START, NEAR_CLIFF_POSITIVE_GATE_END, slope01);
  const directed = Math.max(0, breakup) * positiveGate * NEAR_CLIFF_POSITIVE_GAIN
    + Math.min(0, breakup) * NEAR_CLIFF_NEGATIVE_GAIN;
  return smoothstepNumber(NEAR_CLIFF_SLOPE_START, NEAR_CLIFF_SLOPE_END, slope01 + directed);
}

/** Distance-dependent near-scree composition; close keeps the authored detail, midfield resolves to soil matrix. */
export function evaluateNearScreeComposition(distanceM: number) {
  const farLod = smoothstepNumber(70, 220, distanceM);
  const detailFade = clampNumber(farLod / NEAR_SCREE_DETAIL_FAR_LOD_END);
  return {
    detailFade,
    vegetationLoss: 0.55 + (0.36 - 0.55) * detailFade,
    soil: 0.66 + (0.56 - 0.66) * detailFade,
    gravel: 0.42 + (0.24 - 0.42) * detailFade,
  };
}

/**
 * Numeric mirror of the terrain-following vertical domain warp used for cliff strata.
 * Positive terrain relief means a local hollow; negative values mean a ridge or shoulder.
 */
export function evaluateWallStrataWarp(
  scaleM: number,
  warpScale: number,
  terrainReliefM: number,
  slope01: number,
  foldNoise01: number,
): number {
  const fold = (foldNoise01 - 0.5) * scaleM * STRATA_FOLD_PER_TILE * warpScale;
  const relief = clampNumber(terrainReliefM, -3.5, 3.5) * STRATA_RELIEF_WEIGHT * warpScale;
  const slopeDrape = slope01 * scaleM * STRATA_SLOPE_PER_TILE * warpScale;
  return fold + relief + slopeDrape;
}

/** Numeric mirror of the distance ramp that calms high-frequency rock striping only in far views. */
export function evaluateDistantCliffCalm(distanceM: number): number {
  return smoothstepNumber(DISTANT_CLIFF_CALM_START, DISTANT_CLIFF_CALM_END, distanceM);
}

export function evaluateMacroGroundBlend(distanceM: number, heightM: number): number {
  const distanceBlend = smoothstepNumber(MACRO_GROUND_BLEND_START, MACRO_GROUND_BLEND_END, distanceM) * MACRO_GROUND_BLEND_STRENGTH;
  const alpineBoost = smoothstepNumber(380, 1400, distanceM) * smoothstepNumber(260, 420, heightM) * MACRO_GROUND_ALPINE_BOOST;
  return clampNumber(distanceBlend + alpineBoost, 0, 0.9);
}

/** Signed -1..1 edge dither from existing fields: 7 m noise, the fetched grass texel height and the 18 m noise. */
export function evaluateEdgeBreak(smallNoise01: number, grainHeight01: number, macro18: number): number {
  return clampNumber((smallNoise01 - 0.5) * EDGE_BREAK_SMALL + (grainHeight01 - 0.5) * EDGE_BREAK_GRAIN + (macro18 - 0.5) * EDGE_BREAK_MACRO, -1, 1);
}

/** sqrt-free octagonal approximation of |(dx, dz)| (terrain tan(slope)), within ~4% of the true length. */
export function evaluateSlopeTanApprox(dx: number, dz: number): number {
  const ax = Math.abs(dx), az = Math.abs(dz);
  return 0.96 * Math.max(ax, az) + 0.40 * Math.min(ax, az);
}

/** Vertical shore-threshold offset (m) equal to a horizontal shift of at most SHORE_EDGE_WARP_M along the slope. */
export function evaluateShoreEdgeHeightWarp(edgeBreak: number, slopeTan: number): number {
  return clampNumber(edgeBreak, -1, 1) * Math.min(Math.max(slopeTan, 0), SHORE_EDGE_MAX_TAN) * SHORE_EDGE_WARP_M;
}

/** Path-distance offset (m); zero across the trail centre so narrow trails never break apart. */
export function evaluatePathEdgeWarp(edgeBreak: number, pathDistanceM: number): number {
  return clampNumber(edgeBreak, -1, 1) * PATH_EDGE_WARP_M * smoothstepNumber(PATH_EDGE_WARP_START, PATH_EDGE_WARP_END, pathDistanceM);
}

/** Land-side wet darkening (0..SHORE_LAND_WET_DARKEN) within a ~1.6-3.2 m horizontal band above the waterline. */
export function evaluateShoreLandWetDarken(aboveWaterM: number, slopeTan: number, reachNoise01: number, edgeBreak = 0, waterGuard = 1): number {
  const tan = Math.min(Math.max(slopeTan, 0), SHORE_EDGE_MAX_TAN);
  const reachM = SHORE_LAND_WET_REACH_MIN_M + (SHORE_LAND_WET_REACH_MAX_M - SHORE_LAND_WET_REACH_MIN_M) * clampNumber(reachNoise01);
  const reachH = clampNumber(tan * reachM, 0.03, 0.5);
  const edgeAbove = aboveWaterM + evaluateShoreEdgeHeightWarp(edgeBreak, slopeTan);
  return (1 - smoothstepNumber(0, reachH, edgeAbove)) * smoothstepNumber(-0.12, 0, aboveWaterM) * clampNumber(waterGuard) * SHORE_LAND_WET_DARKEN;
}

/**
 * Multiplier for dark wet-sediment coverage at signed terrain height relative to the water surface.
 * Full at/above the meniscus, smoothly approaching SHORE_SUBMERGED_WET_FADE.floor once the bed is
 * more than ~0.55 m submerged. Positive `aboveWaterM` always returns 1.
 */
export function evaluateShoreSubmergedWetness(aboveWaterM: number, tuning = SHORE_SUBMERGED_WET_FADE): number {
  const depthM = Math.max(0, -aboveWaterM);
  const submerged = smoothstepNumber(tuning.fullUntilDepthM, tuning.floorAfterDepthM, depthM);
  return tuning.floor + (1 - tuning.floor) * (1 - submerged);
}

/** Shallow-shelf factor for the pale-sand share (1 at the meniscus, sandFloor on deeper bed). */
export function evaluateShoreSubmergedSandShelf(aboveWaterM: number, tuning = SHORE_SUBMERGED_SEDIMENT): number {
  const depthM = Math.max(0, -aboveWaterM);
  const faded = smoothstepNumber(tuning.sandFullUntilDepthM, tuning.sandFadeEndDepthM, depthM);
  return 1 - (1 - tuning.sandFloor) * faded;
}

/** Pale-sand share of the original wet-edge coverage. On land wet + sand still sums to 1. */
export function evaluateShoreSubmergedSandShare(aboveWaterM: number, tuning = SHORE_SUBMERGED_WET_FADE): number {
  return (1 - evaluateShoreSubmergedWetness(aboveWaterM, tuning)) * evaluateShoreSubmergedSandShelf(aboveWaterM);
}

/** Residual earthy share once dark wetness and pale shallow sand have their part of the bed. */
export function evaluateShoreSubmergedEarthShare(aboveWaterM: number, tuning = SHORE_SUBMERGED_WET_FADE): number {
  return Math.max(0, 1 - evaluateShoreSubmergedWetness(aboveWaterM, tuning) - evaluateShoreSubmergedSandShare(aboveWaterM, tuning));
}

export interface MeadowMosaic { dry: number; lush: number; moss: number; flower: number; soil: number }

/**
 * Numeric mirror of the meadow mosaic families. `mosaic01` is the new ~95 m octave, `macro55`/`macro18`/`small01`
 * the existing fields, `moist01` the hollow/north/damp bias that tilts patches towards lush clover and moss.
 * The four quadrant families are mutually exclusive; soil spots only appear in the neutral middle band.
 */
export function evaluateMeadowMosaic(mosaic01: number, macro55: number, macro18: number, small01: number, moist01 = 0): MeadowMosaic {
  const rag = (macro18 - 0.5) * MEADOW_MOSAIC_RAG_MACRO + (small01 - 0.5) * MEADOW_MOSAIC_RAG_SMALL;
  const a = mosaic01 + rag;
  const b = macro55 + rag * 0.6 - clampNumber(moist01) * MEADOW_MOSAIC_MOIST_BIAS;
  const hiA = smoothstepNumber(MEADOW_MOSAIC_HI, MEADOW_MOSAIC_HI + MEADOW_MOSAIC_EDGE, a);
  const loA = 1 - smoothstepNumber(MEADOW_MOSAIC_LO - MEADOW_MOSAIC_EDGE, MEADOW_MOSAIC_LO, a);
  const hiB = smoothstepNumber(MEADOW_MOSAIC_SPLIT - MEADOW_MOSAIC_EDGE * 0.5, MEADOW_MOSAIC_SPLIT + MEADOW_MOSAIC_EDGE * 0.5, b);
  const soilSignal = macro18 * 0.6 + small01 * 0.4;
  return {
    dry: hiA * hiB,
    flower: hiA * (1 - hiB),
    lush: loA * (1 - hiB),
    moss: loA * hiB,
    soil: smoothstepNumber(MEADOW_SOIL_SPOT_START, MEADOW_SOIL_SPOT_END, soilSignal) * (1 - hiA) * (1 - loA),
  };
}

/** Distance window of the mosaic colour families: off under grass instances, gone before the far macro map dominates. */
export function evaluateMeadowTintFade(distanceM: number): number {
  return smoothstepNumber(MEADOW_TINT_NEAR_START, MEADOW_TINT_NEAR_END, distanceM)
    * (1 - smoothstepNumber(MEADOW_TINT_FAR_START, MEADOW_TINT_FAR_END, distanceM));
}

/** Per-wave distance fade: zero under 12 m (micro normals), each octave gone before it can alias. */
export function evaluateMeadowReliefFade(distanceM: number, fadeEndM: number): number {
  return smoothstepNumber(MEADOW_RELIEF_NEAR_START, MEADOW_RELIEF_NEAR_END, distanceM)
    * (1 - smoothstepNumber(fadeEndM * 0.55, fadeEndM, distanceM));
}

/** Analytic height of the meadow undulation (m) for fixed phase/amplitude noise; mirrors the shader's waves. */
export function evaluateMeadowReliefHeight(x: number, z: number, macro55 = 0.5, mosaic01 = 0.5): number {
  const phaseNoise = macro55 * MEADOW_RELIEF_PHASE_MACRO + mosaic01 * MEADOW_RELIEF_PHASE_MOSAIC;
  const amp = 0.45 + clampNumber(mosaic01) * 1.1;
  let h = 0;
  for (const w of MEADOW_RELIEF_WAVES) {
    const k = (2 * Math.PI) / w.wavelengthM;
    h += w.amplitudeM * amp * Math.sin(k * (w.dir[0] * x + w.dir[1] * z) + w.phase + phaseNoise);
  }
  return h;
}

/** Analytic d(height)/d(x,z) of evaluateMeadowReliefHeight with the shader's per-wave distance fades applied. */
export function evaluateMeadowReliefGradient(x: number, z: number, macro55 = 0.5, mosaic01 = 0.5, distanceM = 100): [number, number] {
  const phaseNoise = macro55 * MEADOW_RELIEF_PHASE_MACRO + mosaic01 * MEADOW_RELIEF_PHASE_MOSAIC;
  const amp = 0.45 + clampNumber(mosaic01) * 1.1;
  let gx = 0, gz = 0;
  for (const w of MEADOW_RELIEF_WAVES) {
    const k = (2 * Math.PI) / w.wavelengthM;
    const c = w.amplitudeM * amp * k * Math.cos(k * (w.dir[0] * x + w.dir[1] * z) + w.phase + phaseNoise)
      * evaluateMeadowReliefFade(distanceM, w.fadeEndM);
    gx += c * w.dir[0];
    gz += c * w.dir[1];
  }
  return [gx, gz];
}

export interface MountainTintInputs {
  /** dot(normal.xz, sunDir.xz normalised): + sun-facing, - shaded. */
  aspect: number;
  /** Macro sky/cavity AO (macro_color_ao alpha). */
  macroAo: number;
  /** 0 = meadow, 1 = exposed rock (cliff mask). */
  rock: number;
  distanceM: number;
  lichen?: number;
  ochre?: number;
}

/** Numeric mirror of the distant mountain colour multiplier (linear RGB). Identity in close/mid views. */
export function evaluateMountainTint(i: MountainTintInputs): [number, number, number] {
  const far = smoothstepNumber(MOUNTAIN_TINT_DIST_START, MOUNTAIN_TINT_DIST_END, i.distanceM);
  const rock = clampNumber(i.rock);
  const aspectT = clampNumber(i.aspect * MOUNTAIN_ASPECT_GAIN, -1, 1) * 0.5 + 0.5;
  const aspectAmt = far * (MOUNTAIN_VEG_ASPECT_SHARE + (1 - MOUNTAIN_VEG_ASPECT_SHARE) * rock);
  const ridge = smoothstepNumber(MOUNTAIN_RIDGE_AO_START, MOUNTAIN_RIDGE_AO_END, i.macroAo) * far * rock;
  const gully = (1 - smoothstepNumber(MOUNTAIN_GULLY_AO_END, MOUNTAIN_GULLY_AO_START, i.macroAo)) * far * (0.4 + 0.6 * rock);
  const lichen = clampNumber(i.lichen ?? 0) * far * rock;
  const ochre = clampNumber(i.ochre ?? 0) * far * rock;
  const t = MOUNTAIN_TINTS;
  return [0, 1, 2].map((c) => {
    const aspect = t.shadeCool[c] + (t.sunWarm[c] - t.shadeCool[c]) * aspectT;
    return (1 + (aspect - 1) * aspectAmt) * (1 + (t.ridge[c] - 1) * ridge) * (1 + (t.gully[c] - 1) * gully)
      * (1 + (t.lichen[c] - 1) * lichen) * (1 + (t.ochre[c] - 1) * ochre);
  }) as [number, number, number];
}

/**
 * Pale limestone scree fans at the foot of distant rock: needs a nearby macro rock hint, moderate slope,
 * little own exposure (not the cliff itself) and is concentrated in AO gullies. Far-only (farLod).
 */
export function evaluateFarScreeFan(slope01: number, geologicalRock: number, farRockHint: number, macroAo: number, farLod: number, breakup01 = 1): number {
  const gully = 1 - smoothstepNumber(MOUNTAIN_GULLY_AO_END, MOUNTAIN_GULLY_AO_START, macroAo);
  // Scree is a moderate-slope deposit, not a coating: the upper slope cutoff also protects
  // coarse-LOD curtain faces whose interpolated vertex normals under-report their true steepness.
  const depositSlope = smoothstepNumber(0.04, 0.10, slope01) * (1 - smoothstepNumber(0.18, 0.28, slope01));
  return clampNumber(farLod) * smoothstepNumber(0.08, 0.30, farRockHint) * (1 - smoothstepNumber(0.15, 0.6, geologicalRock))
    * depositSlope * (0.55 + 0.45 * gully) * clampNumber(breakup01) * FAR_SCREE_MAX;
}

export interface RockProjectionWeights { x: number; y: number; z: number }

/**
 * Numeric mirror of the biplanar slope-aware rock projection. The wall X/Z split keeps the existing
 * dominant-axis blend; the top share rises as the face flattens (beyond ~120-260 m). Only the two strongest
 * projections are sampled (same fetches as the old X/Z pair); subtracting the weakest weight keeps the
 * colour continuous when a slot switches projection.
 */
export function evaluateRockProjectionWeights(
  nx: number,
  ny: number,
  nz: number,
  axisNoise01 = 0.5,
  topNoise01 = 0.5,
  distanceM = 10000,
): RockProjectionWeights {
  const wx = smoothstepNumber(-0.12, 0.12, Math.abs(nx) - Math.abs(nz) + (axisNoise01 - 0.5) * 0.075);
  const top = smoothstepNumber(ROCK_TOP_PROJECTION_NY_START, ROCK_TOP_PROJECTION_NY_END,
    Math.abs(ny) + (topNoise01 - 0.5) * ROCK_TOP_PROJECTION_JITTER)
    * smoothstepNumber(ROCK_TOP_PROJECTION_DIST_START, ROCK_TOP_PROJECTION_DIST_END, distanceM);
  const ax = wx * (1 - top);
  const az = (1 - wx) * (1 - top);
  const minW = Math.min(ax, az, top);
  const aTop = ax <= top && ax <= az ? 1 : 0;
  const bTop = (1 - aTop) * (az <= top ? 1 : 0);
  const wA = (aTop ? top : ax) - minW;
  const wB = (bTop ? top : az) - minW;
  const sum = Math.max(wA + wB, 0.0001);
  return {
    x: aTop ? 0 : wA / sum,
    y: ((aTop ? wA : 0) + (bTop ? wB : 0)) / sum,
    z: bTop ? 0 : wB / sum,
  };
}

function configureArrayTexture(tex: DataArrayTexture, colorSpace: typeof SRGBColorSpace | typeof LinearSRGBColorSpace): DataArrayTexture {
  tex.colorSpace = colorSpace;
  tex.format = RGBAFormat;
  tex.type = UnsignedByteType;
  tex.wrapS = RepeatWrapping;
  tex.wrapT = RepeatWrapping;
  tex.minFilter = LinearMipmapLinearFilter;
  tex.magFilter = LinearFilter;
  tex.generateMipmaps = true;
  tex.anisotropy = 4;
  tex.flipY = false;
  tex.needsUpdate = true;
  return tex;
}

function makeFallbackArray(rgba: [number, number, number, number], colorSpace: typeof SRGBColorSpace | typeof LinearSRGBColorSpace): DataArrayTexture {
  const buf = new Uint8Array(LAYER_COUNT * 4);
  for (let i = 0; i < LAYER_COUNT; i++) buf.set(rgba, i * 4);
  return configureArrayTexture(new DataArrayTexture(buf, 1, 1, LAYER_COUNT), colorSpace);
}

function makeFallback2D(rgba: [number, number, number, number], colorSpace: typeof SRGBColorSpace | typeof LinearSRGBColorSpace): DataTexture {
  const tex = new DataTexture(new Uint8Array(rgba), 1, 1, RGBAFormat, UnsignedByteType);
  tex.colorSpace = colorSpace;
  tex.wrapS = ClampToEdgeWrapping;
  tex.wrapT = ClampToEdgeWrapping;
  tex.minFilter = LinearFilter;
  tex.magFilter = LinearFilter;
  tex.flipY = false;
  tex.premultiplyAlpha = false;
  tex.needsUpdate = true;
  return tex;
}

let albedoArray = makeFallbackArray([112, 118, 72, 255], SRGBColorSpace);
let normalArray = makeFallbackArray([128, 128, 255, 255], LinearSRGBColorSpace);
let orhArray = makeFallbackArray([255, 224, 128, 255], LinearSRGBColorSpace);

let macroColorAoTex: Texture = makeFallback2D([112, 118, 72, 255], SRGBColorSpace);
let macroWeightsATex: Texture = makeFallback2D([255, 0, 0, 0], LinearSRGBColorSpace);
let macroWeightsBTex: Texture = makeFallback2D([0, 0, 0, 0], LinearSRGBColorSpace);

const layerTileM = [...DEFAULT_TILE_M];
let groundTexturesPromise: Promise<void> | null = null;

async function fetchBlobWithSignal(url: URL, signal: AbortSignal): Promise<Blob> {
  const res = await fetch(url, { signal });
  if (!res.ok) throw new Error(`${url.pathname}: HTTP ${res.status}`);
  return res.blob();
}

async function decodeLayerIntoSlice(
  url: URL,
  size: number,
  dst: Uint8Array,
  sliceIndex: number,
  gl: WebGL2RenderingContext | null,
  ctx2d: CanvasRenderingContext2D | null,
  glTex: WebGLTexture | null,
  glFbo: WebGLFramebuffer | null,
  signal: AbortSignal,
): Promise<void> {
  const blob = await fetchBlobWithSignal(url, signal);
  const bmp = await createImageBitmap(blob, {
    resizeWidth: size,
    resizeHeight: size,
    resizeQuality: "high",
    premultiplyAlpha: "none",
    colorSpaceConversion: "none",
  });
  const stride = size * size * 4;
  const view = dst.subarray(sliceIndex * stride, (sliceIndex + 1) * stride);
  try {
    if (gl && glTex && glFbo) {
      gl.bindTexture(gl.TEXTURE_2D, glTex);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, 0);
      gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, size, size, 0, gl.RGBA, gl.UNSIGNED_BYTE, bmp);
      gl.bindFramebuffer(gl.FRAMEBUFFER, glFbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, glTex, 0);
      gl.readPixels(0, 0, size, size, gl.RGBA, gl.UNSIGNED_BYTE, view);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      return;
    }
    if (ctx2d) {
      ctx2d.clearRect(0, 0, size, size);
      ctx2d.drawImage(bmp, 0, 0, size, size);
      view.set(ctx2d.getImageData(0, 0, size, size).data);
    }
  } finally {
    bmp.close?.();
  }
}

async function loadMacroBitmapTexture(
  file: string,
  colorSpace: typeof SRGBColorSpace | typeof LinearSRGBColorSpace,
  signal: AbortSignal,
): Promise<Texture> {
  const url = new URL(`./ground/${file}`, window.location.href);
  const blob = await fetchBlobWithSignal(url, signal);
  const bmp = await createImageBitmap(blob, {
    premultiplyAlpha: "none",
    colorSpaceConversion: "none",
  });
  const tex = new Texture(bmp);
  tex.colorSpace = colorSpace;
  tex.wrapS = ClampToEdgeWrapping;
  tex.wrapT = ClampToEdgeWrapping;
  tex.minFilter = LinearMipmapLinearFilter;
  tex.magFilter = LinearFilter;
  tex.generateMipmaps = true;
  tex.anisotropy = 4;
  tex.flipY = false;
  tex.premultiplyAlpha = false;
  tex.needsUpdate = true;
  return tex;
}

/**
 * Loads the 9 1k PBR ground layers into 3 GPU DataArrayTextures plus the 3 world MacroMap textures.
 * Must be awaited before constructing `terrainMaterial()` when running in the browser; resolves immediately in Node tests.
 */
export function waitForGroundTextures(timeoutMs = 8000): Promise<void> {
  if (groundTexturesPromise) return groundTexturesPromise;
  if (typeof window === "undefined" || typeof document === "undefined" || typeof fetch !== "function" || typeof createImageBitmap !== "function") {
    groundTexturesPromise = Promise.resolve();
    return groundTexturesPromise;
  }

  groundTexturesPromise = (async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const canvas = document.createElement("canvas");
    canvas.width = ARRAY_RESOLUTION;
    canvas.height = ARRAY_RESOLUTION;
    const gl = canvas.getContext("webgl2");
    const glTex = gl?.createTexture() ?? null;
    const glFbo = gl?.createFramebuffer() ?? null;
    const ctx2d = gl ? null : canvas.getContext("2d", { willReadFrequently: true });

    try {
      const manifestRes = await fetch(new URL("./ground/manifest.json", window.location.href), { signal: controller.signal });
      if (manifestRes.ok) {
        const manifest = (await manifestRes.json()) as GroundManifest;
        for (let i = 0; i < LAYER_COUNT; i++) {
          const entry = manifest.textures?.[LAYER_NAMES[i]];
          if (entry && Number.isFinite(entry.tile_m) && entry.tile_m > 0) layerTileM[i] = entry.tile_m;
        }
      }

      const sliceBytes = ARRAY_RESOLUTION * ARRAY_RESOLUTION * 4;
      const albedoBuf = new Uint8Array(sliceBytes * LAYER_COUNT);
      const normalBuf = new Uint8Array(sliceBytes * LAYER_COUNT);
      const orhBuf = new Uint8Array(sliceBytes * LAYER_COUNT);

      await Promise.all([
        (async () => {
          for (let i = 0; i < LAYER_COUNT; i++) {
            const name = LAYER_NAMES[i];
            const aUrl = new URL(`./ground/1k/${name}_albedo.webp`, window.location.href);
            const nUrl = new URL(`./ground/1k/${name}_normal.webp`, window.location.href);
            const oUrl = new URL(`./ground/1k/${name}_orh.webp`, window.location.href);
            await Promise.all([
              decodeLayerIntoSlice(aUrl, ARRAY_RESOLUTION, albedoBuf, i, gl, ctx2d, glTex, glFbo, controller.signal),
              decodeLayerIntoSlice(nUrl, ARRAY_RESOLUTION, normalBuf, i, gl, ctx2d, glTex, glFbo, controller.signal),
              decodeLayerIntoSlice(oUrl, ARRAY_RESOLUTION, orhBuf, i, gl, ctx2d, glTex, glFbo, controller.signal),
            ]);
          }
        })(),
        (async () => {
          const [mColorAo, mWA, mWB] = await Promise.all([
            loadMacroBitmapTexture("macro_color_ao.webp", SRGBColorSpace, controller.signal),
            loadMacroBitmapTexture("macro_weights_a.webp", LinearSRGBColorSpace, controller.signal),
            loadMacroBitmapTexture("macro_weights_b.webp", LinearSRGBColorSpace, controller.signal),
          ]);
          macroColorAoTex.dispose();
          macroWeightsATex.dispose();
          macroWeightsBTex.dispose();
          macroColorAoTex = mColorAo;
          macroWeightsATex = mWA;
          macroWeightsBTex = mWB;
        })(),
      ]);

      albedoArray.dispose();
      normalArray.dispose();
      orhArray.dispose();
      albedoArray = configureArrayTexture(new DataArrayTexture(albedoBuf, ARRAY_RESOLUTION, ARRAY_RESOLUTION, LAYER_COUNT), SRGBColorSpace);
      normalArray = configureArrayTexture(new DataArrayTexture(normalBuf, ARRAY_RESOLUTION, ARRAY_RESOLUTION, LAYER_COUNT), LinearSRGBColorSpace);
      orhArray = configureArrayTexture(new DataArrayTexture(orhBuf, ARRAY_RESOLUTION, ARRAY_RESOLUTION, LAYER_COUNT), LinearSRGBColorSpace);
    } catch {
      // Fallback 1x1x9 textures stay valid if ground textures are missing or aborted.
    } finally {
      clearTimeout(timer);
      if (gl && glFbo) gl.deleteFramebuffer(glFbo);
      if (gl && glTex) gl.deleteTexture(glTex);
    }
  })();

  return groundTexturesPromise;
}

export interface TerrainMaterialOptions {
  /** Default true; false removes the submerged wet-sand fade node completely for QA A/B captures. */
  shoreSubmergedFade?: boolean;
}

export function terrainMaterial(surface?: SurfaceData, contacts?: TerrainContactMap, options: TerrainMaterialOptions = {}) {
  const material = new MeshPhysicalNodeMaterial({ roughness: 0.94, envMapIntensity: 0.55 });
  const qaParams = typeof window === "undefined" ? null : new URLSearchParams(window.location.search);
  // Targeted P0 artefact isolation only: `?nofarscree` removes the shader-painted distant
  // limestone-fan overlay while leaving authored scree_pile assets and near scree bands intact.
  const farScreeEnabled = !qaParams?.has("nofarscree");
  // Additional narrow P0 isolators: near cliff is the noise-broken chalk exposure; near scree is
  // the soil/gravel slope band. They are separate because the F4 smear survives asset removal.
  const nearCliffEnabled = !qaParams?.has("nonearcliff");
  const nearScreeEnabled = !qaParams?.has("nonearscree");
  const p = positionWorld;
  const planar = p.xz;
  const field = surface?.sample(planar);
  const geomNormal = normalWorldGeometry.normalize();
  let smoothNormal: Node<"vec3"> = geomNormal;
  let terrainTan: Node<"float"> = float(0);
  let hollow: Node<"float"> = float(0);
  let terrainRelief: Node<"float"> = float(0);
  let damp: Node<"float"> = float(0);
  let shoreDampMul: Node<"float"> = float(1);

  let surfaceBorder: Node<"float"> = float(0);

  if (surface && field) {
    // One-cell (4 m grid) forward differences against the centre sample: 2 fetches instead of 4 central ones.
    const dx = surface.sample(planar.add(vec2(4, 0))).r.sub(field.r).mul(0.25);
    const dz = surface.sample(planar.add(vec2(0, 4))).r.sub(field.r).mul(0.25);
    const uv = planar.sub(surface.origin).div(surface.size);
    surfaceBorder = smoothstep(0, 0.02, uv.x)
      .mul(smoothstep(0, 0.02, uv.y))
      .mul(smoothstep(0, 0.02, uv.x.oneMinus()))
      .mul(smoothstep(0, 0.02, uv.y.oneMinus()));
    terrainTan = dx.abs().max(dz.abs()).mul(0.96).add(dx.abs().min(dz.abs()).mul(0.40)).min(SHORE_EDGE_MAX_TAN);
    smoothNormal = mix(geomNormal, vec3(dx.negate(), 1, dz.negate()).normalize(), smoothstep(40, 100, field.b).oneMinus().mul(surfaceBorder));
    const neighbours = surface.sample(planar.add(vec2(14, 0))).r
      .add(surface.sample(planar.sub(vec2(14, 0))).r)
      .add(surface.sample(planar.add(vec2(0, 14))).r)
      .add(surface.sample(planar.sub(vec2(0, 14))).r)
      .mul(0.25);
    const signedRelief = neighbours.sub(field.r);
    terrainRelief = signedRelief.clamp(-3.5, 3.5).mul(surfaceBorder);
    hollow = smoothstep(0.15, 1.7, signedRelief).mul(surfaceBorder);
  }

  const macroUv = planar.sub(vec2(MACRO_MIN, MACRO_MIN)).div(MACRO_SIZE).clamp(0, 1);
  const macroColorAo = texture(macroColorAoTex, macroUv);
  const macroWA = texture(macroWeightsATex, macroUv);
  const macroWB = texture(macroWeightsBTex, macroUv);

  let contactOcclusion: Node<"float"> = float(0);
  if (contacts) {
    const contactUv = planar.sub(vec2(contacts.minX, contacts.minZ)).div(vec2(contacts.sizeX, contacts.sizeZ));
    const contactBounds = smoothstep(0.0, 0.015, contactUv.x)
      .mul(smoothstep(0.0, 0.015, contactUv.y))
      .mul(smoothstep(0.0, 0.015, contactUv.x.oneMinus()))
      .mul(smoothstep(0.0, 0.015, contactUv.y.oneMinus()));
    contactOcclusion = texture(contacts.texture, contactUv).r.mul(contactBounds);
  }

  const dist = p.sub(cameraPosition).length();
  const microAoFade = smoothstep(18, 95, dist).oneMinus();
  const microNormalFade = smoothstep(8, 42, dist).oneMinus();
  const closeTileFade = smoothstep(12.0, 48.0, dist);
  const cliffNormalFade = smoothstep(80, 1800, dist).oneMinus().mul(0.45).add(0.55);

  // Lean 4-noise budget (3 planar + 1 cliff strata, matching p2-r14 ALU) with pure-trig domain warp (+-48 m):
  // breaks smooth velvet hills into sweeping 140m/55m/18m islands without circular polka-dots or extra noise cost.
  const warpX = sin(planar.y.mul(0.0083).add(planar.x.mul(0.0031)).add(1.2)).mul(32.0)
    .add(cos(planar.x.mul(0.0157).sub(planar.y.mul(0.0119))).mul(16.0));
  const warpZ = cos(planar.x.mul(0.0079).sub(planar.y.mul(0.0037)).add(2.4)).mul(32.0)
    .add(sin(planar.y.mul(0.0149).add(planar.x.mul(0.0127))).mul(16.0));
  const warpedMacro = planar.add(vec2(warpX, warpZ));

  const sweepA = sin(warpedMacro.x.mul(0.0074).add(warpedMacro.y.mul(0.0049)).add(0.8)).mul(0.5).add(0.5);
  const sweepB = cos(warpedMacro.x.mul(0.0043).sub(warpedMacro.y.mul(0.0081)).add(2.1)).mul(0.5).add(0.5);
  const macro140 = sweepA.mul(0.55).add(sweepB.mul(0.45));
  const macro55 = mx_noise_float(warpedMacro.mul(0.0165).add(vec2(-41.0, 67.0))).mul(0.5).add(0.5);
  const macro18 = mx_noise_float(warpedMacro.mul(0.054).add(vec2(-29.0, 83.0))).mul(0.5).add(0.5);
  const earthWaveA = sin(warpedMacro.x.mul(0.021).sub(warpedMacro.y.mul(0.015)).add(3.7)).mul(0.5).add(0.5);
  const earthWaveB = cos(warpedMacro.x.mul(0.013).add(warpedMacro.y.mul(0.024)).add(1.1)).mul(0.5).add(0.5);
  const earthField = earthWaveA.mul(0.42).add(earthWaveB.mul(0.30)).add(macro18.mul(0.28));
  const smallNoise = mx_noise_float(planar.mul(0.14).add(vec2(-19.0, 58.0))).mul(0.5).add(0.5);
  const antiMix = macro55.mul(0.28).add(0.34);
  const coveV1 = sin(planar.x.sub(560).mul(0.009).add(planar.y.sub(1520).mul(0.005)).add(1.57)).mul(0.5).add(0.5);
  const coveV2 = cos(planar.x.sub(560).mul(0.007).sub(planar.y.sub(1520).mul(0.008))).mul(0.5).add(0.5);
  const coveShape = coveV1.mul(0.55).add(coveV2.mul(0.45));
  if (surface && field) {
    damp = smoothstep(2, 24, p.y.sub(field.g).add(macro55.sub(0.5).mul(10.0)).add(macro18.sub(0.5).mul(4.0)))
      .oneMinus()
      .mul(smoothstep(14, 95, field.b).oneMinus())
      .mul(surfaceBorder);
  }

  // Gently warped, 37-deg rotated non-integer-ratio macro UV (~11.3 m on 3 m grass) so close tiles vanish over 12..48 m
  const uvBWarp = vec2(
    sin(planar.y.mul(0.031).add(planar.x.mul(0.017)).add(0.9)),
    cos(planar.x.mul(0.029).sub(planar.y.mul(0.019)).add(2.1)),
  ).mul(3.6);
  const uvBWarped = planar.add(uvBWarp);
  const uvBBase = vec2(
    uvBWarped.x.mul(0.7986).add(uvBWarped.y.mul(0.6018)),
    uvBWarped.y.mul(0.7986).sub(uvBWarped.x.mul(0.6018)),
  ).add(vec2(17.3, 9.2));

  const samplePlanar = (layerIndex: number, mode: "single" | "dual" | "aerial") => {
    const idx = int(layerIndex);
    const invTile = 1 / layerTileM[layerIndex];
    const uvA = planar.mul(invTile);
    const aAlb = texture(albedoArray, uvA).depth(idx).rgb;
    const aNrm = texture(normalArray, uvA).depth(idx).xy.mul(2).sub(1);
    const aOrh = texture(orhArray, uvA).depth(idx).rgb;
    if (mode === "single") return { albedo: aAlb, reliefXZ: aNrm, orh: aOrh, macroGrain: float(0.5) };

    const uvB = uvBBase.mul(invTile / 3.77);
    const bAlb = texture(albedoArray, uvB).depth(idx).rgb;
    const bMix = mix(antiMix, float(1.0), closeTileFade);
    const closeAlb = mix(aAlb, bAlb, bMix);
    if (mode === "dual") return { albedo: closeAlb, reliefXZ: aNrm, orh: aOrh, macroGrain: float(0.5) };

    // Domain-warped 36m organic soil clump grain for dappled ref_09 hills across mid/aerial distances
    const uvM = warpedMacro.mul(1 / 36.0);
    const mSoilAlb = texture(albedoArray, uvM).depth(int(2)).rgb;
    const mLuma = mSoilAlb.r.mul(0.40).add(mSoilAlb.g.mul(0.40)).add(mSoilAlb.b.mul(0.20));
    const mContrast = smoothstep(0.18, 0.70, mLuma);
    return {
      albedo: closeAlb,
      reliefXZ: aNrm,
      orh: aOrh,
      macroGrain: mContrast,
    };
  };

  // Helper: calm Rec.709 desaturation in linear RGB (keeps olive greens within STYLE.md & ref_09/12/13/14)
  const lumaWeights = vec3(0.2126, 0.7152, 0.0722);
  const desatLinear = (rgb: Node<"vec3">, amount: number) => {
    const l = dot(rgb, lumaWeights);
    return mix(rgb, vec3(l, l, l), float(amount));
  };

  // Coherent organic meadow shading (softened close-up stipple, rolling ref_09 hill variation)
  const clumpDetail = smoothstep(0.20, 0.80, macro18.mul(0.74).add(smallNoise.mul(0.26)));
  const turfShade = clumpDetail.mul(0.16).add(macro55.mul(0.10)).add(0.86);
  const lGrassRaw = samplePlanar(0, "aerial");
  const macroGrainField = mix(float(0.5), lGrassRaw.macroGrain, smoothstep(14, 72, dist));
  const meadowMottle = mix(vec3(0.78, 0.81, 0.77), vec3(1.22, 1.20, 1.12), macroGrainField);

  // Warm sunlit olive grass_green (#696F44, Hue ~76-84 deg across sun & shade, calm S <= 0.40)
  const meadowPatchSignal = macro18.mul(0.65).add(macro55.mul(0.35));
  const closeMeadowTint = mix(vec3(0.92, 0.97, 0.84), vec3(1.09, 1.05, 0.93), meadowPatchSignal);
  const closeMeadowFade = smoothstep(8, 90, dist).oneMinus().mul(0.82);
  const closeMeadowVariation = mix(vec3(1, 1, 1), closeMeadowTint, closeMeadowFade);
  const grassBalanced = desatLinear(lGrassRaw.albedo.mul(vec3(0.96, 1.10, 0.82)), 0.18);
  const lGrass = { ...lGrassRaw, albedo: grassBalanced.mul(turfShade).mul(meadowMottle).mul(closeMeadowVariation) };

  // Warm sunlit golden-straw dry-grass sweeps (harmonious with olive grass, no chalky grey washout)
  const lDryRaw = samplePlanar(1, "dual");
  const dryBalanced = desatLinear(lDryRaw.albedo.mul(vec3(1.16, 1.20, 1.16)), 0.25).mul(1.28);
  const lDry = { ...lDryRaw, albedo: dryBalanced.mul(turfShade).mul(meadowMottle).mul(closeMeadowVariation) };

  // Exposed warm earthy soil (#665548) connecting vegetation cushions & slope shoulders
  const lSoilRaw = samplePlanar(2, "single");
  const lSoil = { ...lSoilRaw, albedo: desatLinear(lSoilRaw.albedo.mul(vec3(0.82, 0.80, 0.82)), 0.14) };

  // Matte warm coastal sand with multi-scale pebble/drift variation and softened ripple relief
  const lSandRaw = samplePlanar(3, "dual");
  const lGravelRaw = samplePlanar(5, "single");
  const trailPebbleMix = smoothstep(0.24, 0.80, macro18.mul(0.50).add(smallNoise.mul(0.50))).mul(0.45).add(0.25);
  const lGravel = {
    ...lGravelRaw,
    albedo: mix(
      lSoilRaw.albedo.mul(vec3(0.86, 0.82, 0.78)),
      lGravelRaw.albedo.mul(vec3(0.56, 0.54, 0.50)),
      trailPebbleMix,
    ),
  };
  const sandPebble = smoothstep(0.22, 0.80, smallNoise.mul(0.52).add(macro18.mul(0.48))).mul(0.52).add(0.16);
  const sandDrift = smoothstep(0.26, 0.78, macro55.mul(0.50).add(macro18.mul(0.50))).mul(0.32);
  const sandTone = macro55.mul(0.12).add(macro18.mul(0.12)).add(smallNoise.mul(0.08)).add(0.84);
  const sandBase = mix(lSandRaw.albedo.mul(vec3(0.95, 0.89, 0.76)), lGravelRaw.albedo.mul(vec3(0.79, 0.74, 0.63)), sandPebble);
  const lSand = {
    ...lSandRaw,
    albedo: mix(sandBase, lSoil.albedo.mul(vec3(1.18, 1.12, 1.00)), sandDrift).mul(sandTone),
    reliefXZ: mix(lSandRaw.reliefXZ.mul(0.24), lGravelRaw.reliefXZ.mul(0.42), sandPebble.mul(0.70)),
  };
  const lSandWetRaw = samplePlanar(4, "single");
  const lSandWet = {
    ...lSandWetRaw,
    albedo: lSandWetRaw.albedo.mul(vec3(0.46, 0.41, 0.34)),
    reliefXZ: lSandWetRaw.reliefXZ.mul(0.32),
  };
  // Dual-tiled warm shadowed olive-moss (eliminates 2 m checkerboard grid & cold pine-green blotches)
  const lMossRaw = samplePlanar(8, "dual");
  const mossBalanced = desatLinear(lMossRaw.albedo.mul(vec3(1.18, 1.06, 0.82)), 0.20).mul(1.22);
  const lMoss = { ...lMossRaw, albedo: mossBalanced.mul(meadowMottle).mul(closeMeadowVariation) };

  // Continuous dominant-axis wall projection with a noise-broken transition. The wider blend avoids
  // knife-edge axis flips on diagonal spurs, while pure X/Z faces still keep their correct projection.
  const geomSlope = geomNormal.y.abs().oneMinus();
  const hAx = abs(geomNormal.x);
  const hAz = abs(geomNormal.z);
  const axisBias = hAx.sub(hAz).add(macro18.sub(0.5).mul(0.075));
  const wx = smoothstep(-0.12, 0.12, axisBias);
  const wz = wx.oneMinus();
  // Biplanar slope-aware reweighting (see evaluateRockProjectionWeights): moderate far slopes take the
  // top projection instead of fall-line-stretched wall texels. Slot A holds X or top, slot B Z or top.
  const rockTop = smoothstep(ROCK_TOP_PROJECTION_NY_START, ROCK_TOP_PROJECTION_NY_END,
    geomNormal.y.abs().add(macro55.sub(0.5).mul(ROCK_TOP_PROJECTION_JITTER)))
    .mul(smoothstep(ROCK_TOP_PROJECTION_DIST_START, ROCK_TOP_PROJECTION_DIST_END, dist));
  const rockAx = wx.mul(rockTop.oneMinus());
  const rockAz = wz.mul(rockTop.oneMinus());
  const rockMin = rockAx.min(rockAz).min(rockTop);
  const rockATop = float(rockAx.lessThanEqual(rockTop).and(rockAx.lessThanEqual(rockAz)));
  const rockBTop = rockATop.oneMinus().mul(float(rockAz.lessThanEqual(rockTop)));
  const rockWA0 = mix(rockAx, rockTop, rockATop).sub(rockMin);
  const rockWB0 = mix(rockAz, rockTop, rockBTop).sub(rockMin);
  const rockWSum = rockWA0.add(rockWB0).max(0.0001);
  const rockWA = rockWA0.div(rockWSum);
  const rockWB = rockWB0.div(rockWSum);

  // Reuse the existing organic noise fields as a domain warp: sediment bands bend around local
  // relief and changes in steepness instead of running as world-horizontal/vertical texture columns.
  const wallFoldNoise = macro55.mul(0.70).add(macro18.mul(0.30));
  const strataWarpForScale = (scaleM: number, warpScale: number) =>
    wallFoldNoise.sub(0.5).mul(scaleM * STRATA_FOLD_PER_TILE * warpScale)
      .add(terrainRelief.mul(STRATA_RELIEF_WEIGHT * warpScale))
      .add(geomSlope.mul(scaleM * STRATA_SLOPE_PER_TILE * warpScale));

  const sampleWallCliff = (layerIndex: number, scaleM: number, includeOrh: boolean, warpScale: number) => {
    const idx = int(layerIndex);
    const inv = 1 / scaleM;
    // The broad trig warp already present for the macro field supplies a very low-frequency
    // horizontal wander. A bounded height-sine adds only ~1.8% tile-scale horizontal phase shift, enough to keep
    // vertical cracks/columns from reading as perfectly straight world-axis stripes.
    const horizontalWarp = warpX.add(warpZ).mul(scaleM / 5600)
      .add(smallNoise.sub(0.5).mul(0.18 + Math.min(scaleM * 0.006, 0.30)))
      .add(sin(p.y.mul(0.31).add(macro55.mul(4.2))).mul(scaleM * 0.018));
    const verticalWarp = strataWarpForScale(scaleM, warpScale);
    const uvX = vec2(p.z.add(horizontalWarp).mul(inv), p.y.negate().add(verticalWarp).mul(inv));
    const uvZ = vec2(p.x.add(horizontalWarp).mul(inv), p.y.negate().add(verticalWarp).mul(inv));

    const uvY = vec2(p.x.add(horizontalWarp).mul(inv), p.z.sub(verticalWarp).mul(inv));
    // Plain samples: a quad straddling a far-only slot switch may pick a coarser mip for one quad (accepted).
    const uvA = mix(uvX, uvY, rockATop);
    const uvB = mix(uvZ, uvY, rockBTop);
    const alb = texture(albedoArray, uvA).depth(idx).rgb.mul(rockWA)
      .add(texture(albedoArray, uvB).depth(idx).rgb.mul(rockWB));

    const nA = texture(normalArray, uvA).depth(idx).xy.mul(2).sub(1);
    const nB = texture(normalArray, uvB).depth(idx).xy.mul(2).sub(1);
    const deltaWorld = mix(vec3(0, nA.y.negate(), nA.x), vec3(nA.x, 0, nA.y), rockATop).mul(rockWA)
      .add(mix(vec3(nB.x, nB.y.negate(), 0), vec3(nB.x, 0, nB.y), rockBTop).mul(rockWB));

    const orh = includeOrh
      ? texture(orhArray, uvA).depth(idx).rgb.mul(rockWA).add(texture(orhArray, uvB).depth(idx).rgb.mul(rockWB))
      : vec3(1, 0.84, 0.5);
    return { albedo: alb, deltaWorld, orh };
  };

  const cChalkFine = sampleWallCliff(6, 9.5, true, 0.45);
  const cStrataMacro = sampleWallCliff(7, 52.0, false, 0.85);

  // Genuine steep cliffs near; distant exposure is strictly slope-led (aligned with mountains-geo
  // escarpments & tablelands). Flat/gentle plateau caps stay lush green even at 500..700m+, while
  // steep walls expose bright white stratified chalk limestone.
  const farLod = smoothstep(70, 220, dist);
  const nearRockBreakup = cChalkFine.orh.b.sub(0.5).mul(0.085).add(smallNoise.sub(0.5).mul(0.042)).add(macro18.sub(0.5).mul(0.038));
  // Directional breakup (see evaluateNearCliffMask): noise can erode cliff edges everywhere, but
  // can add chalk only inside terrain that is already steep enough to be cliff. This removes the
  // speckled noise-created chalk fan on the 35-39 deg F4 scree corridor without flattening real cliffs.
  const positiveCliffGate = smoothstep(NEAR_CLIFF_SLOPE_START, NEAR_CLIFF_POSITIVE_GATE_END, geomSlope);
  const directedCliffBreakup = nearRockBreakup.max(0).mul(positiveCliffGate).mul(NEAR_CLIFF_POSITIVE_GAIN)
    .add(nearRockBreakup.min(0).mul(NEAR_CLIFF_NEGATIVE_GAIN));
  const nearCliffBase = smoothstep(NEAR_CLIFF_SLOPE_START, NEAR_CLIFF_SLOPE_END, geomSlope.add(directedCliffBreakup));
  const nearCliff = nearCliffEnabled ? nearCliffBase : float(0);
  const screeJitter = smallNoise.sub(0.5).mul(0.048).add(macro18.sub(0.5).mul(0.036));
  const screeBandBase = smoothstep(0.135, 0.245, geomSlope.add(screeJitter)).mul(nearCliffBase.oneMinus()).mul(farLod.oneMinus());
  const screeBand = nearScreeEnabled ? screeBandBase : float(0);
  const farRockHint = macroWB.b.add(macroWB.a).clamp(0, 1);
  const farRockJitter = macro18.sub(0.5).mul(FAR_ROCK_NOISE_JITTER).add(cChalkFine.orh.b.sub(0.5).mul(FAR_ROCK_GRAIN_JITTER));
  const organicRockHeight = p.y.add(macro55.sub(0.5).mul(FAR_ROCK_HEIGHT_JITTER_M));
  const slopeExposure = smoothstep(FAR_ROCK_SLOPE_START, FAR_ROCK_SLOPE_END, geomSlope.add(farRockJitter));
  const alpineSlopeExposure = smoothstep(FAR_ROCK_ALPINE_HEIGHT_START, FAR_ROCK_ALPINE_HEIGHT_END, organicRockHeight)
    .mul(smoothstep(FAR_ROCK_ALPINE_SLOPE_START, FAR_ROCK_ALPINE_SLOPE_END, geomSlope.add(farRockJitter.mul(0.5))));
  const geologicalRock = slopeExposure.max(alpineSlopeExposure);
  const macroRockModulation = farRockHint.mul(FAR_ROCK_MACRO_RANGE).add(FAR_ROCK_MACRO_BASE);
  const farCliff = geologicalRock.mul(macroRockModulation).clamp(0, 1);
  const cliffMask = mix(nearCliff, farCliff, farLod);
  const normal = mix(smoothNormal, geomNormal, cliffMask.mul(farLod.oneMinus())).normalize();
  const slope = normal.y.abs().oneMinus();
  const north = normal.z.negate().max(0);
  const greenCapMask = smoothstep(GREEN_CAP_HEIGHT_START, GREEN_CAP_HEIGHT_END, p.y)
    .mul(smoothstep(GREEN_CAP_SLOPE_FLAT, GREEN_CAP_SLOPE_MAX, geomSlope).oneMinus())
    .mul(cliffMask.oneMinus());

  // Rolling, sweeping multi-scale hill transitions (140m / 55m / 18m) inspired by ref_09_crescent_grass.jpg:
  // wide smoothsteps prevent sharp dark cow-spots while keeping warm sunlit olive, pale dry-grass & earthy soil reads.
  // Elevated plateau caps suppress excess dry-straw/soil washout so tablelands read lush green above white chalk walls.
  const ridgeExposure = smoothstep(0.03, 0.18, slope).mul(0.22).add(smoothstep(18, 96, p.y.sub(180)).mul(0.16))
    .mul(greenCapMask.mul(0.75).oneMinus());
  const drySignal = macro140.mul(0.45).add(macro55.mul(0.38)).add(macro18.mul(0.17))
    .add(ridgeExposure)
    .sub(hollow.mul(0.32))
    .sub(damp.mul(0.16))
    .sub(greenCapMask.mul(0.28));
  const dryIsland = smoothstep(0.14, 0.86, drySignal);

  const dampMod = damp.mul(macro18.mul(0.55).add(0.45));
  const mossSignal = macro140.oneMinus().mul(0.34)
    .add(earthField.oneMinus().mul(0.30))
    .add(macro18.oneMinus().mul(0.14))
    .add(hollow.mul(0.42))
    .add(north.mul(0.26))
    .add(dampMod.mul(0.22))
    .add(greenCapMask.mul(0.28))
    .sub(dryIsland.mul(0.32));
  const mossIsland = smoothstep(0.24, 0.90, mossSignal);

  const soilPatch = smoothstep(0.38, 0.88, earthField.mul(0.50).add(macro18.mul(0.32)).add(macroGrainField.mul(0.18)))
    .mul(greenCapMask.mul(0.65).oneMinus());
  const slopeSoil = smoothstep(0.085, 0.22, geomSlope).mul(0.30).mul(greenCapMask.mul(0.70).oneMinus());

  // Resolved midfield scree is a soil matrix with sparse clasts, not a solid pale gravel carpet.
  // Close range keeps the original detailed balance; by ~140 m the fan is softer and darker.
  const screeDetailFade = farLod.div(NEAR_SCREE_DETAIL_FAR_LOD_END).clamp(0, 1);
  const screeVegetationLoss = mix(float(0.55), float(0.36), screeDetailFade);
  const screeSoilGain = mix(float(0.66), float(0.56), screeDetailFade);
  const screeGravelGain = mix(float(0.42), float(0.24), screeDetailFade);
  const screeVegFade = screeBand.mul(screeVegetationLoss).oneMinus();
  let wDry: Node<"float"> = macroWA.g.mul(0.35).add(dryIsland.mul(0.44)).mul(screeVegFade);
  let wMoss: Node<"float"> = macroWA.a.mul(0.30).add(mossIsland.mul(0.62)).mul(screeVegFade);
  let wSoil: Node<"float"> = macroWA.b.mul(0.26)
    .add(soilPatch.mul(0.38))
    .add(slopeSoil)
    .add(screeBand.mul(screeSoilGain));
  const islandSuppression = dryIsland.mul(0.34).max(mossIsland.mul(0.42)).max(soilPatch.mul(0.36)).clamp(0, 0.64).oneMinus();
  let wGrass: Node<"float"> = macroWA.r.max(0.48).mul(islandSuppression).max(0.24).mul(screeVegFade);
  let wSand: Node<"float"> = float(0);
  let wWet: Node<"float"> = float(0);
  let wPath: Node<"float"> = screeBand.mul(screeGravelGain);

  // Midfield meadow mosaic (see evaluateMeadowMosaic): a ~95 m octave crossed with macro55 gives four
  // mutually exclusive ground families plus bare-soil spots in the neutral band. Ragged by macro18/smallNoise.
  const mosaicNoise = mx_noise_float(warpedMacro.mul(MEADOW_MOSAIC_FREQ).add(vec2(53.0, -17.0))).mul(0.5).add(0.5);
  const mosaicRag = macro18.sub(0.5).mul(MEADOW_MOSAIC_RAG_MACRO).add(smallNoise.sub(0.5).mul(MEADOW_MOSAIC_RAG_SMALL));
  const mosaicMoist = hollow.mul(0.55).add(north.mul(0.35)).add(damp.mul(0.40)).clamp(0, 1);
  const mosaicA = mosaicNoise.add(mosaicRag);
  const mosaicB = macro55.add(mosaicRag.mul(0.6)).sub(mosaicMoist.mul(MEADOW_MOSAIC_MOIST_BIAS));
  const mosaicHiA = smoothstep(MEADOW_MOSAIC_HI, MEADOW_MOSAIC_HI + MEADOW_MOSAIC_EDGE, mosaicA);
  const mosaicLoA = smoothstep(MEADOW_MOSAIC_LO - MEADOW_MOSAIC_EDGE, MEADOW_MOSAIC_LO, mosaicA).oneMinus();
  const mosaicHiB = smoothstep(MEADOW_MOSAIC_SPLIT - MEADOW_MOSAIC_EDGE * 0.5, MEADOW_MOSAIC_SPLIT + MEADOW_MOSAIC_EDGE * 0.5, mosaicB);
  const mosaicDry = mosaicHiA.mul(mosaicHiB);
  const mosaicFlower = mosaicHiA.mul(mosaicHiB.oneMinus());
  const mosaicLush = mosaicLoA.mul(mosaicHiB.oneMinus());
  const mosaicMoss = mosaicLoA.mul(mosaicHiB);
  const mosaicSoil = smoothstep(MEADOW_SOIL_SPOT_START, MEADOW_SOIL_SPOT_END, macro18.mul(0.6).add(smallNoise.mul(0.4)))
    .mul(mosaicHiA.oneMinus()).mul(mosaicLoA.oneMinus());
  // Paths, shoulders, beaches, river banks and water margins keep their authored look (set in the surface block).
  let mosaicGuard: Node<"float"> = float(1);

  if (surface && field) {
    const uv = planar.sub(surface.origin).div(surface.size);
    const inside = float(uv.x.greaterThanEqual(0).and(uv.y.greaterThanEqual(0)).and(uv.x.lessThanEqual(1)).and(uv.y.lessThanEqual(1)));
    const aboveWater = p.y.sub(field.g);

    const isLakeShore = smoothstep(14.0, 48.0, field.a).oneMinus();

    // Organic edge break (see evaluateEdgeBreak): shifts sand/wet/bank/path thresholds by bounded metres.
    // Shore heights are offset by tan(slope) so the horizontal shift stays <= SHORE_EDGE_WARP_M on any bank.
    const edgeBreak = smallNoise.sub(0.5).mul(EDGE_BREAK_SMALL)
      .add(lGrass.orh.b.sub(0.5).mul(EDGE_BREAK_GRAIN))
      .add(macro18.sub(0.5).mul(EDGE_BREAK_MACRO))
      .clamp(-1, 1);
    const shoreEdgeDh = edgeBreak.mul(terrainTan.mul(SHORE_EDGE_WARP_M));
    const edgeAboveWater = aboveWater.add(shoreEdgeDh);

    // Tight exclusion strictly around bridge_arch_a (476, 1498, r=14..24 m) so gate_white_a (522, 1510) & G5 (556, 1536) stay 100% sandy
    const bridgeDist = planar.sub(vec2(476.0, 1498.0)).length().add(macro18.sub(0.5).mul(5.0));
    const notBridgePeninsula = smoothstep(14.0, 24.0, bridgeDist);

    // Genuine sandy coves: full north bay sunlit beach (G5/gate_white_a/F2) + ~35-45% of gentle lake bays (pocketCoves).
    // Steep banks and headlands still drop cleanly to 0 so mechanical 360-deg contour ribbons never return.
    const flatBeachMask = smoothstep(0.018, 0.088, slope).oneMinus();
    const northBayDist = planar.sub(vec2(582.0, 1532.0)).div(vec2(150.0, 110.0)).length();
    const northBayCove = smoothstep(1.20, 0.65, northBayDist.add(macro55.sub(0.5).mul(0.20)));
    const pocketCove = smoothstep(0.46, 0.78, coveShape.mul(0.55).add(macro140.mul(0.28)).add(macro55.mul(0.17)));
    const coveWidth = northBayCove.max(pocketCove.mul(0.85)).mul(notBridgePeninsula);
    const hasCove = smoothstep(0.06, 0.28, coveWidth);

    // Strict height-gated immediate waterline wetness (aboveWater < 0.105 m with subtle organic jitter).
    // Because lake_outline(inset=18) shifts field.b by -15 m on dry lake shores (gate_white_a sits at
    // aboveWater +0.147 m, field.b = -5.14 m), wetness MUST be gated on aboveWater so dry sand around
    // gate_white_a and flat +0.147 m bridge benches stay 100% dry and matte.
    const wetHeightJitter = smallNoise.sub(0.5).mul(0.032).add(macro18.sub(0.5).mul(0.022));
    // Cove beaches may only dry the rim inward, so gate_white_a's +0.147 m sand can never turn wet.
    const wetRimShift = mix(shoreEdgeDh, shoreEdgeDh.max(0), hasCove).mul(0.5);
    const submergedDepth = aboveWater.negate().max(0);
    const submergedWetness = options.shoreSubmergedFade === false
      ? float(1)
      : smoothstep(
        float(SHORE_SUBMERGED_WET_FADE.fullUntilDepthM),
        float(SHORE_SUBMERGED_WET_FADE.floorAfterDepthM),
        submergedDepth,
      ).oneMinus().mul(float(1 - SHORE_SUBMERGED_WET_FADE.floor)).add(float(SHORE_SUBMERGED_WET_FADE.floor));
    const wetEdgeUnfaded = smoothstep(-0.02, 0.105, aboveWater.add(wetHeightJitter).add(wetRimShift)).oneMinus();
    const wetEdge = wetEdgeUnfaded.mul(submergedWetness);
    // Do not simply remove the wet-sediment weight underwater: the shallow part becomes pale cove sand,
    // then the residual share becomes earthy bed instead of leaving a pale shelf over the whole basin.
    const submergedSandShelf = smoothstep(
      float(SHORE_SUBMERGED_SEDIMENT.sandFullUntilDepthM),
      float(SHORE_SUBMERGED_SEDIMENT.sandFadeEndDepthM),
      submergedDepth,
    ).oneMinus().mul(float(1 - SHORE_SUBMERGED_SEDIMENT.sandFloor)).add(float(SHORE_SUBMERGED_SEDIMENT.sandFloor));
    const submergedSandShare = submergedWetness.oneMinus().mul(submergedSandShelf);
    const submergedEarthShare = submergedWetness.oneMinus().sub(submergedSandShare).max(0);
    const submergedSandEdge = options.shoreSubmergedFade === false
      ? float(0)
      : wetEdgeUnfaded.mul(submergedSandShare);
    const submergedEarthEdge = options.shoreSubmergedFade === false
      ? float(0)
      : wetEdgeUnfaded.mul(submergedEarthShare.max(0));
    const lakeWaterGuard = smoothstep(-2.0, 8.0, field.b).oneMinus();
    const riverWaterGuard = smoothstep(0.4, 3.5, field.b).oneMinus();
    const waterGuard = mix(riverWaterGuard, lakeWaterGuard, isLakeShore);
    const shoreWetBreakup = smoothstep(0.26, 0.76, coveWidth.mul(1.15).add(macro18.mul(0.46)).add(earthField.mul(0.28)));

    const coveWetSand = wetEdge.mul(waterGuard).mul(isLakeShore).mul(hasCove).mul(inside);
    const coveSubmergedSand = submergedSandEdge.mul(waterGuard).mul(isLakeShore).mul(hasCove).mul(inside);
    const submergedBedEarth = submergedEarthEdge.mul(waterGuard).mul(isLakeShore).mul(inside);
    const coveSediment = coveWetSand.add(coveSubmergedSand);
    const nonCoveDampEdge = wetEdge.mul(waterGuard).mul(shoreWetBreakup).mul(coveSediment.oneMinus()).mul(inside);

    // Organic undulating beach height inside genuine sandy coves (full sunlit dry sand across G5 up to ~1.35 m)
    const beachHeightUndulation = mix(float(1.15), float(1.70), macro55.mul(0.60).add(macro18.mul(0.40)));
    const maxBeachHeight = isLakeShore.mul(flatBeachMask).mul(coveWidth).mul(beachHeightUndulation);
    const beachEdgeJitter = macro55.sub(0.5).mul(0.42).add(macro18.sub(0.5).mul(0.36)).add(smallNoise.sub(0.5).mul(0.22));
    const shoreAbove = smoothstep(maxBeachHeight.mul(0.10), maxBeachHeight.max(0.001), aboveWater.max(0).add(beachEdgeJitter).add(shoreEdgeDh)).oneMinus();
    const inlandCoveGuard = smoothstep(8.0, 22.0, field.b).oneMinus();
    const shore = shoreAbove.mul(isLakeShore).mul(flatBeachMask).mul(hasCove).mul(inlandCoveGuard).mul(inside);
    const liveSand = shore.mul(coveSediment.oneMinus());

    // Dark matte-damp shore rim strictly at the immediate 0..0.105 m waterline (zero gloss patch in dry sand)
    const dampZone = wetEdge.mul(waterGuard).mul(coveWetSand.max(nonCoveDampEdge.mul(0.75))).mul(inside);
    const submergedDark = smoothstep(-1.10, 0.05, aboveWater).mul(0.13).add(0.87);
    const landWetReach = terrainTan.mul(mix(float(SHORE_LAND_WET_REACH_MIN_M), float(SHORE_LAND_WET_REACH_MAX_M), macro18)).max(0.03);
    const landWet = smoothstep(float(0), landWetReach, edgeAboveWater).oneMinus()
      .mul(smoothstep(-0.12, 0.0, aboveWater))
      .mul(waterGuard).mul(dampZone.oneMinus())
      .mul(SHORE_LAND_WET_DARKEN);
    shoreDampMul = mix(float(1), float(0.72), dampZone.mul(0.80)).mul(mix(float(1), submergedDark.mul(landWet.oneMinus()), inside));

    // Break upper cove beach margins (> 0.72 m) naturally with coastal dry-grass & earth tufts
    const upperBeachFringe = smoothstep(0.48, 1.35, edgeAboveWater)
      .mul(smoothstep(0.36, 0.80, macro18.mul(0.55).add(smallNoise.mul(0.45))));
    const sandClean = liveSand.mul(upperBeachFringe.mul(0.80).oneMinus());
    wSand = sandClean.add(coveSubmergedSand);
    wWet = coveWetSand;
    const clearVeg = sandClean.max(coveSediment).oneMinus();
    wGrass = wGrass.mul(clearVeg);
    wDry = wDry.mul(clearVeg).add(shore.mul(0.44).mul(upperBeachFringe));
    wSoil = wSoil
      .add(shore.mul(0.22).mul(clearVeg.max(upperBeachFringe.mul(0.5))))
      .add(nonCoveDampEdge.mul(0.55))
      .add(submergedBedEarth.mul(float(SHORE_SUBMERGED_SEDIMENT.soilShare)));
    wMoss = wMoss.mul(clearVeg)
      .add(nonCoveDampEdge.mul(0.22))
      .add(submergedBedEarth.mul(float(SHORE_SUBMERGED_SEDIMENT.mossShare)));

    // Organic patchy earthy/mossy riverbanks (no uniform light contour ribbons along rivers in H1/F1)
    const bankBreakup = smoothstep(0.26, 0.78, earthField.mul(0.52).add(macro18.mul(0.48)));
    const bankReach = mix(float(1.2), float(4.2), bankBreakup);
    const bankHeight = mix(float(0.18), float(0.72), bankBreakup);
    const riverBank = isLakeShore.oneMinus()
      .mul(smoothstep(0.3, bankReach, field.b.add(edgeBreak.mul(RIVER_EDGE_WARP_M))).oneMinus())
      .mul(smoothstep(-0.15, bankHeight, edgeAboveWater).oneMinus())
      .mul(smoothstep(-0.15, 0.12, edgeAboveWater))
      .mul(bankBreakup.mul(0.75).add(0.15))
      .mul(inside);
    wSoil = wSoil.add(riverBank.mul(0.58));
    wMoss = wMoss.add(riverBank.mul(0.32));
    wGrass = wGrass.mul(riverBank.mul(0.55).oneMinus());

    // Segment distances run only inside padded per-path / per-chunk boxes (dynamic, texture-free branches).
    // Beyond PATH_INFLUENCE_M every path smoothstep below is saturated, so the culling is output-identical.
    const inBox = (minX: number, minZ: number, maxX: number, maxZ: number) =>
      planar.x.greaterThanEqual(minX).and(planar.x.lessThanEqual(maxX)).and(planar.y.greaterThanEqual(minZ)).and(planar.y.lessThanEqual(maxZ));
    let pathDistance: Node<"float"> = float(10000);
    for (const path of surface.paths) {
      const pad = path.width / 2 + PATH_INFLUENCE_M;
      const pts = path.polyline;
      let pathMin: Node<"float"> = float(10000);
      for (let start = 1; start < pts.length; start += PATH_CHUNK_SEGMENTS) {
        const end = Math.min(start + PATH_CHUNK_SEGMENTS, pts.length);
        let chunkMin: Node<"float"> = float(10000);
        for (let i = start; i < end; i++) {
          const [ax, az] = pts[i - 1];
          const ddx = pts[i][0] - ax, ddz = pts[i][1] - az;
          const rel = planar.sub(vec2(ax, az));
          const t = rel.dot(vec2(ddx, ddz)).mul(1 / Math.max(ddx * ddx + ddz * ddz, 0.0001)).clamp();
          chunkMin = chunkMin.min(rel.sub(vec2(ddx, ddz).mul(t)).length().sub(path.width / 2));
        }
        const chunk = pts.slice(start - 1, end);
        const box = [Math.min(...chunk.map((q) => q[0])) - pad, Math.min(...chunk.map((q) => q[1])) - pad,
          Math.max(...chunk.map((q) => q[0])) + pad, Math.max(...chunk.map((q) => q[1])) + pad] as const;
        pathMin = pathMin.min(select(inBox(...box), chunkMin, float(10000)));
      }
      const pathBox = [Math.min(...pts.map((q) => q[0])) - pad, Math.min(...pts.map((q) => q[1])) - pad,
        Math.max(...pts.map((q) => q[0])) + pad, Math.max(...pts.map((q) => q[1])) + pad] as const;
      pathDistance = pathDistance.min(select(inBox(...pathBox), pathMin, float(10000)));
    }
    // Cohesive, continuous earthy hiking trail with soft grass-tuft shoulders (never breaks in G1, never bright cream)
    const pathJitter = macro18.sub(0.5).mul(0.70).add(smallNoise.sub(0.5).mul(0.52));
    const pathEdgeWarp = edgeBreak.mul(smoothstep(PATH_EDGE_WARP_START, PATH_EDGE_WARP_END, pathDistance).mul(PATH_EDGE_WARP_M));
    const noisyPathDist = pathDistance.add(pathJitter).add(pathEdgeWarp);
    const dryPath = smoothstep(0.02, 0.14, aboveWater);
    const pathEdgeTuft = smoothstep(0.42, 0.84, macro18.mul(0.50).add(smallNoise.mul(0.50)));
    const pathCore = smoothstep(0.55, -0.75, noisyPathDist).mul(dryPath);
    const pathShoulder = smoothstep(3.0, -0.25, noisyPathDist).mul(dryPath).mul(pathEdgeTuft.mul(0.45).oneMinus());
    const pathCenterWear = smoothstep(0.25, 0.80, smallNoise.mul(0.55).add(macro18.mul(0.45))).mul(0.22).add(0.78);
    const pathFill = pathCore.mul(pathCenterWear);
    wSoil = wSoil.add(pathShoulder.mul(0.52)).add(pathFill.mul(0.48));
    wDry = wDry.add(pathShoulder.mul(0.46));
    wPath = wPath.add(pathFill.mul(1.05)).add(pathShoulder.mul(0.18));
    const trailSuppress = pathFill.mul(0.92).max(pathShoulder.mul(0.48)).oneMinus();
    wGrass = wGrass.mul(trailSuppress);
    wMoss = wMoss.mul(trailSuppress);
    mosaicGuard = mix(float(1), pathShoulder.max(pathCore).oneMinus().mul(clearVeg).mul(riverBank.oneMinus())
      .mul(waterGuard.mul(0.9).oneMinus()), inside);
  }

  const mosaicWeightMask = mosaicGuard.mul(screeVegFade);
  const mosaicPatch = mosaicDry.max(mosaicMoss).max(mosaicSoil).mul(mosaicWeightMask);
  wGrass = wGrass.mul(mosaicPatch.mul(MEADOW_MOSAIC_WEIGHTS.grassSuppress).oneMinus());
  wDry = wDry.add(mosaicDry.mul(mosaicWeightMask).mul(MEADOW_MOSAIC_WEIGHTS.dry));
  wMoss = wMoss.add(mosaicMoss.mul(mosaicWeightMask).mul(MEADOW_MOSAIC_WEIGHTS.moss));
  wSoil = wSoil.add(mosaicSoil.mul(mosaicWeightMask).mul(MEADOW_MOSAIC_WEIGHTS.soil));

  // Soft height-interlocked ORH blending across all 7 planar surface layers
  // Softened grass/dry/moss height variance prevents per-texel salt-and-pepper stippling at close range.
  const rawSum = wGrass.add(wDry).add(wSoil).add(wSand).add(wWet).add(wPath).add(wMoss).max(0.0001);
  const nw0 = wGrass.div(rawSum);
  const nw1 = wDry.div(rawSum);
  const nw2 = wSoil.div(rawSum);
  const nw3 = wSand.div(rawSum);
  const nw4 = wWet.div(rawSum);
  const nw5 = wPath.div(rawSum);
  const nw6 = wMoss.div(rawSum);

  const s0 = nw0.mul(mix(float(0.5), lGrass.orh.b, 0.35).add(0.34));
  const s1 = nw1.mul(mix(float(0.5), lDry.orh.b, 0.35).add(0.34));
  const s2 = nw2.mul(mix(float(0.5), lSoil.orh.b, 0.65).add(0.34));
  const s3 = nw3.mul(mix(float(0.5), lSand.orh.b, 0.50).add(0.34));
  const s4 = nw4.mul(mix(float(0.5), lSandWet.orh.b, 0.50).add(0.34));
  const s5 = nw5.mul(mix(float(0.5), lGravel.orh.b, 0.70).add(0.34));
  const s6 = nw6.mul(mix(float(0.5), lMoss.orh.b, 0.35).add(0.34));

  const maxS = max(max(max(s0, s1), max(s2, s3)), max(max(s4, s5), s6)).sub(0.38);
  const b0 = s0.sub(maxS).max(0);
  const b1 = s1.sub(maxS).max(0);
  const b2 = s2.sub(maxS).max(0);
  const b3 = s3.sub(maxS).max(0);
  const b4 = s4.sub(maxS).max(0);
  const b5 = s5.sub(maxS).max(0);
  const b6 = s6.sub(maxS).max(0);
  const bSum = b0.add(b1).add(b2).add(b3).add(b4).add(b5).add(b6).max(0.0001);

  const bw0 = b0.div(bSum);
  const bw1 = b1.div(bSum);
  const bw2 = b2.div(bSum);
  const bw3 = b3.div(bSum);
  const bw4 = b4.div(bSum);
  const bw5 = b5.div(bSum);
  const bw6 = b6.div(bSum);

  const planarAlbedo = lGrass.albedo.mul(bw0)
    .add(lDry.albedo.mul(bw1))
    .add(lSoil.albedo.mul(bw2))
    .add(lSand.albedo.mul(bw3))
    .add(lSandWet.albedo.mul(bw4))
    .add(lGravel.albedo.mul(bw5))
    .add(lMoss.albedo.mul(bw6));

  const planarReliefXZ = lGrass.reliefXZ.mul(bw0)
    .add(lDry.reliefXZ.mul(bw1))
    .add(lSoil.reliefXZ.mul(bw2))
    .add(lSand.reliefXZ.mul(bw3))
    .add(lSandWet.reliefXZ.mul(bw4))
    .add(lGravel.reliefXZ.mul(bw5))
    .add(lMoss.reliefXZ.mul(bw6));

  const planarOrh = lGrass.orh.mul(bw0)
    .add(lDry.orh.mul(bw1))
    .add(lSoil.orh.mul(bw2))
    .add(lSand.orh.mul(bw3))
    .add(lSandWet.orh.mul(bw4))
    .add(lGravel.orh.mul(bw5))
    .add(lMoss.orh.mul(bw6));

  // Distance-scaled bright white chalk limestone strata & vertical columnar fractures (ref_17/20/22).
  // The vertical phase shares the wall UV terrain warp, so bedding ledges undulate organically around
  // ridges, shoulders and hollows while vertical chalk flutes carve crisp columnar ribs down steep faces.
  const strataY = p.y.sub(strataWarpForScale(52.0, 0.85));
  // The 3D ledge noise only feeds cliff colour/normal terms that are mixed in by cliffMask: skip it where that is 0.
  const bandBroad = select(cliffMask.greaterThan(0),
    mx_noise_float(vec3(p.x.mul(0.008), strataY.mul(0.11), p.z.mul(0.008))).mul(0.5).add(0.5), float(0.5));
  const ledgeStep = smoothstep(0.26, 0.74, bandBroad);
  const bandShift = ledgeStep.mul(0.68).add(cChalkFine.orh.b.mul(0.32));

  // Cool-neutral bright chalk albedo (zero yellow/beige sand cast under warm sun).
  const chalkCol = cChalkFine.albedo.mul(vec3(1.04, 1.06, 1.10)).clamp(0, 0.93);
  const strataCol = cStrataMacro.albedo.mul(vec3(1.01, 1.04, 1.09)).clamp(0, 0.91);
  const macroRockWeight = macroWB.b.add(macroWB.a).max(0.001);
  const macroStrataRatio = macroWB.a.div(macroRockWeight).clamp(0, 1);
  const strataMix = smoothstep(0.10, 0.82, bandShift).mul(0.52).add(0.36)
    .add(macroStrataRatio.sub(0.5).mul(0.16))
    .clamp(0, 0.94);
  const cliffFarMix = smoothstep(35, 320, dist).mul(0.62).add(strataMix.mul(0.38)).clamp(0, 1);
  const distantCliffCalm = smoothstep(DISTANT_CLIFF_CALM_START, DISTANT_CLIFF_CALM_END, dist);

  // Macro horizontal limestone bedding seams + vertical columnar chalk flutes (alias-free trig, 0 extra noise).
  const bedFade = smoothstep(1400, 3800, dist).oneMinus();
  const bedPhase = strataY.mul(0.24).add(bandBroad.mul(2.1));
  const bedCrevice = mix(float(1), smoothstep(-0.92, -0.54, sin(bedPhase)), bedFade.mul(0.75));
  const bedNormalY = cos(bedPhase).mul(0.26).mul(bedFade);

  const wallAxis = mix(p.x, p.z, wx).add(warpX.add(warpZ).mul(0.08));
  const fluteFade = smoothstep(40, 190, dist).mul(smoothstep(1800, 3800, dist).oneMinus());
  const flutePhaseA = wallAxis.mul(0.22).add(macro55.mul(2.4));
  const flutePhaseB = wallAxis.mul(0.51).add(macro18.mul(1.8));
  const fluteFineFade = smoothstep(550, 1400, dist).oneMinus();
  const fluteCreviceA = smoothstep(-0.94, -0.58, sin(flutePhaseA));
  const fluteCreviceB = mix(float(1), smoothstep(-0.94, -0.64, sin(flutePhaseB)), fluteFineFade);
  const fluteCrevice = mix(float(1), fluteCreviceA.mul(0.62).add(0.38).mul(fluteCreviceB.mul(0.35).add(0.65)), fluteFade);
  const fluteTilt = cos(flutePhaseA).mul(0.28).mul(fluteFade);
  const macroCliffNormal = vec3(wz.mul(fluteTilt), bedNormalY, wx.mul(fluteTilt));

  const creviceMask = bedCrevice.mul(fluteCrevice);
  const creviceColor = mix(vec3(CHALK_CREVICE_TINT[0], CHALK_CREVICE_TINT[1], CHALK_CREVICE_TINT[2]), vec3(1.04, 1.04, 1.03), creviceMask);
  const strataToneDetail = mix(float(0.84), float(1.10), ledgeStep);
  const strataTone = mix(strataToneDetail, float(1), distantCliffCalm.mul(0.25));
  const cliffAlbedoDetail = mix(chalkCol, strataCol, cliffFarMix).mul(strataTone).mul(creviceColor);
  const distantRockTone = vec3(CHALK_DISTANT_LINEAR[0], CHALK_DISTANT_LINEAR[1], CHALK_DISTANT_LINEAR[2]);
  // Preserve crisp distant stratification & vertical flutes instead of flattening cliffs into uniform beige.
  const cliffAlbedo = mix(cliffAlbedoDetail, distantRockTone, distantCliffCalm.mul(0.18));
  const cliffDeltaWorld = mix(cChalkFine.deltaWorld.mul(0.95), cStrataMacro.deltaWorld.mul(1.40), cliffFarMix).add(macroCliffNormal);
  const cliffOrh = cChalkFine.orh;

  const alpineFarFade = smoothstep(380, 1400, dist).mul(smoothstep(260, 420, p.y));
  // Rich natural green-moss plateau cap & crisp cliff-lip turf overhang (ref_17/20/22).
  const capTint = mix(vec3(1, 1, 1), vec3(0.84, 1.14, 0.72), greenCapMask.mul(0.55));
  const cappedPlanarAlbedo = planarAlbedo.mul(capTint);
  const rimLip = cliffMask.mul(cliffMask.oneMinus()).mul(4.0);
  const rimShadow = mix(vec3(1, 1, 1), vec3(0.68, 0.78, 0.62), rimLip.mul(0.30).mul(farLod.mul(0.6).add(0.4)));
  const nearAlbedo = mix(cappedPlanarAlbedo, cliffAlbedo, cliffMask).mul(rimShadow);

  // Broad distant vegetation mottling. The playable slice has authored tree instances, but the
  // surrounding 8-km terrain visible from H1/H2 does not; there the planar texture mips otherwise
  // collapse into an empty green sheet. Reuse the already warped organic macro fields (no extra
  // noise octave) and keep the effect below the alpine rock line, off cliffs and out of close range.
  const vegetationCover = bw0.add(bw1).add(bw6).clamp(0, 1);
  const canopySignal = macro55.mul(0.62).add(macro18.mul(0.38));
  const canopyPatch = smoothstep(0.48, 0.78, canopySignal);
  const canopyDistance = smoothstep(55, 150, dist);
  const canopyAltitude = smoothstep(420, 620, p.y).oneMinus();
  const canopyMask = canopyPatch
    .mul(canopyDistance)
    .mul(canopyAltitude)
    .mul(cliffMask.oneMinus())
    .mul(vegetationCover)
    .mul(0.38);
  const canopyAlbedo = nearAlbedo.mul(vec3(0.72, 0.85, 0.60));
  const landscapeAlbedo = mix(nearAlbedo, canopyAlbedo, canopyMask);

  // Keep lowland distant macro colour (forests/meadows in H1/H2), but do NOT overwrite bright white
  // chalk cliffs or elevated green plateau caps with stale/warm macro_color_ao RGB (macro_color_ao.a
  // horizon AO still applies everywhere!).
  const lowlandMacroMask = cliffMask.oneMinus().mul(smoothstep(290, 360, p.y).oneMinus());
  const macroGroundBlend = smoothstep(MACRO_GROUND_BLEND_START, MACRO_GROUND_BLEND_END, dist)
    .mul(MACRO_GROUND_BLEND_STRENGTH)
    .add(alpineFarFade.mul(MACRO_GROUND_ALPINE_BOOST))
    .clamp(0, 0.9)
    .mul(lowlandMacroMask);
  const farMacroAlbedo = mix(landscapeAlbedo, macroColorAo.rgb, float(MACRO_GROUND_COLOR_MIX));
  const combinedOrh = mix(planarOrh, cliffOrh, cliffMask);
  const softOrhAo = mix(float(0.66), float(1.0), combinedOrh.r);
  const microAO = mix(float(1), mix(softOrhAo, combinedOrh.r, cliffMask), microAoFade);
  const macroAO = mix(float(0.76), float(1.14), macroColorAo.a);
  const meadowLift = float(1.0).add(bw0.mul(0.06).add(bw1.mul(0.10)).mul(cliffMask.oneMinus()));
  const contactShade = mix(float(1), float(0.52), contactOcclusion);
  // Mosaic colour families survive the far macro blend; only vegetation-covered, guarded, non-rock ground.
  const tintVec = (t: readonly number[]) => vec3(t[0] - 1, t[1] - 1, t[2] - 1);
  const flowerKind = smoothstep(0.42, 0.58, macro18);
  const mosaicTintDelta = tintVec(MEADOW_MOSAIC_TINTS.dry).mul(mosaicDry)
    .add(tintVec(MEADOW_MOSAIC_TINTS.lush).mul(mosaicLush))
    .add(tintVec(MEADOW_MOSAIC_TINTS.moss).mul(mosaicMoss))
    .add(mix(tintVec(MEADOW_MOSAIC_TINTS.flowerYellow), tintVec(MEADOW_MOSAIC_TINTS.flowerLilac), flowerKind)
      .mul(mosaicFlower.mul(smoothstep(0.30, 0.70, smallNoise).mul(0.5).add(0.5))));
  const mosaicTintFade = smoothstep(MEADOW_TINT_NEAR_START, MEADOW_TINT_NEAR_END, dist)
    .mul(smoothstep(MEADOW_TINT_FAR_START, MEADOW_TINT_FAR_END, dist).oneMinus());
  const mosaicTint = vec3(1, 1, 1).add(mosaicTintDelta.mul(vegetationCover.mul(cliffMask.oneMinus()).mul(mosaicGuard).mul(mosaicTintFade)));
  // Distant mountains (see evaluateMountainTint / evaluateFarScreeFan): aspect, ridge/gully, weathering, scree.
  const sunXZLen = Math.hypot(sunDirection.x, sunDirection.z);
  const mountainFar = smoothstep(MOUNTAIN_TINT_DIST_START, MOUNTAIN_TINT_DIST_END, dist);
  const mountainAspect = normal.x.mul(sunDirection.x / sunXZLen).add(normal.z.mul(sunDirection.z / sunXZLen))
    .mul(MOUNTAIN_ASPECT_GAIN).clamp(-1, 1).mul(0.5).add(0.5);
  const tintC = (t: readonly number[]) => vec3(t[0], t[1], t[2]);
  const oneV = vec3(1, 1, 1);
  const aspectAmt = mountainFar.mul(cliffMask.mul(1 - MOUNTAIN_VEG_ASPECT_SHARE).add(MOUNTAIN_VEG_ASPECT_SHARE));
  const mountainRidge = smoothstep(MOUNTAIN_RIDGE_AO_START, MOUNTAIN_RIDGE_AO_END, macroColorAo.a).mul(mountainFar).mul(cliffMask);
  const gullyAo = smoothstep(MOUNTAIN_GULLY_AO_END, MOUNTAIN_GULLY_AO_START, macroColorAo.a).oneMinus();
  const mountainGully = gullyAo.mul(mountainFar).mul(cliffMask.mul(0.6).add(0.4));
  const lichenPatch = smoothstep(0.58, 0.74, earthWaveA.mul(0.55).add(sweepB.mul(0.45))).mul(mountainFar).mul(cliffMask);
  const ochrePatch = smoothstep(0.60, 0.76, earthWaveB.mul(0.60).add(sweepA.mul(0.40))).mul(lichenPatch.oneMinus())
    .mul(mountainFar).mul(cliffMask);
  const mountainTint = mix(oneV, mix(tintC(MOUNTAIN_TINTS.shadeCool), tintC(MOUNTAIN_TINTS.sunWarm), mountainAspect), aspectAmt)
    .mul(mix(oneV, tintC(MOUNTAIN_TINTS.ridge), mountainRidge))
    .mul(mix(oneV, tintC(MOUNTAIN_TINTS.gully), mountainGully))
    .mul(mix(oneV, tintC(MOUNTAIN_TINTS.lichen), lichenPatch))
    .mul(mix(oneV, tintC(MOUNTAIN_TINTS.ochre), ochrePatch));
  const screeBreakup = smoothstep(0.30, 0.62, earthWaveA.mul(0.5).add(sweepB.mul(0.3)).add(macro55.mul(0.2)));
  const farScreeDepositSlope = smoothstep(0.04, 0.10, geomSlope).mul(smoothstep(0.18, 0.28, geomSlope).oneMinus());
  const farScreeBase = farLod.mul(smoothstep(0.08, 0.30, farRockHint)).mul(smoothstep(0.15, 0.6, geologicalRock).oneMinus())
    .mul(farScreeDepositSlope).mul(gullyAo.mul(0.45).add(0.55)).mul(screeBreakup).mul(FAR_SCREE_MAX);
  const farScree = farScreeEnabled ? farScreeBase : float(0);
  const screeAlbedo = distantRockTone.mul(mix(float(0.84), float(1.02), sweepA));
  const groundAlbedo = mix(mix(landscapeAlbedo, farMacroAlbedo, macroGroundBlend).mul(mosaicTint), screeAlbedo, farScree)
    .mul(mountainTint);
  const finalColor = groundAlbedo.mul(microAO).mul(macroAO).mul(shoreDampMul).mul(meadowLift).mul(contactShade);

  const dryRough = mix(planarOrh.g.max(0.91), cliffOrh.g.max(0.95), cliffMask);
  const wetGlossRough = mix(dryRough, float(0.42), bw4.mul(cliffMask.oneMinus()));
  material.roughnessNode = mix(wetGlossRough, float(0.96), alpineFarFade.mul(0.5)).clamp(0.32, 0.99);
  material.specularIntensityNode = mix(float(0.10), float(0.22), bw4.mul(cliffMask.oneMinus()));

  // Per-surface micro-normal weight: calm organic meadow (0.32), soft matte sand (0.32), tactile soil/gravel (0.65)
  const microNormalStrength = bw0.add(bw1).add(bw6).mul(0.32)
    .add(bw3.add(bw4).mul(0.32))
    .add(bw2.add(bw5).mul(0.65));
  const planarDeltaWorld = vec3(planarReliefXZ.x, 0, planarReliefXZ.y).mul(microNormalFade.mul(microNormalStrength));
  // Midfield relief (see evaluateMeadowReliefGradient): soft 14-37 m sunlit/shaded rhythm on meadows, a tangent
  // tilt of -grad(h). Off on rock, paths, shores and water margins via the same guards as the mosaic.
  const reliefPhase = macro55.mul(MEADOW_RELIEF_PHASE_MACRO).add(mosaicNoise.mul(MEADOW_RELIEF_PHASE_MOSAIC));
  const reliefAmp = mosaicNoise.clamp(0, 1).mul(1.1).add(0.45);
  const reliefNear = smoothstep(MEADOW_RELIEF_NEAR_START, MEADOW_RELIEF_NEAR_END, dist);
  let reliefGrad: Node<"vec2"> = vec2(0, 0);
  for (const w of MEADOW_RELIEF_WAVES) {
    const k = (2 * Math.PI) / w.wavelengthM;
    const theta = warpedMacro.x.mul(k * w.dir[0]).add(warpedMacro.y.mul(k * w.dir[1])).add(reliefPhase).add(w.phase);
    const fade = smoothstep(w.fadeEndM * 0.55, w.fadeEndM, dist).oneMinus();
    reliefGrad = reliefGrad.add(vec2(w.dir[0], w.dir[1]).mul(cos(theta).mul(fade).mul(w.amplitudeM * k)));
  }
  const reliefMask = reliefNear.mul(reliefAmp).mul(vegetationCover).mul(cliffMask.oneMinus()).mul(mosaicGuard);
  const meadowReliefDelta = vec3(reliefGrad.x.negate(), 0, reliefGrad.y.negate()).mul(reliefMask);
  const fineDelta = mix(planarDeltaWorld.add(meadowReliefDelta), cliffDeltaWorld.mul(cliffNormalFade.mul(1.15)), cliffMask);
  const tangentFine = fineDelta.sub(normal.mul(fineDelta.dot(normal)));
  const finalNormal = normal.add(tangentFine).normalize();
  material.normalNode = transformNormalToView(finalNormal);

  const debugDetail = typeof window === "undefined" ? null : new URLSearchParams(window.location.search).get("groundDetail");
  material.colorNode = debugDetail === "albedo"
    ? nearAlbedo
    : debugDetail === "normal"
      ? finalNormal.mul(0.5).add(0.5)
      : debugDetail === "contact"
        ? vec3(contactOcclusion, contactOcclusion.mul(0.35), 0)
        : debugDetail === "geology"
          ? vec3(cliffMask, screeBand, farScree)
          : finalColor;
  if (debugDetail === "albedo" || debugDetail === "normal" || debugDetail === "contact" || debugDetail === "geology") material.emissiveNode = material.colorNode;

  return material;
}

/** Lightweight macro-lit terrain material used strictly during planar water reflection passes. */
export function terrainReflectionMaterial() {
  const material = new MeshBasicNodeMaterial();
  const macroUv = positionWorld.xz.sub(vec2(MACRO_MIN, MACRO_MIN)).div(MACRO_SIZE).clamp(0, 1);
  const macro = texture(macroColorAoTex, macroUv);
  const n = normalWorldGeometry.normalize();
  const reflSlope = n.y.abs().oneMinus();
  const reflHigh = smoothstep(260, 360, positionWorld.y);
  const reflCliff = smoothstep(FAR_ROCK_SLOPE_START, FAR_ROCK_SLOPE_END, reflSlope)
    .max(reflHigh.mul(smoothstep(FAR_ROCK_ALPINE_SLOPE_START, FAR_ROCK_ALPINE_SLOPE_END, reflSlope)));
  const reflChalk = vec3(CHALK_DISTANT_LINEAR[0], CHALK_DISTANT_LINEAR[1], CHALK_DISTANT_LINEAR[2]);
  const reflCapGreen = vec3(0.14, 0.19, 0.065);
  const reflCap = reflHigh.mul(smoothstep(GREEN_CAP_SLOPE_FLAT, GREEN_CAP_SLOPE_MAX, reflSlope).oneMinus()).mul(reflCliff.oneMinus());
  const reflAlbedo = mix(mix(macro.rgb, reflCapGreen, reflCap.mul(0.75)), reflChalk, reflCliff);
  const ndotl = dot(n, vec3(sunDirection)).max(0);
  const hemiT = n.y.mul(0.5).add(0.5);
  const skyFill = swatch("sky_blue").clone().lerp(swatch("cloud_cream"), 0.65);
  const groundFill = swatch("stone_weathered").clone().lerp(swatch("monument_shadow"), 0.35);
  const sunLit = color(new Color("#FFF4E0")).mul(ndotl.mul(1.15));
  const ambient = mix(color(groundFill), color(skyFill), hemiT).mul(0.74);
  const macroAO = mix(float(0.76), float(1.10), macro.a);
  material.colorNode = reflAlbedo.mul(sunLit.add(ambient)).mul(macroAO);
  return material;
}
