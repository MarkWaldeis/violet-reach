#!/usr/bin/env python3
"""Deterministic scene assembly for Dornengang Statue Valley (image.png faithful rebuild).

Updates:
- world/placements.json (idempotently replaces only placements inside x in [-2650, -1850], z in [2960, 3650])
- world/slice.json (syncs Dornengang crystal_glows and fire_glows while preserving Spiegelsee glows)
- world/bookmarks.json (upserts DG1, DG2, DG3 cleanly)
"""
from __future__ import annotations

import json
import math
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[2]
WORLD = ROOT / "world"
TERRAIN_DIR = WORLD / "terrain" / "runtime"

ZONE_MIN_X, ZONE_MAX_X = -2650.0, -1850.0
ZONE_MIN_Z, ZONE_MAX_Z = 2960.0, 3650.0

# Valley basis from DG1 (-2287, 3174) -> Portal (-2252, 3310)
ORIGIN_X = -2287.0
ORIGIN_Z = 3174.0
FX = 0.2500
FZ = 0.9682458365518543
RX = -FZ  # viewer right in world XZ (+ = right, - = left)
RZ = FX

# Plinth top Y at scale=1.0 verified from web/public/assets/plinth_stepped_white_a.glb
PLINTH_TOP_Y = 1.103


class TerrainSampler:
    """Bilinear sampler over runtime 16-bit terrain tiles."""

    def __init__(self, terrain_dir: Path) -> None:
        m = json.loads((terrain_dir / "manifest.json").read_text(encoding="utf-8"))
        self.tile_m = float(m["tileSize"])
        self.ox = float(m["originX"])
        self.oz = float(m["originZ"])
        self.ts = int(m["samples"])
        self.tx_max = int(m["tilesX"]) - 1
        self.tz_max = int(m["tilesZ"]) - 1
        self.hmin = float(m["minHeight"])
        self.hmax = float(m["maxHeight"])
        self.tiles: dict[tuple[int, int], np.ndarray] = {}
        self.terrain_dir = terrain_dir

    def height(self, x: float, z: float) -> float:
        tx = max(0, min(self.tx_max, int((x - self.ox) / self.tile_m)))
        tz = max(0, min(self.tz_max, int((z - self.oz) / self.tile_m)))
        if (tx, tz) not in self.tiles:
            raw = (self.terrain_dir / f"{tx}_{tz}.r16").read_bytes()
            self.tiles[(tx, tz)] = np.frombuffer(raw, dtype="<u2").reshape(self.ts, self.ts)
        u = ((x - self.ox) - tx * self.tile_m) / self.tile_m * (self.ts - 1)
        v = ((z - self.oz) - tz * self.tile_m) / self.tile_m * (self.ts - 1)
        i0 = max(0, min(self.ts - 2, int(u)))
        j0 = max(0, min(self.ts - 2, int(v)))
        fu = u - i0
        fv = v - j0
        a = self.tiles[(tx, tz)]
        val = (
            a[j0, i0] * (1.0 - fu) * (1.0 - fv)
            + a[j0, i0 + 1] * fu * (1.0 - fv)
            + a[j0 + 1, i0] * (1.0 - fu) * fv
            + a[j0 + 1, i0 + 1] * fu * fv
        )
        return self.hmin + float(val) / 65535.0 * (self.hmax - self.hmin)


def pt(u: float, s: float) -> tuple[float, float]:
    """Convert valley-local (u forward, s right) to world (x, z)."""
    return round(ORIGIN_X + u * FX + s * RX, 2), round(ORIGIN_Z + u * FZ + s * RZ, 2)


def yaw_neg_y_front(dx: float, dz: float) -> float:
    """Three.js rotation.y aligning Blender -Y front (local +Z) with world (dx, dz)."""
    return round(math.atan2(dx, dz), 3)


def yaw_plus_x_door(dx: float, dz: float) -> float:
    """Three.js rotation.y aligning Blender +X tent doorway with world (dx, dz)."""
    return round(math.atan2(dx, dz) - math.pi / 2.0, 3)


def yaw_toward(x0: float, z0: float, tx: float, tz: float, mode: str = "neg_y") -> float:
    dx, dz = tx - x0, tz - z0
    return yaw_plus_x_door(dx, dz) if mode == "plus_x" else yaw_neg_y_front(dx, dz)


def min_dist_to_polyline(x: float, z: float, pts: list[list[float]]) -> float:
    best = 1e9
    for i in range(len(pts) - 1):
        ax, az = pts[i]
        bx, bz = pts[i + 1]
        vx, vz = bx - ax, bz - az
        len2 = vx * vx + vz * vz
        t = 0.0 if len2 < 1e-9 else max(0.0, min(1.0, ((x - ax) * vx + (z - az) * vz) / len2))
        d = math.hypot(x - (ax + t * vx), z - (az + t * vz))
        if d < best:
            best = d
    return best


def main() -> None:
    terrain = TerrainSampler(TERRAIN_DIR)
    slice_doc = json.loads((WORLD / "slice.json").read_text(encoding="utf-8"))
    placements_doc = json.loads((WORLD / "placements.json").read_text(encoding="utf-8"))
    bookmarks_doc = json.loads((WORLD / "bookmarks.json").read_text(encoding="utf-8"))

    valley_path = next(p for p in slice_doc["paths"] if any(ZONE_MIN_X <= pt0[0] <= ZONE_MAX_X and ZONE_MIN_Z <= pt0[1] <= ZONE_MAX_Z for pt0 in p["polyline"]))
    trail_pts = valley_path["polyline"]

    # Keep all Spiegelsee / outside placements intact
    base_placements = [
        p
        for p in placements_doc["placements"]
        if not ("x" in p and ZONE_MIN_X <= p["x"] <= ZONE_MAX_X and ZONE_MIN_Z <= p["z"] <= ZONE_MAX_Z)
    ]

    sv: list[dict] = []

    def add(asset: str, x: float, z: float, yaw: float, scale: float, y_offset: float | None = None,
            pitch: float | None = None, roll: float | None = None, check_trail: bool = True) -> dict:
        if check_trail:
            d = min_dist_to_polyline(x, z, trail_pts)
            if d < 1.35:
                raise ValueError(f"Asset {asset} at ({x}, {z}) too close to trail center ({d:.2f} m)")
        item: dict = {"asset": asset, "x": round(x, 2), "z": round(z, 2), "yaw": round(yaw, 3), "scale": round(scale, 3)}
        if y_offset is not None and abs(y_offset) > 1e-4:
            item["y_offset"] = round(y_offset, 3)
        if pitch is not None and abs(pitch) > 1e-4:
            item["pitch"] = round(pitch, 3)
        if roll is not None and abs(roll) > 1e-4:
            item["roll"] = round(roll, 3)
        sv.append(item)
        return item

    # 1. Hero Trilithon Portal at (-2252, 3310) facing DG1 viewer
    px_port, pz_port = -2252.0, 3310.0
    add("portal_trilithon_violet_a", px_port, pz_port, yaw_neg_y_front(-FX, -FZ), 2.02, y_offset=-0.35, check_trail=False)

    # Chalk boulders & scree flanking portal feet
    portal_rocks = [
        ("scree_pile_a", -2252.0 - 21.0 * RX, 3310.0 - 21.0 * RZ, 1.35, 1.9, -0.35),
        ("scree_pile_a", -2252.0 + 21.0 * RX, 3310.0 + 21.0 * RZ, -0.8, 1.85, -0.35),
        ("boulder_chalk_a", -2252.0 - 16.5 * RX - 4.0 * FX, 3310.0 - 16.5 * RZ - 4.0 * FZ, 0.7, 1.55, -0.25),
        ("boulder_chalk_a", -2252.0 + 16.5 * RX - 3.5 * FX, 3310.0 + 16.5 * RZ - 3.5 * FZ, -1.2, 1.45, -0.25),
        ("boulder_chalk_c", -2252.0 - 12.0 * RX + 3.0 * FX, 3310.0 - 12.0 * RZ + 3.0 * FZ, 2.2, 1.25, -0.20),
        ("boulder_chalk_c", -2252.0 + 12.5 * RX + 2.5 * FX, 3310.0 + 12.5 * RZ + 2.5 * FZ, -2.1, 1.30, -0.20),
    ]
    for asset, x, z, yw, sc, yo in portal_rocks:
        add(asset, x, z, yw, sc, y_offset=yo)

    # 2. Stratified white chalk cliffs lining left & right ridges + background limestone pillars
    # Long face of cliff_chalk_wall_a/b sits on +/-Z (Blender +/-Y), so yaw=atan2(inward_x, inward_z)
    inward_left_yaw = yaw_neg_y_front(RX, RZ)
    inward_right_yaw = yaw_neg_y_front(-RX, -RZ)
    cliff_specs = [
        # Left foreground -> mid -> far stratified fins tilted back into alpine slope
        ("cliff_chalk_corner_a", 24.0, -64.0, inward_left_yaw + 0.18, 1.25, -10.5, 0.08, -0.26),
        ("cliff_chalk_wall_a", 54.0, -76.0, inward_left_yaw + 0.08, 1.40, -11.5, 0.06, -0.28),
        ("cliff_chalk_wall_b", 88.0, -84.0, inward_left_yaw - 0.10, 1.50, -12.5, 0.05, -0.24),
        ("cliff_chalk_wall_a", 124.0, -90.0, inward_left_yaw - 0.04, 1.55, -13.0, 0.04, -0.22),
        # Right foreground -> mid -> far stratified fins tilted back into alpine slope
        ("cliff_chalk_corner_a", 26.0, 64.0, inward_right_yaw - 0.22, 1.25, -10.5, 0.08, 0.26),
        ("cliff_chalk_wall_b", 58.0, 74.0, inward_right_yaw - 0.08, 1.40, -11.5, 0.06, 0.26),
        ("cliff_chalk_wall_a", 92.0, 82.0, inward_right_yaw + 0.10, 1.50, -12.5, 0.05, 0.24),
        ("cliff_chalk_wall_b", 128.0, 90.0, inward_right_yaw + 0.05, 1.50, -13.0, 0.04, 0.22),
    ]
    for asset, u, s, yw, sc, yo, pch, rl in cliff_specs:
        x, z = pt(u, s)
        add(asset, x, z, yw, sc, y_offset=yo, pitch=pch, roll=rl)

    # Tall background limestone spire bastions left & right (center |s| < 52 stays open sky)
    pillar_specs = [
        (165.0, -76.0, inward_left_yaw + 0.25, 1.35, -8.5),
        (215.0, -96.0, inward_left_yaw - 0.20, 1.55, -9.5),
        (258.0, -68.0, inward_left_yaw + 0.10, 1.25, -7.5),
        (170.0, 80.0, inward_right_yaw - 0.25, 1.35, -8.5),
        (225.0, 100.0, inward_right_yaw + 0.20, 1.60, -9.5),
        (265.0, 68.0, inward_right_yaw - 0.12, 1.20, -7.5),
    ]
    for u, s, yw, sc, yo in pillar_specs:
        x, z = pt(u, s)
        add("rock_pillar_chalk_a", x, z, yw, sc, y_offset=yo)

    # 3. Monumental Statues on Stepped Plinths + Kneeling Praying Colossus
    standing_specs = [
        # (u, s, plinth_scale, statue_scale, target_u, target_s)
        (25.0, -13.5, 1.85, 1.50, 14.0, 6.0),   # Left hero giant looking inward-SE
        (26.0, 14.0, 1.85, 1.50, 14.0, -6.0),   # Right hero giant looking inward-SW
        (44.0, -11.5, 1.45, 1.20, 34.0, 4.0),   # Left mid standing
        (46.0, 11.5, 1.40, 1.15, 36.0, -4.0),   # Right mid standing
    ]
    plinth_centers: list[tuple[float, float]] = []
    for u, s, p_sc, st_sc, tu, ts in standing_specs:
        sx, sz = pt(u, s)
        plinth_centers.append((sx, sz))
        tx, tz = pt(tu, ts)
        st_yaw = yaw_toward(sx, sz, tx, tz, "neg_y")
        add("plinth_stepped_white_a", sx, sz, st_yaw, p_sc, y_offset=-0.06)
        stack_y = PLINTH_TOP_Y * p_sc - 0.08
        add("statue_hooded_standing_a", sx, sz, st_yaw, st_sc, y_offset=stack_y)

    # Right mid-far kneeling praying colossus holding glowing crystal
    px_pray, pz_pray = pt(60.0, 8.2)
    tx_pray, tz_pray = pt(50.0, -4.0)
    add("statue_hooded_praying_a", px_pray, pz_pray, yaw_toward(px_pray, pz_pray, tx_pray, tz_pray, "neg_y"), 2.25, y_offset=-0.05)

    def check_plinth_clear(asset: str, x: float, z: float, min_clear: float = 4.2) -> None:
        for px0, pz0 in plinth_centers:
            if math.hypot(x - px0, z - pz0) < min_clear:
                raise ValueError(f"Camp prop {asset} at ({x}, {z}) too close to statue plinth ({px0}, {pz0})")

    # 4. Left & Right Expedition Camps (tents, banners, glowing crystal braziers, campfires, crates & chests)
    # Doors of tent_violet_* lie along +/-X; orient open doorway visibly toward viewer/trail
    tents = [
        ("tent_violet_ridge_a", 16.5, -9.8, 12.0, -3.5, 1.15),
        ("tent_violet_ridge_a", 16.5, 9.2, 12.0, 3.0, 1.15),
        ("tent_violet_small_a", 29.0, -5.8, 22.0, -1.0, 1.05),
        ("tent_violet_small_a", 34.5, -14.5, 27.0, -6.0, 1.0),
        ("tent_violet_small_a", 35.5, -5.8, 29.0, -1.5, 0.95),
        ("tent_violet_small_a", 28.5, 6.2, 22.0, 1.0, 1.05),
    ]
    for asset, u, s, tu, ts, sc in tents:
        x, z = pt(u, s)
        check_plinth_clear(asset, x, z)
        tx, tz = pt(tu, ts)
        add(asset, x, z, yaw_toward(x, z, tx, tz, "plus_x"), sc, y_offset=-0.04)

    # Tall purple expedition sigil banners framing both sides behind hero statues/tents
    for u, s, sc in [(31.5, -12.8, 1.18), (33.5, 12.5, 1.18)]:
        bx, bz = pt(u, s)
        add("banner_pole_violet_sigil_a", bx, bz, yaw_toward(bx, bz, ORIGIN_X, ORIGIN_Z, "neg_y"), sc, y_offset=-0.05)

    # Campfires & Glowing Crystal Braziers (record coordinates for slice.json light_columns/crystal_glows/fire_glows!)
    crystal_glows_dg: list[dict] = []
    fire_glows_dg: list[dict] = []

    # Foreground left campfire + crystal altar + crate stack + pedestal brazier
    lx_fire, lz_fire = pt(13.8, -7.8)
    add("campfire_stone_pit_a", lx_fire, lz_fire, 0.35, 1.1, y_offset=-0.04)
    fire_glows_dg.append({"id": "dg_fire_left", "x": lx_fire, "z": lz_fire, "y_offset": 0.42, "radius": 0.65, "height": 0.95, "intensity": 1.35, "light": True, "light_radius": 11.0, "light_intensity": 2.4})

    rx_fire, rz_fire = pt(13.8, 8.4)
    add("campfire_stone_pit_a", rx_fire, rz_fire, -0.55, 1.1, y_offset=-0.04)
    fire_glows_dg.append({"id": "dg_fire_right", "x": rx_fire, "z": rz_fire, "y_offset": 0.42, "radius": 0.65, "height": 0.95, "intensity": 1.35, "light": True, "light_radius": 11.0, "light_intensity": 2.4})

    lx_altar, lz_altar = pt(14.2, -5.8)
    add("brazier_crystal_altar_a", lx_altar, lz_altar, yaw_neg_y_front(-FX, -FZ), 1.08, y_offset=-0.04)
    crystal_glows_dg.append({"id": "dg_altar_left", "x": lx_altar, "z": lz_altar, "y_offset": 1.05, "radius": 1.35, "intensity": 0.55, "violet": 0.95, "light": True, "light_radius": 11.0, "light_intensity": 1.65})

    rx_crate_br, rz_crate_br = pt(13.2, 6.2)
    add("brazier_crystal_crate_a", rx_crate_br, rz_crate_br, yaw_toward(rx_crate_br, rz_crate_br, ORIGIN_X, ORIGIN_Z, "neg_y"), 1.08, y_offset=-0.04)
    crystal_glows_dg.append({"id": "dg_crate_brazier_right", "x": rx_crate_br, "z": rz_crate_br, "y_offset": 1.08, "radius": 1.35, "intensity": 0.55, "violet": 0.95, "light": True, "light_radius": 11.0, "light_intensity": 1.65})

    # Pedestal braziers stepping along both sides of the winding trail (halos without extra point lights)
    pedestal_locs = [
        ("dg_pedestal_left_fg", 21.0, -4.4, 1.10),
        ("dg_pedestal_right_fg", 22.8, 3.8, 1.10),
        ("dg_pedestal_left_mid", 48.0, -6.2, 1.08),
        ("dg_pedestal_left_far", 65.0, -5.0, 1.05),
        ("dg_pedestal_right_far", 76.0, 5.2, 1.05),
        ("dg_pedestal_left_portal", 88.0, -4.4, 1.02),
    ]
    for pid, u, s, sc in pedestal_locs:
        px, pz = pt(u, s)
        add("brazier_crystal_pedestal_a", px, pz, yaw_toward(px, pz, ORIGIN_X, ORIGIN_Z, "neg_y"), sc, y_offset=-0.05)
        crystal_glows_dg.append({"id": pid, "x": px, "z": pz, "y_offset": 1.25 * sc, "radius": 1.3 * sc, "intensity": 0.44, "violet": 0.95, "light": False})

    # Subtle glow halo at praying statue cupped crystal
    crystal_glows_dg.append({"id": "dg_praying_crystal", "x": px_pray, "z": pz_pray, "y_offset": 4.2, "radius": 1.8, "intensity": 0.42, "violet": 0.96, "light": False})

    # Crates & chests in camp foregrounds
    cargo = [
        ("crate_stack_camp_a", 13.4, -3.9, 10.0, 0.0, 0.92),
        ("crate_wood_weathered_a", 15.2, -4.6, 12.0, -1.0, 1.0),
        ("chest_wood_camp_a", 14.2, 4.9, 10.0, 1.0, 1.08),
        ("crate_wood_weathered_a", 15.4, 5.8, 12.0, 2.0, 1.02),
        ("crate_stack_camp_a", 16.5, 4.4, 12.0, 0.0, 0.88),
        ("crate_wood_weathered_a", 25.5, 4.9, 21.0, 1.0, 0.96),
    ]
    for asset, u, s, tu, ts, sc in cargo:
        x, z = pt(u, s)
        check_plinth_clear(asset, x, z)
        tx, tz = pt(tu, ts)
        add(asset, x, z, yaw_toward(x, z, tx, tz, "neg_y"), sc, y_offset=-0.03)

    # 5. Trailside marker stones & small valley chalk boulders
    markers = [
        ("marker_stone_white_a", 19.0, -3.2, 0.4, 1.05),
        ("marker_stone_white_a", 29.0, 3.3, 1.2, 0.95),
        ("marker_stone_white_a", 38.5, -3.5, -0.7, 1.0),
        ("marker_stone_white_a", 54.0, 3.6, 0.9, 1.05),
        ("marker_stone_white_a", 72.0, -3.5, -1.3, 1.1),
        ("marker_stone_white_a", 92.0, 3.6, 0.2, 1.15),
        ("marker_stone_white_a", 112.0, -3.6, -0.4, 1.1),
        ("boulder_chalk_c", 19.5, 10.8, 0.8, 0.72),
        ("boulder_chalk_c", 19.5, -11.5, -1.1, 0.85),
        ("boulder_chalk_c", 33.5, 9.2, 2.0, 0.90),
        ("boulder_chalk_a", 52.0, -14.5, 0.4, 0.95),
        ("boulder_chalk_a", 78.0, 14.0, -0.9, 1.05),
    ]
    for asset, u, s, yw, sc in markers:
        x, z = pt(u, s)
        add(asset, x, z, yw, sc, y_offset=-0.05)

    # 6. Lush lavender bloom clusters framing bottom corners, tent flanks & statue plinths
    bushes = [
        # Bottom-left & bottom-right foreground corner framing (never block center trail)
        (8.2, -5.2, 0.3, 1.45), (9.6, -6.5, 1.5, 1.65), (11.2, -7.8, -0.8, 1.35),
        (10.2, -4.2, 2.2, 1.25), (12.2, -9.2, 0.7, 1.50), (15.5, -12.4, 0.9, 1.45), (18.2, -13.6, -1.4, 1.35),
        (8.4, 5.2, -0.5, 1.45), (9.8, 6.4, 1.8, 1.65), (11.2, 7.6, 0.4, 1.35),
        (10.5, 4.2, -2.0, 1.25), (12.2, 9.4, -1.1, 1.50), (15.5, 11.8, 1.1, 1.45), (18.8, 13.8, -0.6, 1.35),
        # Around statue bases, banners & camps
        (21.5, -12.2, 0.6, 1.35), (27.8, -11.8, 2.4, 1.40), (30.5, -14.5, -1.1, 1.25),
        (22.5, 12.6, -0.7, 1.35), (28.5, 12.2, 1.7, 1.40), (32.5, 14.2, 0.2, 1.25),
        (35.0, -7.2, 1.3, 1.20), (39.5, -12.0, -1.6, 1.25),
        (41.5, 8.8, 0.8, 1.20), (48.0, 13.2, -2.3, 1.25),
        # Scatter further up valley meadows
        (55.0, -9.8, 1.9, 1.25), (64.0, 11.5, -0.4, 1.30), (74.0, -11.0, 2.7, 1.25),
        (86.0, 10.5, -1.8, 1.20),
    ]
    for u, s, yw, sc in bushes:
        x, z = pt(u, s)
        add("bush_lavender_bloom_a", x, z, yw, sc, y_offset=-0.04)

    # 7. Three hovering bio-chitin saucer skyships cleanly framed in upper valley sky
    skyships = [
        ("skyship_saucer_large_a", 115.0, -31.0, yaw_neg_y_front(RX, RZ) + 0.35, 1.05, 324.0),
        ("skyship_saucer_large_a", 148.0, 29.0, yaw_neg_y_front(-RX, -RZ) - 0.35, 0.72, 340.0),
        ("skyship_saucer_small_a", 200.0, 55.0, yaw_neg_y_front(-RX, -RZ) + 0.20, 1.05, 336.0),
    ]
    for asset, u, s, yw, sc, target_world_y in skyships:
        x, z = pt(u, s)
        gh = terrain.height(x, z)
        add(asset, x, z, yw, sc, y_offset=target_world_y - gh, pitch=0.02, roll=0.02 if s < 0 else -0.02, check_trail=False)

    placements_doc["placements"] = base_placements + sv
    (WORLD / "placements.json").write_text(json.dumps(placements_doc, indent=2) + "\n", encoding="utf-8")

    # Sync slice.json crystal_glows (keep 5 Spiegelsee glows) and fire_glows
    base_crystal_glows = [g for g in slice_doc["effects"].get("crystal_glows", []) if not g["id"].startswith("dg_")]
    slice_doc["effects"]["crystal_glows"] = base_crystal_glows + crystal_glows_dg
    slice_doc["effects"]["fire_glows"] = fire_glows_dg
    (WORLD / "slice.json").write_text(json.dumps(slice_doc, indent=2) + "\n", encoding="utf-8")

    # Upsert DG1, DG2, DG3 bookmarks cleanly
    dg_yaw = round(math.atan2(-FX, -FZ), 4)  # -2.8888 rad looking SSE along F toward (-2252, 3310)
    ox2, oz2 = pt(-18.0, 0.0)
    ox3, oz3 = pt(34.0, -2.5)
    dg_bookmarks = [
        {
            "id": "DG1",
            "label": "Dornengang Südpassage (Statue Valley) — exakter Mockup-Blick auf Portal, Statuen, Lager & Luftschiffe",
            "mode": "walk",
            "x": -2287.0,
            "z": 3174.0,
            "agl": 2.15,
            "yaw": dg_yaw,
            "pitch": 0.06,
            "fov": 52,
            "references": [],
            "focus": "Komplette Statue-Valley-Komposition: Zeltlager, Lagerfeuer, Kristall-Altäre, vier Steinstatuen auf Sockeln, kniender Beter, violetter Lichtstrahl am Trilithon-Portal und drei schwebende Luftschiffe.",
        },
        {
            "id": "DG2",
            "label": "Dornengang Statue Valley — Weitwinkel-Übersicht über Tal, Kreiderücken und Lager",
            "mode": "fly",
            "x": ox2,
            "z": oz2,
            "agl": 26.0,
            "yaw": dg_yaw,
            "pitch": -0.14,
            "fov": 57,
            "references": [],
            "focus": "Übersicht über Talkessel, Kreidefelsen-Flanken, Lageraufbau und den Pfad zum Portal.",
        },
        {
            "id": "DG3",
            "label": "Dornengang Statue Valley — Nahansicht Mittelpass mit Statuen und kniendem Koloss",
            "mode": "walk",
            "x": ox3,
            "z": oz3,
            "agl": 2.0,
            "yaw": round(dg_yaw + 0.08, 4),
            "pitch": 0.06,
            "fov": 55,
            "references": [],
            "focus": "Detailprüfung der Statuen auf Stufensockeln, Banner-Sigille, kniender Beter-Koloss und Trilithon-Portal.",
        },
    ]
    kept_bookmarks = [b for b in bookmarks_doc["bookmarks"] if b["id"] not in {"DG1", "DG2", "DG3"}]
    bookmarks_doc["bookmarks"] = kept_bookmarks + dg_bookmarks
    (WORLD / "bookmarks.json").write_text(json.dumps(bookmarks_doc, indent=2) + "\n", encoding="utf-8")

    print(
        f"Statue Valley placed cleanly: {len(sv)} placements, "
        f"{len(crystal_glows_dg)} dg crystal_glows, {len(fire_glows_dg)} dg fire_glows, 3 bookmarks (DG1-DG3)."
    )


if __name__ == "__main__":
    main()
