#!/usr/bin/env python3
"""Offline visible-instance / triangle estimator for far vegetation and slice grove fill.

Mirrors the runtime culling rules of ``web/explore/src/far-vegetation.ts`` (3D distance
cut, optional priority thinning, frustum sphere test, bark only inside trunkDistance) and
the slice InstanceAssets tree LOD selection of ``instance-lod.ts`` (lodDistances with the
slice.json asset_options, aerial LOD scaling, per-instance size/jitter factors are folded
into a mean factor).  Occlusion is ignored, exactly as at runtime.  It never writes world
data; it prints a table for bookmark/route poses so before/after numbers can be compared.

Usage::

    python tools/world/farveg_cost.py --farveg web/explore/public/farveg/farveg.json \
        [--groves web/explore/public/farveg/groves.json]
"""
from __future__ import annotations

import argparse
import json
import math
from pathlib import Path

import numpy as np

import build_farveg as fv

ROOT = fv.ROOT
FOV_DEG = 57.0
ASPECT = 16.0 / 9.0
VIEWPORT_HEIGHT = 1080.0

# Exported LOD triangle counts (bark, foliage) measured from web/public/assets/*.glb.
TREE_LOD_TRIS = {
    "tree_oak_a": [(1943, 1872), (293, 936), (103, 438), (30, 126)],
    "tree_beech_a": [(424, 2276), (220, 880), (84, 336), (28, 108)],
    "tree_willow_a": [(875, 1720), (199, 780), (75, 300), (27, 108)],
    "tree_ancient_a": [(2071, 3217), (398, 1600), (147, 600), (42, 174)],
    # coarse bush bark LOD1/LOD2 is dropped at runtime (oversizedLowLodBark)
    "bush_lush_a": [(282, 1405), (0, 374), (0, 204), (27, 60)],
}
# LOD0 bounding-box diagonals in metres (lodDistances uses this "size").
TREE_SIZE = {"tree_oak_a": 20.1, "tree_beech_a": 19.5, "tree_willow_a": 14.9, "tree_ancient_a": 19.9, "bush_lush_a": 4.7}
CROWN_RADIUS = {"tree_oak_a": 7.5, "tree_beech_a": 7.2, "tree_willow_a": 6.0, "tree_ancient_a": 7.8, "bush_lush_a": 2.0}


def camera_basis(yaw: float, pitch: float):
    forward = np.array([-math.sin(yaw) * math.cos(pitch), math.sin(pitch), -math.cos(yaw) * math.cos(pitch)])
    right = np.array([math.cos(yaw), 0.0, -math.sin(yaw)])
    up = np.cross(right, forward)
    return forward, right, up


def in_frustum(points: np.ndarray, radius: np.ndarray, cam: np.ndarray, yaw: float, pitch: float) -> np.ndarray:
    f, r, u = camera_basis(yaw, pitch)
    v = points - cam
    zc, xc, yc = v @ f, v @ r, v @ u
    tv = math.tan(math.radians(FOV_DEG) / 2)
    th = tv * ASPECT
    ok = zc > -radius
    ok &= np.abs(xc) - zc * th <= radius * math.sqrt(1 + th * th)
    ok &= np.abs(yc) - zc * tv <= radius * math.sqrt(1 + tv * tv)
    return ok


def lod_distances(asset: str, options: dict, agl: float) -> list[float]:
    size = TREE_SIZE[asset] * float(options.get("lodScale", 1.0))
    levels = len(TREE_LOD_TRIS[asset])
    max_d = float(options.get("maxDistance", TREE_SIZE[asset] * 40))
    ratio = float(options.get("lodRatio", 3))
    focal = VIEWPORT_HEIGHT / (2 * math.tan(math.radians(FOV_DEG) / 2))
    d = [max_d if i == levels - 1 else min(max_d, size * focal / (180 / ratio ** i)) for i in range(levels)]
    t = max(0.0, min(1.0, (agl - 40) / 100))
    factor = 1 + t * t * (3 - 2 * t) * (float(options.get("aerialLODScale", 1.0)) - 1)
    return [x if i in (0, levels - 1) else max(d[0], min(d[-1], x * factor)) for i, x in enumerate(d)]


def horizon_table(env, cam: np.ndarray, max_distance=3800.0, bins=360, near_step=12.0, growth=0.03):
    """Numpy mirror of TerrainHorizon (far-vegetation.ts) on the full-resolution heightfield."""
    radii = []
    r = near_step
    while r <= max_distance:
        radii.append(r)
        r += near_step + growth * r
    radii = np.array(radii)
    a = (np.arange(bins) + 0.5) / bins * 2 * math.pi
    xs = cam[0] + np.cos(a)[:, None] * radii[None, :]
    zs = cam[2] + np.sin(a)[:, None] * radii[None, :]
    h = fv.sample_grid_bilinear(env.heightfield, xs.ravel(), zs.ravel()).reshape(xs.shape)
    t = (h - cam[1]) / radii[None, :]
    return radii, np.maximum.accumulate(t, axis=1)


def horizon_occluded(table, cam, x, top, z, min_distance=350.0, safety=30.0, margin=0.004):
    radii, hor = table
    bins = hor.shape[0]
    dx, dz = x - cam[0], z - cam[2]
    d = np.hypot(dx, dz)
    k = np.searchsorted(radii, d - safety, side="right") - 1
    a = np.mod(np.arctan2(dz, dx) / (2 * math.pi), 1.0)
    b = np.minimum(bins - 1, np.floor(a * bins).astype(int))
    kk = np.maximum(k, 0)
    h = np.minimum(np.minimum(hor[(b - 1) % bins, kk], hor[b, kk]), hor[(b + 1) % bins, kk])
    return (d >= min_distance) & (k >= 0) & ((top - cam[1]) / np.maximum(d, 1e-6) < h - margin)


def farveg_cost(instances: list[dict], cam: np.ndarray, yaw: float, pitch: float, max_distance=3800.0, trunk_distance=1400.0, priority_cut=0.0, horizon=None):
    if not instances:
        return 0, 0
    pts = np.array([[p["x"], p["y"], p["z"]] for p in instances])
    variants = [p["variant"] for p in instances]
    scale = np.array([p["scale"] for p in instances])
    pri = np.array([p["priority"] for p in instances])
    radius = np.array([CROWN_RADIUS[v] for v in variants]) * scale
    dist = np.linalg.norm(pts - cam, axis=1)
    ok = dist <= max_distance
    if priority_cut > 0:
        t = np.clip((dist - max_distance * 0.55) / (max_distance * 0.45), 0, 1)
        ok &= (dist <= max_distance * 0.55) | (pri >= t * priority_cut)
    ok &= in_frustum(pts, radius, cam, yaw, pitch)
    if horizon is not None:
        ok &= ~horizon_occluded(horizon, cam, pts[:, 0], pts[:, 1] + 15.0 * scale, pts[:, 2])
    tris = 0
    for i in np.flatnonzero(ok):
        bark, leaf = TREE_LOD_TRIS[variants[i]][3]
        tris += leaf + (bark if dist[i] <= trunk_distance and scale[i] >= 0.75 else 0)
    return int(ok.sum()), int(tris)


def slice_cost(instances: list[dict], cam: np.ndarray, yaw: float, pitch: float, agl: float, asset_options: dict, old_reflection: bool = False):
    if not instances:
        return 0, 0, 0
    visible = tris = shadow_lod0 = 0
    by_asset: dict[str, list[dict]] = {}
    for p in instances:
        by_asset.setdefault(p["asset"], []).append(p)
    for asset, items in by_asset.items():
        opts = asset_options.get(asset, {})
        dists = lod_distances(asset, opts, agl)
        pts = np.array([[p["x"], p["y"], p["z"]] for p in items])
        scale = np.array([p.get("scale", 1.0) for p in items])
        radius = CROWN_RADIUS[asset] * scale
        dist = np.linalg.norm(pts - cam, axis=1)
        ok = in_frustum(pts, radius, cam, yaw, pitch) & (dist <= dists[-1])
        for i in np.flatnonzero(ok):
            lod = 0
            while lod < len(dists) and dist[i] > dists[lod] * scale[i]:
                lod += 1
            lod = min(lod, len(dists) - 1)
            bark, leaf = TREE_LOD_TRIS[asset][lod]
            tris += bark + leaf
            if asset.startswith("tree_"):
                # LOD0 trees cast shadows through the LOD1 proxy (instance-assets.ts, shadowLODs 1)
                if lod == 0:
                    tris += sum(TREE_LOD_TRIS[asset][1])
                if old_reflection:
                    # before: LOD>=1 main meshes joined the reflection layer, LOD0 used a LOD1 proxy
                    tris += bark + leaf if lod >= 1 else sum(TREE_LOD_TRIS[asset][1])
                else:
                    # now: one coarsest-LOD reflection proxy per instance (mirror frustum ~ camera frustum here)
                    tris += sum(TREE_LOD_TRIS[asset][-1])
            visible += 1
            shadow_lod0 += lod == 0
    return visible, tris, shadow_lod0


def poses(world_dir: Path):
    doc = json.loads((world_dir / "bookmarks.json").read_text(encoding="utf-8"))
    out = [(b["id"], b) for b in doc["bookmarks"] if b["id"] in ("G1", "G2", "G3", "G4", "F1", "F2", "F3", "H1", "H2")]
    for route in doc["routes"]:
        keys = route["keys"]
        for i in range(0, len(keys), max(1, len(keys) // 8)):
            out.append((f"{route['id']}[{i}]", keys[i]))
    return out


def main(argv: list[str] | None = None) -> None:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--farveg", type=Path, default=ROOT / "web/explore/public/farveg/farveg.json")
    ap.add_argument("--groves", type=Path, default=None, help="optional slice grove-fill payload")
    ap.add_argument("--priority-cut", type=float, default=0.2)
    args = ap.parse_args(argv)
    env = fv.build_environment()
    slice_doc = json.loads((fv.WORLD_DIR / "slice.json").read_text(encoding="utf-8"))
    farveg = json.loads(args.farveg.read_text(encoding="utf-8"))["instances"]
    groves = []
    if args.groves:
        g = json.loads(args.groves.read_text(encoding="utf-8"))
        for p in g["placements"]:
            y = float(fv.sample_grid_bilinear(env.heightfield, np.array([p["x"]]), np.array([p["z"]]))[0])
            groves.append({**p, "y": y + float(p.get("y_offset", 0.0))})
    existing = []
    placements = json.loads((fv.WORLD_DIR / "placements.json").read_text(encoding="utf-8"))["placements"]
    for p in placements:
        if p["asset"] not in TREE_LOD_TRIS:
            continue
        if "scatter" in p:
            poly = np.asarray(p["scatter"]["polygon"])
            x, z, scale = float(poly[:, 0].mean()), float(poly[:, 1].mean()), float(np.mean(p["scatter"]["scale"]))
        else:
            x, z, scale = float(p["x"]), float(p["z"]), float(p.get("scale", 1.0))
        y = float(fv.sample_grid_bilinear(env.heightfield, np.array([x]), np.array([z]))[0])
        existing.append({"asset": p["asset"], "x": x, "z": z, "y": y, "scale": scale})
    print(f"farveg instances {len(farveg)}, grove fill {len(groves)}, existing slice trees/bushes {len(existing)}")
    print(f"{'pose':12s} {'farveg vis':>10s} {'farveg tris':>12s} {'occl. vis':>9s} {'occl. tris':>11s} {'slice old':>10s} {'slice new':>10s} {'grove vis':>9s} {'grove tris':>11s} {'LOD0':>5s}")
    for name, p in poses(fv.WORLD_DIR):
        ground = float(fv.sample_grid_bilinear(env.heightfield, np.array([p["x"]]), np.array([p["z"]]))[0])
        cam = np.array([p["x"], ground + float(p["agl"]), p["z"]])
        fvis, ftris = farveg_cost(farveg, cam, p["yaw"], p["pitch"], priority_cut=args.priority_cut)
        ovis, otris = farveg_cost(farveg, cam, p["yaw"], p["pitch"], priority_cut=args.priority_cut, horizon=horizon_table(env, cam))
        opts = slice_doc.get("asset_options", {})
        _, eold, _ = slice_cost(existing, cam, p["yaw"], p["pitch"], float(p["agl"]), opts, old_reflection=True)
        _, enew, _ = slice_cost(existing, cam, p["yaw"], p["pitch"], float(p["agl"]), opts)
        gvis, gtris, g0 = slice_cost(groves, cam, p["yaw"], p["pitch"], float(p["agl"]), opts)
        print(f"{name:12s} {fvis:10d} {ftris:12,d} {ovis:9d} {otris:11,d} {eold:10,d} {enew:10,d} {gvis:9d} {gtris:11,d} {g0:5d}")


if __name__ == "__main__":
    main()
