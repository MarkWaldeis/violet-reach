import { Vector3, Vector4, type Node } from "three/webgpu";
import { float, uniform, vec3 } from "three/tsl";
import type { GroundSampler, WaterSampler } from "./aircraft-controller.ts";

// The main world, terrain tiles and grass slots share the two live footprints.
// Pressure zero leaves every material unchanged, including in no-player captures.
export const footprints = [uniform(new Vector4(0, 0, 0, 0)), uniform(new Vector4(0, 0, 0, 0))];

export function washLight(point: Node<"vec3">) {
  const spill = (spot: typeof footprints[number]) => {
    const d = point.sub(spot.xyz);
    const gain = float(1).sub(d.dot(d).mul(0.24)).max(0).mul(spot.w);
    return gain.mul(gain);
  };
  return vec3(0.15, 0.46, 1.85).mul(spill(footprints[0]).add(spill(footprints[1])));
}

export function washWind(point: Node<"vec3">) {
  const gust = (spot: typeof footprints[number]) => {
    const d = point.sub(spot.xyz);
    const r2 = d.dot(d);
    return d.xz.mul(spot.w.mul(2.8).mul(float(1).sub(r2.mul(0.04)).max(0)).div(r2.add(1)));
  };
  return gust(footprints[0]).add(gust(footprints[1]));
}

/** Project down the moving jet, not down from the fuselage. Resample after
 * the first projection to account for the slope and shoreline under each pod. */
export function jetContact(origin: Vector3, axis: Vector3, ground: GroundSampler, water: WaterSampler, hit: Vector3) {
  if (axis.y > -0.32) return Infinity;
  hit.copy(origin);
  let distance = 0;
  for (let i = 0; i < 3; ++i) {
    const land = ground(hit.x, hit.z);
    if (land === undefined) return Infinity;
    const level = Math.max(land, water(hit.x, hit.z) ?? -Infinity);
    distance = Math.max(0, (level - origin.y) / axis.y);
    if (distance > 12) return Infinity;
    hit.copy(origin).addScaledVector(axis, distance);
  }
  return distance;
}
