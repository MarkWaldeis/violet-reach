import type { InstancePlacement } from "./placements.ts";

export interface Walkway {
  x: number; y: number; z: number; scale: number;
  cos: number; sin: number;
  bridge: boolean;
}

// Match the walking strip, not the bounding box (parapets, flared wings and foundations).
// Both exported meshes run along local X. Keep the actual resolved placement, including
// its terrain height and burial, independent of the viewer's current LOD.
export function walkwaysFor(placements: readonly InstancePlacement[]): Walkway[] {
  return placements
    .filter((p) => p.asset === "bridge_arch_a" || p.asset === "stair_terrace_a")
    .map(({ asset, x, y, z, yaw, scale }) => ({
      x, y, z, scale, cos: Math.cos(yaw), sin: Math.sin(yaw), bridge: asset === "bridge_arch_a",
    }));
}

// Smooth the 17.6 cm steps of the Blender sources about their midpoints for the camera.
function deckHeight(bridge: boolean, along: number) {
  if (bridge) {
    const rise = 5.52 * Math.cos(Math.PI * Math.min(18, Math.abs(along)) / 36) ** 1.02;
    return 0.044 + Math.max(0, Math.min(5.28, rise - 0.088));
  }
  // Two 17-step flights with a 2.04 m rest landing and a level summit.
  const flight = (run: number) => Math.max(0, Math.min(3, (run / 0.42 + 0.5) * (6 / 34)));
  return flight(10.22 - along) + flight(1.04 - along);
}

export function walkwayHeight(walkways: readonly Walkway[], x: number, z: number, feetY = Infinity) {
  for (const w of walkways) {
    const dx = x - w.x, dz = z - w.z;
    const along = (dx * w.cos - dz * w.sin) / w.scale;
    const across = (dx * w.sin + dz * w.cos) / w.scale;
    if (Math.abs(along) > (w.bridge ? 20.47 : 10.22) || Math.abs(across) > (w.bridge ? 1.86 : 3.48)) continue;
    const floor = w.y + w.scale * deckHeight(w.bridge, along);
    // A player wading under the arch must not be lifted through the stone.
    if (floor <= feetY + 0.48) return floor;
  }
  return undefined;
}

/** Slide along the inner parapet while on the span; leave both landing aprons open. */
export function constrainBridge(walkways: readonly Walkway[], x: number, z: number, feetY: number, next: { x: number; z: number }) {
  for (const w of walkways) {
    if (!w.bridge) continue;
    const dx = x - w.x, dz = z - w.z;
    const along = (dx * w.cos - dz * w.sin) / w.scale;
    if (Math.abs(along) > 18.5 || Math.abs(dx * w.sin + dz * w.cos) > 1.86 * w.scale) continue;
    if (feetY < w.y + w.scale * deckHeight(true, along) - 0.48) continue;
    const across = (next.x - w.x) * w.sin + (next.z - w.z) * w.cos;
    const overlap = Math.abs(across) - 1.54 * w.scale;
    if (overlap > 0) {
      next.x -= Math.sign(across) * overlap * w.sin;
      next.z -= Math.sign(across) * overlap * w.cos;
    }
  }
}
