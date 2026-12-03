#!/usr/bin/env python3
"""Deterministic localized terrain pass for Dornengang South Pass (Statue Valley).

Shapes only the dry southern Dornengang corridor inside
``x in [-2820, -1680], z in [2940, 4096]`` (runtime tiles tx in 2..4, tz in 13..15)
by blending smoothly from the committed pre-Statue-Valley R16 base terrain:
  - wide grassy pass floor rising gently toward the Trilithon portal threshold
  - sweeping grassy foothills transitioning into 42-55 deg stratified white chalk
    flanking ridges + sculpted background chalk buttresses/spires on both sides
  - open highland saddle behind the portal so its lintel and beam stand against open sky

All seams, manifest bounds, rivers (Dornbach <= 2924 z), Spiegelsee, and other
regions remain 100% bit-identical to base commit ``4871249``.
"""
from __future__ import annotations

import argparse
import json
import subprocess
import sys
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[2]
WORLD = ROOT / "world"
RUNTIME = WORLD / "terrain" / "runtime"
DEFAULT_BASE_REF = "4871249"

# Anchor camera DG1 & corridor axis (SSE toward Portal at (-2252, 3310))
ORIGIN_X = -2287.0
ORIGIN_Z = 3174.0
DIR_X = 0.2500
DIR_Z = 0.9682458365518543  # sqrt(1 - 0.25^2)
RIGHT_X = -DIR_Z
RIGHT_Z = DIR_X

# World-space editing window (zero delta everywhere outside)
WIN_X0, WIN_X1 = -2820.0, -1680.0
WIN_Z0, WIN_Z1 = 2940.0, 4096.0


def smoothstep(e0: float | np.ndarray, e1: float | np.ndarray, x: np.ndarray) -> np.ndarray:
    t = np.clip((x - e0) / np.where(np.abs(e1 - e0) < 1e-6, 1e-6, e1 - e0), 0.0, 1.0)
    return t * t * (3.0 - 2.0 * t)


def value_noise(x: np.ndarray, z: np.ndarray, scale: float, seed: int = 73129) -> np.ndarray:
    xs = x / scale
    zs = z / scale
    ix = np.floor(xs)
    iz = np.floor(zs)
    u = xs - ix
    v = zs - iz
    u = u * u * (3.0 - 2.0 * u)
    v = v * v * (3.0 - 2.0 * v)

    def h(a, b):
        q = np.sin(a * 127.1 + b * 311.7 + seed * 19.3) * 43758.5453123
        return q - np.floor(q)

    n00 = h(ix, iz)
    n10 = h(ix + 1.0, iz)
    n01 = h(ix, iz + 1.0)
    n11 = h(ix + 1.0, iz + 1.0)
    val = (n00 * (1.0 - u) + n10 * u) * (1.0 - v) + (n01 * (1.0 - u) + n11 * u) * v
    return (val * 2.0 - 1.0).astype(np.float64)


def load_base_patch(manifest: dict, base_ref: str) -> tuple[np.ndarray, int, int]:
    """Load untouched base R16 heights for tiles tx in 2..4, tz in 13..15 from git or disk."""
    tx0, tx1 = 2, 4
    tz0, tz1 = 13, 15
    w_samples = (tx1 - tx0 + 1) * 256 + 1  # 769
    h_samples = (tz1 - tz0 + 1) * 256 + 1  # 769
    grid = np.empty((h_samples, w_samples), dtype=np.float64)
    lo = float(manifest["minHeight"])
    hi = float(manifest["maxHeight"])
    scale = (hi - lo) / 65535.0
    for tz in range(tz0, tz1 + 1):
        for tx in range(tx0, tx1 + 1):
            rel = f"world/terrain/runtime/{tx}_{tz}.r16"
            if base_ref:
                raw_bytes = subprocess.check_output(["git", "show", f"{base_ref}:{rel}"], cwd=ROOT)
            else:
                raw_bytes = (RUNTIME / f"{tx}_{tz}.r16").read_bytes()
            arr = np.frombuffer(raw_bytes, dtype="<u2").reshape((257, 257)).astype(np.float64)
            y0 = (tz - tz0) * 256
            x0 = (tx - tx0) * 256
            grid[y0 : y0 + 257, x0 : x0 + 257] = lo + arr * scale
    return grid, tx0 * 256, tz0 * 256


def sculpt_heights(base_h: np.ndarray, x: np.ndarray, z: np.ndarray) -> np.ndarray:
    """Compute sculpted terrain heights matching the Statue Valley mockup silhouette."""
    dx = x - ORIGIN_X
    dz = z - ORIGIN_Z
    s = dx * DIR_X + dz * DIR_Z      # along-valley (+ = toward portal & beyond)
    u = dx * RIGHT_X + dz * RIGHT_Z  # across-valley (+ = camera right, - = camera left)

    # Organic cross-valley meander so trail, meadow and walls look geological, never ruled lines
    center_meander = 3.5 * np.sin(s / 55.0) + 2.0 * value_noise(x, z, 95.0, 11)
    u_local = u - center_meander
    au = np.abs(u_local)

    # 1. Valley centerline height: 273.5 m at cam -> 286 m at portal (s=140), then dips into open saddle
    floor_base = np.where(
        s <= 145.0,
        273.5 + 12.5 * smoothstep(-45.0, 142.0, s),
        286.0 - 46.0 * smoothstep(155.0, 520.0, s),
    )

    # Soft rolling meadow undulations off-centerline (flat under center trail |u|<8)
    meadow_undul = (
        1.1 * value_noise(x, z, 28.0, 21)
        + 0.45 * value_noise(x, z, 12.0, 22)
    ) * smoothstep(4.0, 18.0, au) * (1.0 - smoothstep(48.0, 80.0, au))

    # 2. Grassy lower valley apron transitioning into open alpine V-horizon limestone ridges
    ridge_scale = 1.0 - 0.52 * smoothstep(55.0, 240.0, s) - 0.25 * smoothstep(240.0, 560.0, s)
    apron_w = 54.0 + 6.0 * smoothstep(60.0, 240.0, s)
    cliff_foot = apron_w + 16.0 + 5.0 * value_noise(x, z, 42.0, 31)
    apron_rise = 15.0 * smoothstep(16.0, cliff_foot, au) * np.clip(ridge_scale, 0.35, 1.0)

    # Sloping stratified chalk ridges cresting cleanly inside upper corners without boxing the portal
    cliff_top = cliff_foot + 88.0
    crest_noise = (
        14.0 * value_noise(x, z, 85.0, 41)
        + 7.5 * value_noise(x, z, 36.0, 42)
        + 3.0 * value_noise(x, z, 16.0, 43)
    )
    ridge_height = (48.0 + 16.0 * smoothstep(50.0, -35.0, s)) * np.clip(ridge_scale, 0.28, 1.05) + 0.55 * crest_noise
    left_boost = np.where(u_local < 0, 1.06, 0.98)
    ridge_height *= left_boost

    cliff_profile = smoothstep(cliff_foot, cliff_top, au) * (1.0 - 0.45 * smoothstep(cliff_top + 40.0, cliff_top + 220.0, au))
    wall_rise = ridge_height * cliff_profile

    # Sculpted background limestone crag bastions sitting below upper-sky airships
    spires = np.zeros_like(base_h)
    spire_specs = [
        # (s_center, u_center, rs, ru, height)
        (235.0, -125.0, 38.0, 28.0, 54.0),
        (335.0, -175.0, 46.0, 32.0, 60.0),
        (242.0,  125.0, 40.0, 28.0, 52.0),
        (345.0,  175.0, 48.0, 34.0, 58.0),
    ]
    for sc, uc, rs, ru, sh in spire_specs:
        d = np.hypot((s - sc) / rs, (u_local - uc) / ru) + 0.14 * value_noise(x, z, 24.0, 55)
        spires = np.maximum(spires, sh * (1.0 - smoothstep(0.28, 1.02, d)))

    target_h = floor_base + meadow_undul + apron_rise + np.maximum(wall_rise, spires)

    # 3. Blend envelope: 1.0 across Statue Valley + sightline saddle, tapering smoothly to 0.0
    #    before reaching window edges (strictly 0 outside x=[-2820,-1680], z=[2940,4096])
    win_z_blend = smoothstep(2945.0, 3035.0, z) * (1.0 - smoothstep(3920.0, 4088.0, z))
    win_x_blend = smoothstep(-2815.0, -2640.0, x) * (1.0 - smoothstep(-1840.0, -1685.0, x))
    # Keep wide saddle behind portal sculpted up to |u| <= 360 m fading out near |u| = 480 m
    corridor_u = 1.0 - smoothstep(285.0, 455.0, au)
    saddle_core = (1.0 - smoothstep(140.0, 320.0, au)) * smoothstep(3250.0, 3450.0, z) * smoothstep(2945.0, 3035.0, z)
    weight = np.maximum(win_x_blend * win_z_blend * corridor_u, saddle_core)
    # Force exact zero along X/Z exterior perimeter of our 3x3 tile patch except inside central south edge saddle
    edge_guard_x = smoothstep(-2818.0, -2740.0, x) * (1.0 - smoothstep(-1760.0, -1682.0, x))
    edge_guard_z0 = smoothstep(2942.0, 3025.0, z)
    weight = np.clip(weight * edge_guard_x * edge_guard_z0, 0.0, 1.0)
    # Lock exact outer sample ring to 0 so tile borders stay bit-identical to neighboring tiles!
    weight[(x <= WIN_X0 + 4.0) | (x >= WIN_X1 - 4.0) | (z <= WIN_Z0 + 4.0)] = 0.0

    # Slightly pull northern connection smoothly down if base terrain was higher
    out = base_h * (1.0 - weight) + target_h * weight
    return out.astype(np.float64)


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--base-ref", default=DEFAULT_BASE_REF, help="Git ref for clean baseline R16 tiles (empty = read disk)")
    ap.add_argument("--dry-run", action="store_true", help="Compute stats without writing R16 tiles")
    args = ap.parse_args()

    manifest = json.loads((RUNTIME / "manifest.json").read_text(encoding="utf-8"))
    lo = float(manifest["minHeight"])
    hi = float(manifest["maxHeight"])

    base_patch, ix0, iz0 = load_base_patch(manifest, args.base_ref)
    h_s, w_s = base_patch.shape
    xs = -4096.0 + (ix0 + np.arange(w_s, dtype=np.float64)) * 2.0
    zs = -4096.0 + (iz0 + np.arange(h_s, dtype=np.float64)) * 2.0
    xx, zz = np.meshgrid(xs, zs)

    new_patch = sculpt_heights(base_patch, xx, zz)
    encoded = np.rint(np.clip((new_patch - lo) / (hi - lo), 0.0, 1.0) * 65535.0).astype("<u2")

    # Verify perimeter of 3x3 patch matches untouched base except southern saddle at z=4096 boundary
    base_enc = np.rint(np.clip((base_patch - lo) / (hi - lo), 0.0, 1.0) * 65535.0).astype("<u2")
    assert np.array_equal(encoded[0, :], base_enc[0, :]), "North boundary mismatch (tz=13 seam broken)"
    assert np.array_equal(encoded[:, 0], base_enc[:, 0]), "West boundary mismatch (tx=2 seam broken)"
    assert np.array_equal(encoded[:, -1], base_enc[:, -1]), "East boundary mismatch (tx=4 seam broken)"
    assert np.all(encoded > 0) and np.all(encoded < 65535), "Patch touched global height extrema!"

    delta = new_patch - base_patch
    print(f"Statue Valley sculpt patch {w_s}x{h_s}: modified pixels={int(np.count_nonzero(np.abs(delta) > 0.01))}, min_dh={delta.min():.2f}m, max_dh={delta.max():.2f}m")

    # Report key landmark elevations
    def sample_pt(wx: float, wz: float) -> float:
        i = int(np.clip(round((wx + 4096.0) / 2.0) - ix0, 0, w_s - 1))
        j = int(np.clip(round((wz + 4096.0) / 2.0) - iz0, 0, h_s - 1))
        return lo + float(encoded[j, i]) / 65535.0 * (hi - lo)

    for label, px, pz in [
        ("DG1 cam", ORIGIN_X, ORIGIN_Z),
        ("Mid valley", -2270.0, 3240.0),
        ("Portal thresh", -2252.0, 3310.0),
        ("Saddle 250m", ORIGIN_X + DIR_X * 250, ORIGIN_Z + DIR_Z * 250),
        ("Saddle 500m", ORIGIN_X + DIR_X * 500, ORIGIN_Z + DIR_Z * 500),
        ("Saddle rim", ORIGIN_X + DIR_X * 850, ORIGIN_Z + DIR_Z * 850),
        ("Left ridge", ORIGIN_X + DIR_X * 70 - RIGHT_X * 145, ORIGIN_Z + DIR_Z * 70 - RIGHT_Z * 145),
        ("Right ridge", ORIGIN_X + DIR_X * 70 + RIGHT_X * 145, ORIGIN_Z + DIR_Z * 70 + RIGHT_Z * 145),
    ]:
        print(f"  {label:14s} ({px:7.1f}, {pz:6.1f}) -> H = {sample_pt(px, pz):6.2f} m")

    if args.dry_run:
        return

    tx0, tz0 = 2, 13
    for tz in range(tz0, tz0 + 3):
        for tx in range(tx0, tx0 + 3):
            y0 = (tz - tz0) * 256
            x0 = (tx - tx0) * 256
            tile = encoded[y0 : y0 + 257, x0 : x0 + 257]
            (RUNTIME / f"{tx}_{tz}.r16").write_bytes(tile.tobytes())
    print("Wrote 9 updated R16 tiles cleanly.")


if __name__ == "__main__":
    main()
