import {
  AdditiveBlending, DoubleSide, Group, InstancedBufferAttribute, InstancedMesh,
  MeshBasicNodeMaterial, PlaneGeometry, PointLight, type Node,
} from "three/webgpu";
import {
  attribute, cameraPosition, cameraWorldMatrix, color, float,
  mix, mx_noise_float, positionGeometry, positionWorld, screenUV, sin, smoothstep,
  uv as tslUV, vec2, vec3, vec4,
} from "three/tsl";
import { aerialFogFactorNode } from "./atmosphere.ts";
import { swatch } from "./palette.ts";
import { QUALITY_NAMES, type QualityName } from "./quality.ts";
import { worldTime } from "./world-time.ts";

/**
 * Optional slice-local landmark effects. `y` is an exact world-space anchor; without it the
 * runtime samples the full-resolution terrain and then applies `y_offset`. Light-column anchors
 * are column feet, crystal-glow anchors are glow centres.
 */
export interface LightColumnEffect {
  id?: string;
  x: number;
  z: number;
  y?: number;
  y_offset?: number;
  height: number;
  radius: number;
  intensity?: number;
  /** 0 = ivory/monument white, 1 = palette violet glow. */
  violet?: number;
  /** Deterministic animation phase in turns (0..1); missing values are hashed from x/z. */
  phase?: number;
}

export interface CrystalGlowEffect {
  id?: string;
  x: number;
  z: number;
  y?: number;
  y_offset?: number;
  /** Radius of the additive camera-facing halo in metres. */
  radius: number;
  intensity?: number;
  /** 0 = warm ivory, 1 = palette violet glow. */
  violet?: number;
  phase?: number;
  /** Sparse local point light; quality tiers may reduce or disable it. */
  light?: boolean;
  light_radius?: number;
  light_intensity?: number;
}

export interface FireGlowEffect {
  id?: string;
  x: number;
  z: number;
  y?: number;
  y_offset?: number;
  radius: number;
  height: number;
  intensity?: number;
  phase?: number;
  light?: boolean;
  light_radius?: number;
  light_intensity?: number;
}

export interface SliceEffects {
  light_columns?: LightColumnEffect[];
  crystal_glows?: CrystalGlowEffect[];
  fire_glows?: FireGlowEffect[];
}

export interface ResolvedLightColumnEffect extends Omit<LightColumnEffect, "intensity" | "violet" | "phase" | "y_offset"> {
  y_offset: number;
  intensity: number;
  violet: number;
  phase: number;
}

export interface ResolvedCrystalGlowEffect extends Omit<CrystalGlowEffect, "intensity" | "violet" | "phase" | "y_offset" | "light" | "light_radius" | "light_intensity"> {
  y_offset: number;
  intensity: number;
  violet: number;
  phase: number;
  light: boolean;
  light_radius: number;
  light_intensity: number;
}

export interface ResolvedFireGlowEffect extends Omit<FireGlowEffect, "intensity" | "phase" | "y_offset" | "light" | "light_radius" | "light_intensity"> {
  y_offset: number;
  intensity: number;
  phase: number;
  light: boolean;
  light_radius: number;
  light_intensity: number;
}

export interface ResolvedSliceEffects {
  light_columns: ResolvedLightColumnEffect[];
  crystal_glows: ResolvedCrystalGlowEffect[];
  fire_glows?: ResolvedFireGlowEffect[];
}

export interface EffectBounds { minX: number; minZ: number; maxX: number; maxZ: number }
export type EffectBoundsInput = EffectBounds | readonly EffectBounds[];

export const MAX_LIGHT_COLUMNS = 32;
export const MAX_CRYSTAL_GLOWS = 64;
export const MAX_FIRE_GLOWS = 32;
const TWO_PI = Math.PI * 2;

function effectError(path: string, message: string): Error {
  return new Error(`${path}: ${message}`);
}

function record(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw effectError(path, "object expected");
  return value as Record<string, unknown>;
}

function rejectUnknownFields(obj: Record<string, unknown>, allowed: readonly string[], path: string) {
  const known = new Set(allowed);
  for (const key of Object.keys(obj)) {
    if (!known.has(key)) throw effectError(path, `unknown field "${key}"`);
  }
}

function numberField(obj: Record<string, unknown>, key: string, path: string, min: number, max: number, required = false): number | undefined {
  const value = obj[key];
  if (value === undefined) {
    if (required) throw effectError(path, `"${key}" missing`);
    return undefined;
  }
  if (typeof value !== "number" || !Number.isFinite(value)) throw effectError(path, `"${key}" must be a finite number`);
  if (value < min || value > max) throw effectError(path, `"${key}" must be in [${min}, ${max}]`);
  return value;
}

function booleanField(obj: Record<string, unknown>, key: string, path: string): boolean | undefined {
  const value = obj[key];
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") throw effectError(path, `"${key}" must be boolean`);
  return value;
}

function idField(obj: Record<string, unknown>, path: string): string | undefined {
  const value = obj.id;
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.trim().length === 0 || value.length > 80) {
    throw effectError(path, '"id" must be a non-empty string of at most 80 characters');
  }
  return value;
}

/** Integer-noise phase hash, stable across runs and independent of floating-point trig noise. */
export function deterministicEffectPhase(x: number, z: number): number {
  const ix = Math.round(x * 1000) | 0;
  const iz = Math.round(z * 1000) | 0;
  let h = Math.imul(ix, 0x27D4EB2D) ^ Math.imul(iz, 0x165667B1) ^ 0x9E3779B9;
  h ^= h >>> 15;
  h = Math.imul(h, 0x85EBCA6B);
  h ^= h >>> 13;
  h = Math.imul(h, 0xC2B2AE35);
  h ^= h >>> 16;
  return (h >>> 0) / 0x100000000;
}

function checkBounds(x: number, z: number, bounds: EffectBoundsInput | undefined, path: string) {
  if (!bounds) return;
  const list = Array.isArray(bounds) ? bounds : [bounds];
  if (list.some((b) => x >= b.minX && x <= b.maxX && z >= b.minZ && z <= b.maxZ)) return;
  const first = list[0];
  throw effectError(path, `position outside slice bounds [${first.minX}..${first.maxX}] × [${first.minZ}..${first.maxZ}]`);
}

function parseLightColumn(value: unknown, index: number, bounds: EffectBoundsInput | undefined): ResolvedLightColumnEffect {
  const path = `effects.light_columns[${index}]`;
  const obj = record(value, path);
  rejectUnknownFields(obj, ["id", "x", "z", "y", "y_offset", "height", "radius", "intensity", "violet", "phase"], path);
  const x = numberField(obj, "x", path, -100000, 100000, true)!;
  const z = numberField(obj, "z", path, -100000, 100000, true)!;
  checkBounds(x, z, bounds, path);
  const y = numberField(obj, "y", path, -1000, 2000);
  const yOffset = numberField(obj, "y_offset", path, -100, 100) ?? 0;
  const height = numberField(obj, "height", path, 3, 240, true)!;
  const radius = numberField(obj, "radius", path, 0.25, 40, true)!;
  const intensity = numberField(obj, "intensity", path, 0, 4) ?? 1;
  const violet = numberField(obj, "violet", path, 0, 1) ?? 0.35;
  const phase = numberField(obj, "phase", path, 0, 1) ?? deterministicEffectPhase(x, z);
  const id = idField(obj, path);
  return { ...(id !== undefined ? { id } : {}), x, z, ...(y !== undefined ? { y } : {}), y_offset: yOffset, height, radius, intensity, violet, phase };
}

function parseCrystalGlow(value: unknown, index: number, bounds: EffectBoundsInput | undefined): ResolvedCrystalGlowEffect {
  const path = `effects.crystal_glows[${index}]`;
  const obj = record(value, path);
  rejectUnknownFields(obj, ["id", "x", "z", "y", "y_offset", "radius", "intensity", "violet", "phase", "light", "light_radius", "light_intensity"], path);
  const x = numberField(obj, "x", path, -100000, 100000, true)!;
  const z = numberField(obj, "z", path, -100000, 100000, true)!;
  checkBounds(x, z, bounds, path);
  const y = numberField(obj, "y", path, -1000, 2000);
  const yOffset = numberField(obj, "y_offset", path, -100, 100) ?? 0;
  const radius = numberField(obj, "radius", path, 0.2, 12, true)!;
  const intensity = numberField(obj, "intensity", path, 0, 4) ?? 1;
  const violet = numberField(obj, "violet", path, 0, 1) ?? 0.85;
  const phase = numberField(obj, "phase", path, 0, 1) ?? deterministicEffectPhase(x, z);
  const light = booleanField(obj, "light", path) ?? true;
  const lightRadius = numberField(obj, "light_radius", path, 0, 80) ?? Math.min(80, Math.max(3, radius * 5));
  const lightIntensity = numberField(obj, "light_intensity", path, 0, 12) ?? intensity * 1.8;
  const id = idField(obj, path);
  return {
    ...(id !== undefined ? { id } : {}), x, z, ...(y !== undefined ? { y } : {}), y_offset: yOffset,
    radius, intensity, violet, phase, light, light_radius: lightRadius, light_intensity: lightIntensity,
  };
}

function parseFireGlow(value: unknown, index: number, bounds: EffectBoundsInput | undefined): ResolvedFireGlowEffect {
  const path = `effects.fire_glows[${index}]`;
  const obj = record(value, path);
  rejectUnknownFields(obj, ["id", "x", "z", "y", "y_offset", "radius", "height", "intensity", "phase", "light", "light_radius", "light_intensity"], path);
  const x = numberField(obj, "x", path, -100000, 100000, true)!;
  const z = numberField(obj, "z", path, -100000, 100000, true)!;
  checkBounds(x, z, bounds, path);
  const y = numberField(obj, "y", path, -1000, 2000);
  const yOffset = numberField(obj, "y_offset", path, -100, 100) ?? 0;
  const radius = numberField(obj, "radius", path, 0.15, 6, true)!;
  const height = numberField(obj, "height", path, 0.25, 12, true)!;
  const intensity = numberField(obj, "intensity", path, 0, 4) ?? 1;
  const phase = numberField(obj, "phase", path, 0, 1) ?? deterministicEffectPhase(x, z);
  const light = booleanField(obj, "light", path) ?? true;
  const lightRadius = numberField(obj, "light_radius", path, 0, 60) ?? Math.min(40, Math.max(4, radius * 14));
  const lightIntensity = numberField(obj, "light_intensity", path, 0, 12) ?? intensity * 2.0;
  const id = idField(obj, path);
  return {
    ...(id !== undefined ? { id } : {}), x, z, ...(y !== undefined ? { y } : {}), y_offset: yOffset,
    radius, height, intensity, phase, light, light_radius: lightRadius, light_intensity: lightIntensity,
  };
}

/**
 * Strictly parses the optional slice.effects section. Unknown entry fields and non-finite values
 * are rejected so placement typos fail at load time rather than becoming invisible landmarks.
 */
export function parseSliceEffects(input: unknown, bounds?: EffectBoundsInput): ResolvedSliceEffects {
  if (input === undefined) return { light_columns: [], crystal_glows: [] };
  const root = record(input, "effects");
  rejectUnknownFields(root, ["light_columns", "crystal_glows", "fire_glows"], "effects");
  const columnsRaw = root.light_columns ?? [];
  const glowsRaw = root.crystal_glows ?? [];
  const firesRaw = root.fire_glows;
  if (!Array.isArray(columnsRaw)) throw effectError("effects.light_columns", "array expected");
  if (!Array.isArray(glowsRaw)) throw effectError("effects.crystal_glows", "array expected");
  if (firesRaw !== undefined && !Array.isArray(firesRaw)) throw effectError("effects.fire_glows", "array expected");
  if (columnsRaw.length > MAX_LIGHT_COLUMNS) throw effectError("effects.light_columns", `at most ${MAX_LIGHT_COLUMNS} entries allowed`);
  if (glowsRaw.length > MAX_CRYSTAL_GLOWS) throw effectError("effects.crystal_glows", `at most ${MAX_CRYSTAL_GLOWS} entries allowed`);
  if (firesRaw && firesRaw.length > MAX_FIRE_GLOWS) throw effectError("effects.fire_glows", `at most ${MAX_FIRE_GLOWS} entries allowed`);
  return {
    light_columns: columnsRaw.map((entry, index) => parseLightColumn(entry, index, bounds)),
    crystal_glows: glowsRaw.map((entry, index) => parseCrystalGlow(entry, index, bounds)),
    ...(firesRaw !== undefined ? { fire_glows: firesRaw.map((entry, index) => parseFireGlow(entry, index, bounds)) } : {}),
  };
}

export function validateSliceEffects(input: unknown, bounds?: EffectBoundsInput): ResolvedSliceEffects {
  return parseSliceEffects(input, bounds);
}

export const hasLandmarkEffects = (effects: SliceEffects | ResolvedSliceEffects | undefined) =>
  !!effects && ((effects.light_columns?.length ?? 0) > 0 || (effects.crystal_glows?.length ?? 0) > 0 || (effects.fire_glows?.length ?? 0) > 0);

export interface CrystalGlowQualitySettings {
  /** Multiplier for the additive halo alpha/intensity. */
  haloIntensity: number;
  /** Multiplier for the halo radius. */
  haloRadius: number;
  /** Multiplier for point-light intensity; zero disables lights. */
  pointLightIntensity: number;
  /** Multiplier for point-light distance. */
  pointLightDistance: number;
  /** Hard cap; lights are selected by intensity × distance, stable for ties. */
  maxPointLights: number;
}

/** Sparse glow/light ladder: low is strongly reduced, medium reduced, high/ultra full. */
export const CRYSTAL_GLOW_QUALITY: Readonly<Record<QualityName, Readonly<CrystalGlowQualitySettings>>> = {
  low: { haloIntensity: 0.25, haloRadius: 0.75, pointLightIntensity: 0, pointLightDistance: 0, maxPointLights: 0 },
  medium: { haloIntensity: 0.65, haloRadius: 0.88, pointLightIntensity: 0.5, pointLightDistance: 0.8, maxPointLights: 2 },
  high: { haloIntensity: 1, haloRadius: 1, pointLightIntensity: 1, pointLightDistance: 1, maxPointLights: 4 },
  ultra: { haloIntensity: 1, haloRadius: 1, pointLightIntensity: 1, pointLightDistance: 1, maxPointLights: 8 },
};

export function crystalGlowQuality(quality: QualityName | { name: QualityName } = "high"): Readonly<CrystalGlowQualitySettings> {
  const name = typeof quality === "string" ? quality : quality.name;
  if (!QUALITY_NAMES.includes(name)) throw new Error(`quality: ${QUALITY_NAMES.join("|")} erwartet`);
  return CRYSTAL_GLOW_QUALITY[name];
}

/** Selects the strongest sparse point lights deterministically; order in the slice breaks ties. */
export function selectCrystalPointLights(entries: readonly ResolvedCrystalGlowEffect[], maxPointLights: number): ResolvedCrystalGlowEffect[] {
  if (maxPointLights <= 0) return [];
  return entries
    .map((entry, index) => ({ entry, index, score: entry.light_intensity * entry.light_radius }))
    .filter(({ entry }) => entry.light && entry.light_intensity > 0 && entry.light_radius > 0)
    .sort((a, b) => (b.score - a.score) || (a.index - b.index))
    .slice(0, maxPointLights)
    .map(({ entry }) => entry);
}

/**
 * Light-column look. The column is a vertical-axis billboard (always facing the camera around the
 * world-up axis) with a Gaussian cross profile, so it has no geometric silhouette: a bright HDR
 * core (bloom picks it up) inside a soft additive glow that falls to exactly zero at the quad edge.
 */
export const LIGHT_COLUMN_STYLE = {
  /** Billboard half-width in units of the entry radius. */
  halfWidthRadii: 1.1,
  /** Minimum half-width as a fraction of camera distance (~6 px at 1080p/57°) to avoid sub-pixel aliasing. */
  minHalfWidthPerMetre: 0.006,
  /**
   * Gaussian exponents over the normalised cross coordinate s∈[-1,1]: exp(-k·s²).
   * The M1 failure was a razor-thin HDR core with too little luminous atmosphere around it.
   * These exponents deliberately favour a broad, low-energy halo over a hard line.
   */
  coreSharpness: 18,
  glowSharpness: 3.4,
  haloSharpness: 1.25,
  coreBrightness: 1.35,
  glowBrightness: 0.50,
  haloBrightness: 0.14,
  opacity: 0.30,
} as const;

/** CPU mirror of the additive cross-section lobes; colours/intensity/vertical fades stay shader-side. */
export function lightColumnCrossProfile(s: number, style: typeof LIGHT_COLUMN_STYLE = LIGHT_COLUMN_STYLE) {
  const s2 = s * s;
  const edge = Math.max(0, 1 - s2);
  const core = Math.exp(-style.coreSharpness * s2) * style.coreBrightness;
  const glow = Math.exp(-style.glowSharpness * s2) * edge * style.glowBrightness;
  const halo = Math.exp(-style.haloSharpness * s2) * edge * style.haloBrightness;
  return { core, glow, halo, total: core + glow + halo };
}

function lightColumnMaterial(): MeshBasicNodeMaterial {
  const material = new MeshBasicNodeMaterial({
    transparent: true,
    depthWrite: false,
    depthTest: true,
    side: DoubleSide,
    blending: AdditiveBlending,
    fog: false,
  });
  // Additive blending is order-independent: one draw, no sorting, no two-pass back/front split.
  material.forceSinglePass = true;
  const S = LIGHT_COLUMN_STYLE;
  const base = attribute("aColumnBase", "vec4") as Node<"vec4">; // foot x, y, z, radius
  const data = attribute("aColumn", "vec4") as Node<"vec4">; // intensity, violet, phase, height

  // Vertical-axis billboard. positionNode replaces the dummy instance-matrix path (mesh at identity).
  const toCamXZ = cameraPosition.xz.sub(base.xz);
  const camDistXZ = toCamXZ.length().max(0.001);
  const side = vec2(toCamXZ.y.negate(), toCamXZ.x).div(camDistXZ);
  const axisY = cameraPosition.y.clamp(base.y, base.y.add(data.w));
  const camDistAxis = cameraPosition.sub(vec3(base.x, axisY, base.z)).length();
  const physicalHalf = base.w.mul(S.halfWidthRadii);
  const halfWidth = physicalHalf.max(camDistAxis.mul(S.minHalfWidthPerMetre));
  // Widening at distance keeps the integrated brightness constant instead of brightening the line.
  const energy = physicalHalf.div(halfWidth);
  const across = positionGeometry.x.mul(2).mul(halfWidth);
  material.positionNode = vec3(
    base.x.add(side.x.mul(across)),
    base.y.add(positionGeometry.y.add(0.5).mul(data.w)),
    base.z.add(side.y.mul(across)),
  );

  const s = tslUV().x.mul(2).sub(1);
  const s2 = s.mul(s);
  const core = s2.mul(-S.coreSharpness).exp();
  const edgeEnvelope = s2.oneMinus().max(0);
  const glow = s2.mul(-S.glowSharpness).exp().mul(edgeEnvelope);
  const halo = s2.mul(-S.haloSharpness).exp().mul(edgeEnvelope);
  const vertical = tslUV().y;
  const footFade = smoothstep(0.0, 0.05, vertical);
  const topFade = smoothstep(0.30, 1.0, vertical).oneMinus().pow(1.5);
  const footBoost = smoothstep(0.0, 0.18, vertical).oneMinus().mul(0.6).add(1.0);
  // Inside/next to the axis the billboard degenerates; fade it out instead of showing a plate.
  const nearFade = smoothstep(halfWidth.mul(1.2), halfWidth.mul(4.0), camDistXZ);
  // A beam partially outside the camera frustum is otherwise sliced by the viewport into a
  // perfectly straight luminous plate. Fade the additive contribution before the horizontal
  // screen boundary; this is screen-space clipping mitigation, not part of the beam profile.
  const screenEdgeFade = smoothstep(0.0, 0.065, screenUV.x)
    .mul(smoothstep(0.0, 0.065, screenUV.x.oneMinus()));
  // Atmospheric extinction: the additive glow dims with the same aerial factor as lit surfaces.
  const fragDist = positionWorld.sub(cameraPosition).length();
  const aerialKeep = aerialFogFactorNode(fragDist, cameraPosition.y, positionWorld.y).oneMinus();

  // One coherent world-space noise octave for slow internal filaments; worldTime-driven only, so
  // ?freeze=1 is bit-stable and never depends on CPU frame timing.
  const noiseCoord = vec3(
    s.mul(1.3).add(data.z.mul(7.0)),
    vertical.mul(data.w).mul(0.052).sub(worldTime.mul(0.11)),
    data.z.mul(19.0),
  );
  const noise = mx_noise_float(noiseCoord).mul(0.5).add(0.5);
  const noiseAlpha = mix(float(0.86), float(1.10), noise);
  const pulse = sin(worldTime.mul(0.42).add(data.z.mul(TWO_PI))).mul(0.045).add(0.955);

  const ivory = color(swatch("monument_white"));
  const violetGlow = color(swatch("violet_glow"));
  const cream = color(swatch("cloud_cream"));
  const coreColor = mix(ivory, violetGlow, data.y.mul(0.6)).mul(float(S.coreBrightness));
  const glowColor = mix(mix(cream, violetGlow, data.y), violetGlow, smoothstep(0.35, 1.0, vertical).mul(0.25));
  material.colorNode = coreColor.mul(core)
    .add(glowColor.mul(glow).mul(float(S.glowBrightness)))
    .add(glowColor.mul(halo).mul(float(S.haloBrightness)));
  material.opacityNode = footFade
    .mul(topFade)
    .mul(footBoost)
    .mul(nearFade)
    .mul(screenEdgeFade)
    .mul(aerialKeep)
    .mul(energy)
    .mul(noiseAlpha)
    .mul(pulse)
    .mul(data.x)
    .mul(float(S.opacity))
    .clamp(0, 1);
  return material;
}

function crystalGlowMaterial(): MeshBasicNodeMaterial {
  const material = new MeshBasicNodeMaterial({
    transparent: true,
    depthWrite: false,
    depthTest: true,
    blending: AdditiveBlending,
    fog: false,
  });
  material.forceSinglePass = true;
  const centre = attribute("aGlowCentre", "vec4") as Node<"vec4">;
  const style = attribute("aGlowStyle", "vec4") as Node<"vec4">;

  // Camera-facing instanced quads in world space. positionNode deliberately replaces the unused
  // instance-matrix path (the mesh itself stays at identity), keeping billboard orientation exact
  // and the CPU-side per-frame cost at zero.
  const right = cameraWorldMatrix.mul(vec4(1, 0, 0, 0)).xyz.normalize();
  const up = cameraWorldMatrix.mul(vec4(0, 1, 0, 0)).xyz.normalize();
  const corner = positionGeometry.xy.mul(centre.w.mul(2));
  material.positionNode = centre.xyz.add(right.mul(corner.x)).add(up.mul(corner.y));

  const centred = tslUV().sub(vec2(0.5)).mul(2);
  const radius = centred.length();
  const halo = radius.oneMinus().max(0).pow(2.0);
  const core = smoothstep(0.0, 0.36, radius).oneMinus().pow(1.35);
  const noise = mx_noise_float(vec3(centred.mul(1.7), worldTime.mul(0.18).add(style.z.mul(13.0))));
  const shimmer = noise.mul(0.035).add(1.0);
  const pulse = sin(worldTime.mul(0.70).add(style.z.mul(TWO_PI))).mul(0.07).add(0.93);
  const shape = halo.mul(0.55).add(core.mul(0.45)).clamp(0, 1);

  const warmCentre = color(swatch("cloud_cream"));
  const violetCentre = color(swatch("violet_glow"));
  const violetRim = color(swatch("violet_body"));
  const centreColor = mix(warmCentre, violetCentre, style.y);
  const rimColor = mix(warmCentre, violetRim, style.y);
  material.colorNode = mix(centreColor, rimColor, smoothstep(0.15, 1.0, radius).mul(0.75)).mul(1.15);
  material.opacityNode = shape
    .mul(style.x)
    .mul(pulse)
    .mul(shimmer)
    .mul(0.65)
    .clamp(0, 0.8);
  return material;
}

function fireGlowMaterial(): MeshBasicNodeMaterial {
  const material = new MeshBasicNodeMaterial({
    transparent: true,
    depthWrite: false,
    depthTest: true,
    side: DoubleSide,
    blending: AdditiveBlending,
    fog: false,
  });
  material.forceSinglePass = true;
  const base = attribute("aFireBase", "vec4") as Node<"vec4">; // foot x, y, z, radius
  const style = attribute("aFireStyle", "vec4") as Node<"vec4">; // intensity, phase, height, unused

  const toCamXZ = cameraPosition.xz.sub(base.xz);
  const camDistXZ = toCamXZ.length().max(0.001);
  const side = vec2(toCamXZ.y.negate(), toCamXZ.x).div(camDistXZ);
  const across = positionGeometry.x.mul(2).mul(base.w);
  material.positionNode = vec3(
    base.x.add(side.x.mul(across)),
    base.y.add(positionGeometry.y.add(0.5).mul(style.z)),
    base.z.add(side.y.mul(across)),
  );

  const u = tslUV().x.mul(2).sub(1);
  const v = tslUV().y;
  const sway = mx_noise_float(vec3(v.mul(2.8).sub(worldTime.mul(1.85)), style.y.mul(17.0), u.mul(1.2))).mul(0.24).mul(v);
  const widthEnvelope = smoothstep(0.0, 0.25, v).mul(smoothstep(1.0, 0.08, v)).mul(0.88).add(0.08);
  const s = u.sub(sway).div(widthEnvelope.max(0.05));
  const flameNoise = mx_noise_float(vec3(u.mul(2.6).add(style.y.mul(9.0)), v.mul(3.6).sub(worldTime.mul(2.3)), style.y.mul(23.0))).mul(0.5).add(0.5);
  const radial = s.mul(s).mul(2.6).negate().exp();
  const footFade = smoothstep(0.0, 0.14, v);
  const topFade = smoothstep(0.22, 1.0, v).oneMinus().pow(1.45);
  const edgeFade = smoothstep(1.0, 0.65, u.abs());
  const tongues = smoothstep(0.18, 0.85, flameNoise.add(v.oneMinus().mul(0.35))).mul(0.65).add(0.35);
  const shape = radial.mul(footFade).mul(topFade).mul(edgeFade).mul(tongues);

  const goldCore = color("#FFF2B8");
  const amber = color("#FF7E1A");
  const ember = color("#CC3208");
  const bodyColor = mix(ember, amber, smoothstep(0.0, 0.65, radial)).mul(1.35);
  const coreWeight = radial.pow(2.4).mul(v.oneMinus().pow(0.6));
  const flicker = sin(worldTime.mul(7.3).add(style.y.mul(TWO_PI))).mul(0.08).add(0.92);
  material.colorNode = mix(bodyColor, goldCore.mul(1.55), coreWeight);
  material.opacityNode = shape.mul(style.x).mul(flicker).mul(0.92).clamp(0, 0.95);
  return material;
}

function geometryTriangles(geometry: { index: { count: number } | null; getAttribute(name: "position"): { count: number } | undefined }) {
  return Math.round((geometry.index ? geometry.index.count : (geometry.getAttribute("position")?.count ?? 0)) / 3);
}

export interface LandmarkEffectsOptions {
  quality?: QualityName | { name: QualityName };
  /** Full-resolution terrain sampler used when an entry omits y. */
  heightAt?: (x: number, z: number) => number | undefined;
  bounds?: EffectBoundsInput;
}

export interface LandmarkEffectsStats {
  lightColumns: number;
  crystalGlows: number;
  crystalPointLights: number;
  /** Maximum effect geometry draws when everything is visible: one column billboard draw + one halo instanced draw. */
  drawCalls: number;
  triangles: number;
  quality: QualityName;
}

export interface LandmarkEffects {
  group: Group;
  stats: LandmarkEffectsStats;
  dispose(): void;
}

function anchorY(entry: { x: number; z: number; y?: number; y_offset: number }, heightAt: ((x: number, z: number) => number | undefined) | undefined, path: string): number {
  const base = entry.y ?? heightAt?.(entry.x, entry.z);
  if (base === undefined || !Number.isFinite(base)) {
    throw effectError(path, "y missing and no finite full-resolution terrain height is available");
  }
  return base + entry.y_offset;
}

/**
 * Builds static effect geometry. There is no per-frame CPU update: visibility-independent animation
 * is shader-local and uses the shared world-time uniform, while point lights remain constant.
 */
export function createLandmarkEffects(input: unknown, options: LandmarkEffectsOptions = {}): LandmarkEffects {
  const effects = parseSliceEffects(input, options.bounds);
  const qualityName = (typeof options.quality === "string" ? options.quality : options.quality?.name) ?? "high";
  const glowQuality = crystalGlowQuality(qualityName);
  const group = new Group();
  group.name = "landmark_effects";
  group.matrixAutoUpdate = false;
  let drawCalls = 0;
  let triangles = 0;

  const resolvedColumns = effects.light_columns.map((entry, index) => ({
    entry,
    y: anchorY(entry, options.heightAt, `effects.light_columns[${index}]`),
  }));
  if (resolvedColumns.length) {
    const bases = new InstancedBufferAttribute(new Float32Array(resolvedColumns.length * 4), 4);
    const data = new InstancedBufferAttribute(new Float32Array(resolvedColumns.length * 4), 4);
    const geometry = new PlaneGeometry(1, 1);
    geometry.setAttribute("aColumnBase", bases);
    geometry.setAttribute("aColumn", data);
    // Same instancing pattern as the crystal halos: the billboard vertex shader positions every
    // instance from aColumnBase, so only the one-instance dummy matrix three.js expects is kept.
    const mesh = new InstancedMesh(geometry, lightColumnMaterial(), 0);
    mesh.instanceMatrix = new InstancedBufferAttribute(new Float32Array(16), 16);
    mesh.count = resolvedColumns.length;
    resolvedColumns.forEach(({ entry, y }, index) => {
      bases.setXYZW(index, entry.x, y, entry.z, entry.radius);
      data.setXYZW(index, entry.intensity, entry.violet, entry.phase, entry.height);
    });
    bases.needsUpdate = true;
    data.needsUpdate = true;
    mesh.name = "light_columns";
    mesh.renderOrder = 30;
    mesh.castShadow = false;
    mesh.receiveShadow = false;
    mesh.matrixAutoUpdate = false;
    mesh.frustumCulled = false; // positions live in the custom shader, not in instanceMatrix bounds
    group.add(mesh);
    drawCalls += 1;
    triangles += resolvedColumns.length * geometryTriangles(geometry);
  }

  const resolvedGlows = effects.crystal_glows.map((entry, index) => ({
    entry,
    y: anchorY(entry, options.heightAt, `effects.crystal_glows[${index}]`),
  }));
  let pointLightCount = 0;
  if (resolvedGlows.length) {
    const centres = new InstancedBufferAttribute(new Float32Array(resolvedGlows.length * 4), 4);
    const styles = new InstancedBufferAttribute(new Float32Array(resolvedGlows.length * 4), 4);
    const geometry = new PlaneGeometry(1, 1);
    geometry.setAttribute("aGlowCentre", centres);
    geometry.setAttribute("aGlowStyle", styles);
    // Constructing with count 0 avoids the otherwise mandatory identity-matrix initialisation.
    // The custom billboard vertex shader uses aGlowCentre instead of instanceMatrix; keep only the
    // one-instance dummy expected by three.js instead of a dead full-size matrix stream.
    const mesh = new InstancedMesh(geometry, crystalGlowMaterial(), 0);
    mesh.instanceMatrix = new InstancedBufferAttribute(new Float32Array(16), 16);
    mesh.count = resolvedGlows.length;
    resolvedGlows.forEach(({ entry, y }, index) => {
      centres.setXYZW(index, entry.x, y, entry.z, entry.radius * glowQuality.haloRadius);
      styles.setXYZW(index, entry.intensity * glowQuality.haloIntensity, entry.violet, entry.phase, 0);
    });
    centres.needsUpdate = true;
    styles.needsUpdate = true;
    mesh.name = "crystal_glow_halos";
    mesh.renderOrder = 32;
    mesh.castShadow = false;
    mesh.receiveShadow = false;
    mesh.matrixAutoUpdate = false;
    mesh.frustumCulled = false; // positions live in the custom shader, not in instanceMatrix bounds
    group.add(mesh);
    drawCalls += 1;
    triangles += resolvedGlows.length * geometryTriangles(geometry);

    const lightEntries = new Set(selectCrystalPointLights(effects.crystal_glows, glowQuality.maxPointLights));
    for (const { entry, y } of resolvedGlows) {
      if (!lightEntries.has(entry)) continue;
      const lightColour = swatch("cloud_cream").lerp(swatch("violet_glow"), entry.violet);
      const light = new PointLight(
        lightColour,
        entry.light_intensity * glowQuality.pointLightIntensity,
        entry.light_radius * glowQuality.pointLightDistance,
        2,
      );
      light.name = `crystal_glow_light${entry.id ? `_${entry.id}` : ""}`;
      light.position.set(entry.x, y, entry.z);
      light.castShadow = false;
      light.matrixAutoUpdate = false;
      light.updateMatrix();
      group.add(light);
      pointLightCount++;
    }
  }

  const resolvedFires = (effects.fire_glows ?? []).map((entry, index) => ({
    entry,
    y: anchorY(entry, options.heightAt, `effects.fire_glows[${index}]`),
  }));
  if (resolvedFires.length) {
    const fireBases = new InstancedBufferAttribute(new Float32Array(resolvedFires.length * 4), 4);
    const fireStyles = new InstancedBufferAttribute(new Float32Array(resolvedFires.length * 4), 4);
    const geometry = new PlaneGeometry(1, 1);
    geometry.setAttribute("aFireBase", fireBases);
    geometry.setAttribute("aFireStyle", fireStyles);
    const mesh = new InstancedMesh(geometry, fireGlowMaterial(), 0);
    mesh.instanceMatrix = new InstancedBufferAttribute(new Float32Array(16), 16);
    mesh.count = resolvedFires.length;
    resolvedFires.forEach(({ entry, y }, index) => {
      fireBases.setXYZW(index, entry.x, y, entry.z, entry.radius * glowQuality.haloRadius);
      fireStyles.setXYZW(index, entry.intensity * glowQuality.haloIntensity, entry.phase, entry.height * glowQuality.haloRadius, 0);
    });
    fireBases.needsUpdate = true;
    fireStyles.needsUpdate = true;
    mesh.name = "fire_glow_halos";
    mesh.renderOrder = 33;
    mesh.castShadow = false;
    mesh.receiveShadow = false;
    mesh.matrixAutoUpdate = false;
    mesh.frustumCulled = false;
    group.add(mesh);
    drawCalls += 1;
    triangles += resolvedFires.length * geometryTriangles(geometry);

    const maxFireLights = glowQuality.maxPointLights > 0 ? Math.min(2, glowQuality.maxPointLights) : 0;
    const fireLights = resolvedFires
      .filter(({ entry }) => entry.light && entry.light_intensity > 0 && entry.light_radius > 0)
      .slice(0, maxFireLights);
    for (const { entry, y } of fireLights) {
      const light = new PointLight(
        0xff9438,
        entry.light_intensity * glowQuality.pointLightIntensity,
        entry.light_radius * glowQuality.pointLightDistance,
        2,
      );
      light.name = `fire_glow_light${entry.id ? `_${entry.id}` : ""}`;
      light.position.set(entry.x, y + entry.height * 0.45, entry.z);
      light.castShadow = false;
      light.matrixAutoUpdate = false;
      light.updateMatrix();
      group.add(light);
    }
  }

  const stats: LandmarkEffectsStats = {
    lightColumns: effects.light_columns.length,
    crystalGlows: effects.crystal_glows.length,
    crystalPointLights: pointLightCount,
    drawCalls,
    triangles,
    quality: qualityName,
  };
  return {
    group,
    stats,
    dispose() {
      for (const child of [...group.children]) {
        if (child instanceof InstancedMesh) {
          child.geometry.dispose();
          const materials = Array.isArray(child.material) ? child.material : [child.material];
          for (const material of materials) material.dispose();
        }
        group.remove(child);
      }
    },
  };
}
