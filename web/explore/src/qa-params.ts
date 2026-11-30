import { qualityLevel, type QualityLevel } from "./quality.ts";

/** Camera pose; yaw/pitch in radians with the Navigation convention (see README). */
export interface CameraPose { x: number; y: number; z: number; yaw: number; pitch: number }
export interface QAParams {
  /** Fixed start pose from ?cam=x,y,z,yaw,pitch. */
  cam?: CameraPose;
  /** ?agl=1: cam.y is metres above full-resolution ground instead of absolute. */
  agl: boolean;
  /** Vertical field of view in degrees. */
  fov: number;
  hud: boolean;
  quality: Readonly<QualityLevel>;
  freeze: boolean;
  /** Reflection-only long-swell scatter multiplier (`?reflscatter=0` disables it for A/B diagnosis). */
  reflectionScatter: number;
  /** High-relief backdrop one-step mesh refinement (`?reliefrefine=0` keeps the old uniform LOD3 backdrop). */
  reliefRefine: boolean;
  /** Submerged wet-sediment fade (`?shorewetfade=0` restores the old continuous underwater wet-sand layer). */
  shoreWetFade: boolean;
  /** Water-only shore-depth dequantisation (`?depthsmooth=0` samples the raw uint16 height grid). */
  depthSmoothing: boolean;
  /** Organic optical-depth breakup in shallow water (`?depthbreakup=0` disables it for A/B captures). */
  depthBreakup: boolean;
  /** View-dependent steep-view reflection floor (`?reflfloor=0` restores the old constant floor). */
  reflectionFloor: boolean;
  /** Five-tap planar reflection prefilter (`?reflprefilter=0` uses the raw single tap). */
  reflectionPrefilter: boolean;
}

export const DEFAULT_FOV = 57;
export const PITCH_LIMIT = 1.42;
export const qaFlag = (value: string | null) => value !== null && !["0", "false", "no", "off"].includes(value.trim().toLowerCase());

export function parseCamera(value: string): CameraPose {
  const parts = value.split(",").map((s) => s.trim());
  const numbers = parts.map(Number);
  if (parts.length !== 5 || parts.some((s) => s === "") || !numbers.every(Number.isFinite)) {
    throw new Error("cam: x,y,z,yaw,pitch als fünf Zahlen erwartet");
  }
  const [x, y, z, yaw, pitch] = numbers;
  if (Math.abs(pitch) > PITCH_LIMIT) throw new Error(`cam: pitch muss zwischen −${PITCH_LIMIT} und ${PITCH_LIMIT} rad liegen`);
  return { x, y, z, yaw, pitch };
}

export function parseQAParams(params: URLSearchParams): QAParams {
  const cam = params.has("cam") ? parseCamera(params.get("cam")!) : undefined;
  const fov = params.has("fov") ? Number(params.get("fov")) : DEFAULT_FOV;
  if (!Number.isFinite(fov) || fov < 10 || fov > 120) throw new Error("fov: 10–120 Grad erwartet");
  const baseQuality = qualityLevel(params.get("quality"));
  let quality = baseQuality;
  if (params.has("cascades") || params.has("shadows")) {
    const cascades = params.has("cascades") ? Number(params.get("cascades")) : baseQuality.shadowCascades;
    if (!Number.isInteger(cascades) || cascades < 0 || cascades > 4) throw new Error("cascades: ganze Zahl 0–4 erwartet");
    const shadows = (params.has("shadows") ? qaFlag(params.get("shadows")) : baseQuality.shadows) && cascades > 0;
    quality = Object.freeze({ ...baseQuality, shadowCascades: cascades, shadows });
  }
  const reflectionScatter = params.has("reflscatter") ? Number(params.get("reflscatter")) : 1;
  if (!Number.isFinite(reflectionScatter) || reflectionScatter < 0 || reflectionScatter > 3) throw new Error("reflscatter: Zahl 0–3 erwartet");
  return {
    cam,
    agl: qaFlag(params.get("agl")),
    fov,
    hud: params.get("hud") === null || qaFlag(params.get("hud")),
    quality,
    freeze: qaFlag(params.get("freeze")),
    reflectionScatter,
    reliefRefine: !params.has("reliefrefine") || qaFlag(params.get("reliefrefine")),
    shoreWetFade: !params.has("shorewetfade") || qaFlag(params.get("shorewetfade")),
    depthSmoothing: !params.has("depthsmooth") || qaFlag(params.get("depthsmooth")),
    depthBreakup: !params.has("depthbreakup") || qaFlag(params.get("depthbreakup")),
    reflectionFloor: !params.has("reflfloor") || qaFlag(params.get("reflfloor")),
    reflectionPrefilter: !params.has("reflprefilter") || qaFlag(params.get("reflprefilter")),
  };
}

/** Unit forward vector of the camera for a yaw/pitch pair (yaw 0 = north/−Z, positive yaw turns west). */
export function viewDirection(yaw: number, pitch: number): [number, number, number] {
  return [-Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), -Math.cos(yaw) * Math.cos(pitch)];
}
