"""Offline geology post-process for the committed runtime heightfield.

The pass is anchored to a reproducibility gate for the original generator
(`BASE_REV = "88720e1"`) and applies three independent, previewable stages in
geologically consistent order:
  - Stage A: Source-generation delta (removes closed-ring noise grooves and
    replaces smooth parabolic river/lake cones with stepped limestone canyon
    escarpments and green valley floors).
  - Stage C: Upland limestone escarpments and green tableland plateaus (two
    gently dipping regional geological horizons turning conical hills/flanks
    into flat-topped green plateaus bounded by sheer fractured chalk cliffs).
  - Stage B: Multi-Flow-Direction (MFD, Quinn/Freeman) implicit stream-power
    hydraulic erosion with isotropic 9-point hillslope diffusion, carving
    natural branching dendritic gullies without grid-axis lock or dot artifacts.
"""
import argparse
import heapq
import json
import math
import multiprocessing as mp
import subprocess
import tempfile
import time
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw
from scipy import sparse
from scipy.ndimage import gaussian_filter
from scipy.sparse.linalg import spsolve_triangular

import build_world as bw

ROOT = Path(__file__).resolve().parents[2]
BASE_REV = "88720e1"
SEED = 73129
DEFAULT_PREVIEWS = Path.home() / "devin-screenshots" / "violet-reach" / "terrain-r9"
SLICE_TOUCHED_TILES = {"8_10", "8_11", "9_10", "9_11"}
EROSION_KDT = 0.0085
EROSION_M_EXP = 0.48
EROSION_MFD_P = 1.45
EROSION_ITERATIONS = 32
EROSION_REROUTE_EVERY = 4
EROSION_DIFFUSE_KD = 0.022
DEFAULT_STAGES = "A,B,C"


def smoothstep(edge0, edge1, value):
    t = np.clip((value - edge0) / (edge1 - edge0), 0.0, 1.0)
    return t * t * (3.0 - 2.0 * t)


def resize_bilinear(a, out_n):
    pos = np.linspace(0, a.shape[0] - 1, out_n)
    z0 = np.floor(pos).astype(int)
    z1 = np.minimum(z0 + 1, a.shape[0] - 1)
    fz = pos - z0
    rows = a[z0] * (1 - fz)[:, None] + a[z1] * fz[:, None]
    return rows[:, z0] * (1 - fz)[None, :] + rows[:, z1] * fz[None, :]


def moving_mean(a, size, axis):
    pad = size // 2
    padded = np.pad(a, [(pad, pad) if i == axis else (0, 0) for i in range(2)], mode="edge")
    slices = [slice(None), slice(None)]
    slices[axis] = slice(0, a.shape[axis])
    out = padded[tuple(slices)].astype(np.float64, copy=True)
    for offset in range(1, size):
        slices[axis] = slice(offset, offset + a.shape[axis])
        out += padded[tuple(slices)]
    return out / size


def binomial3(a):
    p = np.pad(a, 1, mode="edge")
    return (p[:-2, :-2] + 2 * p[:-2, 1:-1] + p[:-2, 2:]
            + 2 * p[1:-1, :-2] + 4 * p[1:-1, 1:-1] + 2 * p[1:-1, 2:]
            + p[2:, :-2] + 2 * p[2:, 1:-1] + p[2:, 2:]) / 16


def axis_slice(coords, lo, hi):
    spacing = coords[1] - coords[0]
    i0 = max(0, int(np.floor((lo - coords[0]) / spacing)))
    i1 = min(len(coords), int(np.ceil((hi - coords[0]) / spacing)) + 1)
    return slice(i0, max(i0 + 1, i1))


def rect_distance(x, z, bounds):
    dx = np.maximum(np.maximum(bounds["minX"] - x, x - bounds["maxX"]), 0)
    dz = np.maximum(np.maximum(bounds["minZ"] - z, z - bounds["maxZ"]), 0)
    return np.hypot(dx, dz)


def river_weight(x, z, rivers):
    """Protect riverbed + immediate 12 m banks (0), fade to 1 by +52 m so canyon cliffs can form."""
    result = np.ones_like(x, dtype=np.float64)
    xs, zs = x[0], z[:, 0]
    for river in rivers:
        points = river["polyline"]
        for a, b in zip(points[:-1], points[1:]):
            vx, vz = b[0] - a[0], b[1] - a[1]
            denom = vx * vx + vz * vz
            if denom == 0:
                continue
            margin = max(a[3], b[3]) / 2.0 + 70.0
            xsl = axis_slice(xs, min(a[0], b[0]) - margin, max(a[0], b[0]) + margin)
            zsl = axis_slice(zs, min(a[1], b[1]) - margin, max(a[1], b[1]) + margin)
            xx, zz = x[zsl, xsl], z[zsl, xsl]
            t = np.clip(((xx - a[0]) * vx + (zz - a[1]) * vz) / denom, 0.0, 1.0)
            dist = np.hypot(xx - (a[0] + t * vx), zz - (a[1] + t * vz))
            width = a[3] + t * (b[3] - a[3])
            result[zsl, xsl] = np.minimum(result[zsl, xsl], smoothstep(width / 2.0 + 12.0, width / 2.0 + 52.0, dist))
    return result


def polygon_inside(n, polygon):
    scale = (n - 1) / 8192.0
    xy = [((px + 4096) * scale, (pz + 4096) * scale) for px, pz in polygon]
    image = Image.new("L", (n, n), 0)
    ImageDraw.Draw(image).polygon(xy, fill=1)
    return np.asarray(image, dtype=bool)


def lake_weight(x, z, lakes):
    """Protect lake basin and 28 m beyond the dry shore outline (0), fading to 1 at 110 m."""
    result = np.ones_like(x, dtype=np.float64)
    n = x.shape[0]
    xs, zs = x[0], z[:, 0]
    for lake in lakes:
        outline = lake["outline"]
        inside = polygon_inside(n, outline)
        dist = np.full_like(x, np.inf, dtype=np.float64)
        for a, b in zip(outline, outline[1:] + outline[:1]):
            vx, vz = b[0] - a[0], b[1] - a[1]
            denom = vx * vx + vz * vz
            if denom == 0:
                continue
            xsl = axis_slice(xs, min(a[0], b[0]) - 130.0, max(a[0], b[0]) + 130.0)
            zsl = axis_slice(zs, min(a[1], b[1]) - 130.0, max(a[1], b[1]) + 130.0)
            xx, zz = x[zsl, xsl], z[zsl, xsl]
            t = np.clip(((xx - a[0]) * vx + (zz - a[1]) * vz) / denom, 0.0, 1.0)
            dist[zsl, xsl] = np.minimum(dist[zsl, xsl], np.hypot(xx - (a[0] + t * vx), zz - (a[1] + t * vz)))
        weight = smoothstep(28.0, 110.0, dist)
        weight[inside] = 0.0
        result = np.minimum(result, weight)
    return result


def load_world_json():
    return {
        "slice": json.loads((ROOT / "world/slice.json").read_text(encoding="utf-8")),
        "hydrology": json.loads((ROOT / "world/hydrology.json").read_text(encoding="utf-8")),
    }


def protection_weight(world):
    n = 1025
    coords = np.linspace(-4096, 4096, n)
    x, z = np.meshgrid(coords, coords)
    bounds = dict(world["slice"]["bounds"])
    # +300 m with 500 m fade strictly encloses all 4 slice tiles (8_10..9_11), every placement,
    # and blends smoothly across Spiegelsee's immediate lake-reflection rim tiles (10_10, 10_12).
    expanded = {k: bounds[k] + (300 if k.startswith("max") else -300) for k in bounds}
    ws = smoothstep(0.0, 500.0, rect_distance(x, z, expanded))
    wr = river_weight(x, z, world["hydrology"]["rivers"])
    wl = lake_weight(x, z, world["hydrology"]["lakes"])
    coarse = np.minimum(ws, np.minimum(wr, wl))
    return resize_bilinear(coarse, 4097), coarse


def region_zone():
    data = json.loads((ROOT / "world/regions/regions.json").read_text(encoding="utf-8"))["regions"]
    wanted = {"weisswall", "aschgrat", "lyrenschlucht", "dornengang"}
    indices = {r["index"] for r in data if r["id"] in wanted}
    image = np.asarray(Image.open(ROOT / "world/regions/regions.png").convert("L"))
    mask = np.isin(image, list(indices)).astype(np.float64)
    for axis in (0, 1):
        mask = moving_mean(mask, 19, axis)
    return resize_bilinear(mask, 4097), mask


def load_base(repo=ROOT):
    manifest = json.loads((repo / "world/terrain/runtime/manifest.json").read_text(encoding="utf-8"))
    cache = Path(tempfile.gettempdir()) / f"violet_reach_base_{BASE_REV}.npy"
    if cache.exists():
        return np.load(cache), manifest
    n = manifest["tilesX"] * (manifest["samples"] - 1) + 1
    h = np.empty((n, n), dtype=np.float64)
    low, high = manifest["minHeight"], manifest["maxHeight"]
    scale = (high - low) / 65535
    stride = manifest["samples"] - 1
    for tz in range(manifest["tilesZ"]):
        for tx in range(manifest["tilesX"]):
            name = f"world/terrain/runtime/{tx}_{tz}.r16"
            raw = subprocess.run(["git", "-C", str(repo), "show", f"{BASE_REV}:{name}"], check=True, stdout=subprocess.PIPE).stdout
            tile = np.frombuffer(raw, dtype="<u2").reshape(manifest["samples"], manifest["samples"])
            h[tz * stride:tz * stride + manifest["samples"], tx * stride:tx * stride + manifest["samples"]] = low + tile * scale
    tmp = cache.with_name(cache.name + ".tmp")
    with open(tmp, "wb") as handle:
        np.save(handle, h)
    tmp.replace(cache)
    return h, manifest


def write_tiles(h, manifest, out):
    out = Path(out)
    out.mkdir(parents=True, exist_ok=True)
    clipped = np.clip(h, manifest["minHeight"], manifest["maxHeight"])
    encoded = np.rint((clipped - manifest["minHeight"]) / (manifest["maxHeight"] - manifest["minHeight"]) * 65535).astype("<u2")
    stride = manifest["samples"] - 1
    for tz in range(manifest["tilesZ"]):
        for tx in range(manifest["tilesX"]):
            encoded[tz * stride:tz * stride + manifest["samples"], tx * stride:tx * stride + manifest["samples"]].tofile(out / f"{tx}_{tz}.r16")
    return encoded


def base_tile_bytes(repo, tx, tz):
    return subprocess.run(["git", "-C", str(repo), "show", f"{BASE_REV}:world/terrain/runtime/{tx}_{tz}.r16"], check=True, stdout=subprocess.PIPE).stdout


def terrain_v2(x, y):
    # Exact copy of build_world.terrain except that the closed-ring noise grooves are omitted.
    wx = x + 160 * bw.noise(x, y, 1100, 11)
    wy = y + 160 * bw.noise(x, y, 1100, 12)
    h = np.full(np.broadcast_shapes(x.shape, y.shape), 275, dtype=np.float32)
    for scale, amp in [(1800, 95), (850, 85), (360, 48), (150, 25), (65, 11), (25, 4)]:
        h += amp * bw.noise(wx, wy, scale, int(scale))
    plateau = np.exp(-((wx - 1800) / 2000) ** 4 - ((wy - 2300) / 1500) ** 4)
    h += 480 * plateau
    canyon_d = abs(x - bw.canyon_center(y) + 28 * bw.noise(x, y, 130, 19))
    for width, depth, shoulder in [(410, 100, 60), (295, 140, 35), (180, 200, 25)]:
        h -= depth * bw.smoothstep((width - canyon_d) / shoulder) * plateau
    wall = bw.smoothstep((y + 2350) / 650) * bw.smoothstep((2900 - y) / 600)
    edge = -1540 + 120 * np.sin(y / 670) + 45 * bw.noise(x, y, 220, 18)
    h += 490 * bw.smoothstep((edge - x) / 38) * wall
    g = bw.gorge_distance(wx, wy)
    gorge = bw.smoothstep((1 - g) / .085)
    floor = 185 + 28 * bw.noise(x, y, 230, 24) + 10 * bw.noise(x, y, 65, 25)
    h = h * (1 - gorge) + floor * gorge
    crag_x, crag_y = x + 9 * bw.noise(x, y, 45, 22), y + 9 * bw.noise(x, y, 45, 23)
    for px, py, radius, aspect, height in bw.PILLARS:
        d = np.sqrt(((crag_x - px) / radius) ** 2 + ((crag_y - py) / (radius * aspect)) ** 2)
        cap = height + 12 * bw.noise(x, y, 35, 26) + 5 * bw.noise(x, y, 13, 27)
        h += cap * bw.smoothstep((1 - d) / .105)
    path = -2150 + 190 * np.sin(y / 390)
    band = np.exp(-((y + 2400) / 1250) ** 6)
    for offset in (-245, 245):
        crest = 460 + 100 * bw.noise(x, y, 110, 7) + 50 * (1 - abs(bw.noise(x, y, 40, 8)))
        h += crest * np.exp(-((wx - path - offset) / 155) ** 4) * band
    dx, dy = wx - 2350, wy + 1150
    r = np.sqrt(dx * dx + dy * dy)
    angle = np.arctan2(dy, dx)
    arc = np.clip((angle + 2.2) / 0.5, 0, 1) * np.clip((2.7 - angle) / 0.5, 0, 1)
    h += 400 * np.exp(-((r - 1000 - 65 * bw.noise(wx, wy, 300, 5)) / 190) ** 2) * arc
    meadow = np.exp(-((x - 50) / 380) ** 4 - ((y + 200) / 420) ** 4)
    h = h * (1 - meadow) + (230 + 15 * bw.noise(x, y, 180, 4) + 4 * bw.noise(x, y, 40, 6)) * meadow
    rim = np.clip((np.maximum(abs(wx), abs(wy)) - 3250) / 850, 0, 1)
    h += rim ** 1.6 * (560 + 240 * (1 - abs(bw.noise(wx, wy, 430, 90))) + 90 * (1 - abs(bw.noise(wx, wy, 150, 91))))
    rough = np.clip((h - 380) / 200, 0, 1)
    h += rough * (14 * bw.noise(x, y, 95, 71) + 4 * bw.noise(x, y, 35, 72))
    return h.astype(np.float32)


def smooth_min(a, b, k=10.0):
    """Polynomial C1 smooth minimum with bevel radius k (metres) to prevent 1-pixel rim creases."""
    h = np.clip(0.5 + 0.5 * (b - a) / k, 0.0, 1.0)
    return b * (1.0 - h) + a * h - k * h * (1.0 - h)


def carve_lake_rows(args):
    row0, row1, band, axis, rivers, lakes, escarpment_walls = args
    out = band.copy()
    xx, yy = axis[None, :], axis[row0:row1, None]
    for lake in lakes:
        d = bw.lake_distance(xx, yy, lake, rivers)
        bank = np.maximum(d, 0.0)
        if escarpment_walls:
            warp = 38.0 * bw.noise(xx, yy, 280, 211) + 12.0 * bw.noise(xx, yy, 105, 212)
            terrace_w = 92.0 + 38.0 * bw.noise(xx, yy, 380, 213)
            u_far = np.maximum(0.0, bank - 38.0 + smoothstep(20.0, 56.0, bank) * warp)
            shore_h = bw.bank_rise(np.minimum(bank, 38.0))
            u_cliff = np.maximum(0.0, u_far - terrace_w)
            wall = (
                shore_h
                + 0.075 * np.minimum(u_far, terrace_w)
                + 112.0 * smoothstep(0.0, 68.0, u_cliff)
                + 1.9 * np.maximum(0.0, u_cliff - 68.0)
            )
            target = lake[4] + np.where(d < 0, -22.0 * bw.smoothstep(-d / 180.0), wall)
            shore = bw.smoothstep((140.0 - np.abs(d)) / 90.0)
            blended = np.where(bank > 24.0, smooth_min(out, target, 10.0), np.minimum(out, target))
            out[:] = blended * (1.0 - shore) + target * shore
        else:
            target = lake[4] + np.where(d < 0, -22 * bw.smoothstep(-d / 180), bw.bank_rise(bank))
            shore = bw.smoothstep((180 - abs(d)) / 100)
            out[:] = np.minimum(out, target) * (1 - shore) + target * shore
    return row0, out


def carve_river_rows(args):
    row0, row1, band, axis, points, maximum, spacing, escarpment_walls = args
    out = band.copy()
    if not escarpment_walls:
        for p, q in zip(points[:-1], points[1:]):
            pad = max(p[3], q[3]) * .5 + max(100, (maximum - min(p[2], q[2]) + 6) / .385 + 12)
            lo = np.maximum(0, np.floor((np.minimum(p[:2], q[:2]) - pad - axis[0]) / spacing).astype(int))
            hi = np.minimum(len(axis), np.ceil((np.maximum(p[:2], q[:2]) + pad - axis[0]) / spacing).astype(int) + 1)
            ra, rb = max(row0, int(lo[1])), min(row1, int(hi[1]))
            if ra >= rb or lo[0] >= hi[0]:
                continue
            vec = q[:2] - p[:2]
            xx, yy = axis[None, lo[0]:hi[0]], axis[ra:rb, None]
            t = np.clip(((xx - p[0]) * vec[0] + (yy - p[1]) * vec[1]) / np.dot(vec, vec), 0, 1)
            d = np.sqrt((xx - p[0] - t * vec[0]) ** 2 + (yy - p[1] - t * vec[1]) ** 2)
            level, width = p[2] + t * (q[2] - p[2]), p[3] + t * (q[3] - p[3])
            bank = np.maximum(d - width * .5, 0)
            bed = np.where(d < width * .5, level - 2.5 + 2.15 * bw.smoothstep(d / (width * .5)),
                           level - .35 + bw.bank_rise(bank))
            rows = slice(ra - row0, rb - row0)
            cols = slice(int(lo[0]), int(hi[0]))
            out[rows, cols] = np.minimum(out[rows, cols], bed)
        return row0, out

    # Escarpment canyon carving: compute continuous smooth distance + level field across segments
    # so meandering bends have zero radial Voronoi facets, then carve green valley floors flanked
    # by steep, organically fractured limestone escarpment cliffs and asymmetric green benches.
    h_rows, w_cols = out.shape
    d_min = np.full((h_rows, w_cols), 1e6, dtype=np.float32)
    w_sum = np.zeros((h_rows, w_cols), dtype=np.float32)
    lvl_acc = np.zeros((h_rows, w_cols), dtype=np.float32)
    wid_acc = np.zeros((h_rows, w_cols), dtype=np.float32)
    pad_m = 420.0
    for p, q in zip(points[:-1], points[1:]):
        seg_pad = max(p[3], q[3]) * 0.5 + pad_m
        lo = np.maximum(0, np.floor((np.minimum(p[:2], q[:2]) - seg_pad - axis[0]) / spacing).astype(int))
        hi = np.minimum(len(axis), np.ceil((np.maximum(p[:2], q[:2]) + seg_pad - axis[0]) / spacing).astype(int) + 1)
        ra, rb = max(row0, int(lo[1])), min(row1, int(hi[1]))
        if ra >= rb or lo[0] >= hi[0]:
            continue
        vec = q[:2] - p[:2]
        denom = float(np.dot(vec, vec))
        if denom <= 0:
            continue
        xx = axis[None, lo[0]:hi[0]]
        yy = axis[ra:rb, None]
        t = np.clip(((xx - p[0]) * vec[0] + (yy - p[1]) * vec[1]) / denom, 0.0, 1.0)
        dist = np.hypot(xx - p[0] - t * vec[0], yy - p[1] - t * vec[1]).astype(np.float32)
        lvl = (p[2] + t * (q[2] - p[2])).astype(np.float32)
        wid = (p[3] + t * (q[3] - p[3])).astype(np.float32)
        cut = np.s_[ra - row0:rb - row0, int(lo[0]):int(hi[0])]
        d_min[cut] = np.minimum(d_min[cut], dist)
        wt = np.exp(-np.minimum(dist, 440.0) / 42.0).astype(np.float32)
        w_sum[cut] += wt
        lvl_acc[cut] += wt * lvl
        wid_acc[cut] += wt * wid

    valid = w_sum > 1e-6
    if not np.any(valid):
        return row0, out
    zv, xv = np.nonzero(valid)
    d = d_min[valid]
    level = lvl_acc[valid] / w_sum[valid]
    width = wid_acc[valid] / w_sum[valid]
    xv_coord = axis[xv]
    yv_coord = axis[row0 + zv]
    bank = np.maximum(d - width * 0.5, 0.0)

    floor_w = (
        54.0
        + 36.0 * bw.noise(xv_coord, yv_coord, 340, 205)
        + 16.0 * bw.noise(xv_coord, yv_coord, 120, 206)
    )
    warp = (
        44.0 * bw.noise(xv_coord, yv_coord, 260, 201)
        + 16.0 * bw.noise(xv_coord, yv_coord, 100, 202)
        + 4.5 * bw.noise(xv_coord, yv_coord, 46, 203)
    )
    u = np.maximum(0.0, bank - floor_w + smoothstep(14.0, 44.0, bank) * warp)

    bench_presence = smoothstep(-0.25, 0.45, bw.noise(xv_coord, yv_coord, 460, 218))
    cliff1_h = 86.0 + 30.0 * bw.noise(xv_coord, yv_coord, 420, 207)
    bench_w = bench_presence * (95.0 + 40.0 * bw.noise(xv_coord, yv_coord, 310, 208))
    cliff2_h = 148.0 + 36.0 * bw.noise(xv_coord, yv_coord, 480, 209)
    cliff1_run = 58.0 + 12.0 * bw.noise(xv_coord, yv_coord, 190, 219)
    cliff2_run = 66.0 + 14.0 * bw.noise(xv_coord, yv_coord, 210, 220)

    u2 = np.maximum(0.0, u - cliff1_run)
    u3 = np.maximum(0.0, u2 - bench_w)
    wall_rise = (
        0.055 * np.minimum(bank, floor_w)
        + cliff1_h * smoothstep(0.0, cliff1_run, u)
        + 0.095 * np.minimum(u2, bench_w)
        + cliff2_h * smoothstep(0.0, cliff2_run, u3)
        + 2.15 * np.maximum(0.0, u3 - cliff2_run)
    )
    bed = np.where(
        d < width * 0.5,
        level - 2.5 + 2.15 * bw.smoothstep(d / (width * 0.5)),
        level - 0.35 + wall_rise,
    )
    bed_f = bed.astype(np.float32)
    out[valid] = np.where(
        bank > 18.0,
        smooth_min(out[valid], bed_f, 10.0),
        np.minimum(out[valid], bed_f),
    ).astype(np.float32)
    return row0, out


def carve_parallel(h, axis, rivers, lakes, escarpment_walls=False, workers=8):
    spacing = float(axis[1] - axis[0])
    rows = [(r, min(r + 128, len(axis))) for r in range(0, len(axis), 128)]
    pool = mp.Pool(min(workers, len(rows))) if workers > 1 and len(rows) > 1 else None
    try:
        lake_tasks = [(r0, r1, h[r0:r1], axis, rivers, lakes, escarpment_walls) for r0, r1 in rows]
        if pool is None:
            lake_results = [carve_lake_rows(task) for task in lake_tasks]
        else:
            lake_results = pool.map(carve_lake_rows, lake_tasks, chunksize=1)
        for r0, band in lake_results:
            h[r0:r0 + len(band)] = band
        for _, points in rivers:
            maximum = float(h.max())
            tasks = [(r0, r1, h[r0:r1], axis, points, maximum, spacing, escarpment_walls) for r0, r1 in rows]
            if pool is None:
                results = [carve_river_rows(task) for task in tasks]
            else:
                results = pool.map(carve_river_rows, tasks, chunksize=1)
            for r0, band in results:
                h[r0:r0 + len(band)] = band
    finally:
        if pool is not None:
            pool.close()
            pool.join()
    if any(lake[0] == 'Spiegelsee' for lake in lakes):
        ix = np.flatnonzero((axis >= 330) & (axis <= 630))
        iy = np.flatnonzero((axis >= -1654) & (axis <= -1354))
        if len(ix) and len(iy):
            cut = np.ix_(iy, ix)
            h[cut] = bw.inlet_terrain(axis[ix][None, :], axis[iy][:, None], h[cut])
    return h


def carve_v1_fast(h, axis, rivers, lakes):
    return carve_parallel(h, axis, rivers, lakes, False)


def carve_v2_fast(h, axis, rivers, lakes):
    return carve_parallel(h, axis, rivers, lakes, True)


def terrain_chunk(args):
    row, axis, terrain_func = args
    return row, terrain_func(axis[None, :], axis[row:row + 128, None])


def generator_pipeline(terrain_func, carve_func, workers=8):
    axis = np.linspace(-4096, 4096, 4097, dtype=np.float32)
    h = np.empty((len(axis), len(axis)), dtype=np.float32)
    tasks = [(row, axis, terrain_func) for row in range(0, len(axis), 128)]
    if workers > 1:
        with mp.Pool(min(workers, len(tasks))) as pool:
            for row, chunk in pool.imap_unordered(terrain_chunk, tasks, chunksize=1):
                h[row:row + 128] = chunk
    else:
        for row, axis_copy, func in tasks:
            h[row:row + 128] = func(axis[None, :], axis[row:row + 128, None])
    for _ in range(2):
        for direction in (0, 1):
            delta = np.diff(h, axis=direction)
            move = np.sign(delta) * np.maximum(abs(delta) - float(axis[1] - axis[0]) * .95, 0) * .12
            if direction == 0:
                h[:-1] += move
                h[1:] -= move
            else:
                h[:, :-1] += move
                h[:, 1:] -= move
    rivers, lakes = bw.hydrology()
    carve_func(h, axis, rivers, lakes)
    return h[::-1].copy()


def cached_generator(kind):
    suffix = "v4" if kind == "v2" else kind
    path = Path(tempfile.gettempdir()) / f"violet_reach_geology_{suffix}_88720e1.npy"
    if path.exists():
        return np.load(path)
    if kind == "v1":
        h = generator_pipeline(bw.terrain, carve_v1_fast)
    elif kind == "v2":
        h = generator_pipeline(terrain_v2, carve_v2_fast)
    else:
        raise ValueError(kind)
    tmp = path.with_name(path.name + ".tmp")
    with open(tmp, "wb") as handle:
        np.save(handle, h)
    tmp.replace(path)
    return h


def tile_slice(tx, tz, samples=257):
    stride = samples - 1
    return np.s_[tz * stride:tz * stride + samples, tx * stride:tx * stride + samples]


def reproducibility_report(gen_v1, base):
    delta = base - gen_v1
    tiles = {}
    for tz in range(16):
        for tx in range(16):
            name = f"{tx}_{tz}"
            if name in SLICE_TOUCHED_TILES:
                continue
            part = delta[tile_slice(tx, tz)]
            tiles[name] = float(np.abs(part).max())
    worst = max(tiles, key=tiles.get)
    tx, tz = (int(part) for part in worst.split("_"))
    part = np.abs(delta[tile_slice(tx, tz)])
    iz, ix = np.unravel_index(int(part.argmax()), part.shape)
    return {
        "maxAbsOutsidePostEditedTiles": tiles[worst],
        "worstTile": worst,
        "worstLocation": {"x": int(-4096 + 2 * (tx * 256 + ix)), "z": int(-4096 + 2 * (tz * 256 + iz))},
        "meanAbsOutsidePostEditedTiles": float(np.mean([np.abs(delta[tile_slice(int(k.split('_')[0]), int(k.split('_')[1]))]).mean() for k in tiles])),
        "perTileMax": tiles,
    }


def dilate_binary_square(mask, radius):
    padded = np.pad(mask, radius, mode="constant")
    out = np.zeros_like(mask, dtype=bool)
    n, m = mask.shape
    width = 2 * radius + 1
    for dz in range(width):
        for dx in range(width):
            out |= padded[dz:dz + n, dx:dx + m]
    return out


def edt_1d_squared(f):
    n = len(f)
    result = np.empty(n, dtype=np.float64)
    v = np.zeros(n, dtype=np.int64)
    z = np.zeros(n + 1, dtype=np.float64)
    k = 0
    v[0] = 0
    z[0] = -np.inf
    z[1] = np.inf
    for q in range(1, n):
        while True:
            r = v[k]
            denominator = 2.0 * q - 2.0 * r
            intersection = ((f[q] + q * q) - (f[r] + r * r)) / denominator
            if intersection > z[k]:
                break
            k -= 1
        k += 1
        v[k] = q
        z[k] = intersection
        z[k + 1] = np.inf
    k = 0
    for q in range(n):
        while z[k + 1] < q:
            k += 1
        r = v[k]
        result[q] = (q - r) * (q - r) + f[r]
    return result


def distance_transform_cells(mask):
    if not np.any(mask):
        return np.full(mask.shape, np.inf, dtype=np.float64)
    n, m = mask.shape
    columns = np.arange(m, dtype=np.float64)[None, :]
    previous = np.maximum.accumulate(np.where(mask, columns, -np.inf), axis=1)
    following = np.minimum.accumulate(np.where(mask, columns, np.inf)[:, ::-1], axis=1)[:, ::-1]
    row_squared = np.minimum((columns - previous) ** 2, (columns - following) ** 2)
    row_squared[~np.isfinite(row_squared)] = 1e12
    transposed = np.ascontiguousarray(row_squared.T)
    completed = np.empty_like(transposed)
    for x in range(m):
        completed[x] = edt_1d_squared(transposed[x])
    return completed.T


def reproducibility_mask(base, gen_v1):
    cache = Path(tempfile.gettempdir()) / f"violet_reach_repro_mask_{BASE_REV}.npz"
    if cache.exists():
        stored = np.load(cache)
        bad, dilated, coarse = stored["bad"], stored["dilated"], stored["coarse"]
    else:
        diff8 = np.abs((base - gen_v1)[::4, ::4])
        bad = diff8 > 0.05
        dilated = dilate_binary_square(bad, 5)
        distance_m = np.sqrt(distance_transform_cells(dilated)) * 8.0
        coarse = smoothstep(0.0, 150.0, distance_m)
        tmp = cache.with_name(cache.name + ".tmp")
        with open(tmp, "wb") as handle:
            np.savez(handle, bad=bad, dilated=dilated, coarse=coarse)
        tmp.replace(cache)
    stats = {
        "badSamples8m": int(bad.sum()),
        "dilatedBadSamples8m": int(dilated.sum()),
        "fractionLt1": float(np.mean(coarse < 1)),
        "fractionLt0_01": float(np.mean(coarse < 0.01)),
    }
    return resize_bilinear(coarse, base.shape[0]), coarse, stats


def priority_flood(h, epsilon=1e-3):
    n, m = h.shape
    source = h.ravel().tolist()
    size = len(source)
    filled = [0.0] * size
    queued = bytearray(size)
    heap = []
    interior_offsets = (-m - 1, -m, -m + 1, -1, 1, m - 1, m, m + 1)

    def add(i):
        if not queued[i]:
            queued[i] = 1
            heapq.heappush(heap, (source[i], i))

    for x in range(m):
        add(x)
        add((n - 1) * m + x)
    for z in range(1, n - 1):
        add(z * m)
        add(z * m + m - 1)
    while heap:
        height, i = heapq.heappop(heap)
        filled[i] = height
        z, x = divmod(i, m)
        if 0 < z < n - 1 and 0 < x < m - 1:
            for offset in interior_offsets:
                j = i + offset
                if not queued[j]:
                    queued[j] = 1
                    heapq.heappush(heap, (max(source[j], height + epsilon), j))
        else:
            for dz, dx in ((-1, -1), (-1, 0), (-1, 1), (0, -1), (0, 1), (1, -1), (1, 0), (1, 1)):
                zz, xx = z + dz, x + dx
                if 0 <= zz < n and 0 <= xx < m:
                    j = zz * m + xx
                    if not queued[j]:
                        queued[j] = 1
                        heapq.heappush(heap, (max(source[j], height + epsilon), j))
    return np.asarray(filled, dtype=np.float64).reshape(h.shape)


def mfd_neighbor_spec(spacing=8.0):
    """Quinn (1991) contour-weighted 8-neighbor offsets for isotropic MFD routing."""
    diag_dist = math.sqrt(2.0) * spacing
    diag_wc = math.sqrt(2.0) / 4.0
    return (
        (-1, -1, diag_wc, diag_dist),
        (-1,  0, 0.5,     spacing),
        (-1,  1, diag_wc, diag_dist),
        ( 0, -1, 0.5,     spacing),
        ( 0,  1, 0.5,     spacing),
        ( 1, -1, diag_wc, diag_dist),
        ( 1,  0, 0.5,     spacing),
        ( 1,  1, diag_wc, diag_dist),
    )


def compute_mfd_routing(filled, spacing=8.0, p_exp=EROSION_MFD_P):
    """Compute Quinn/Freeman Multi-Flow-Direction flow fractions and exact drainage area.

    Returns (order_desc, rank, area_ranked, edges) where each edge tuple is
    (r_src, r_dst, frac_over_dist) in descending-height rank coordinates.
    """
    n, m = filled.shape
    size = n * m
    diag_idx = np.arange(size, dtype=np.int32)
    order_desc = np.argsort(filled.ravel(), kind="mergesort")[::-1]
    rank = np.empty(size, dtype=np.int32)
    rank[order_desc] = diag_idx
    rank2d = rank.reshape(n, m)

    dirs = mfd_neighbor_spec(spacing)
    centre = filled[1:-1, 1:-1]
    rc = rank2d[1:-1, 1:-1]
    ws = []
    for dz, dx, wc, dist in dirs:
        nb = filled[1 + dz:n - 1 + dz, 1 + dx:m - 1 + dx]
        rnb = rank2d[1 + dz:n - 1 + dz, 1 + dx:m - 1 + dx]
        drop = np.where(rnb > rc, np.maximum(centre - nb, 1e-5) / dist, 0.0)
        ws.append(wc * (drop ** p_exp))
    wsum = sum(ws)
    inv_w = np.where(wsum > 0.0, 1.0 / np.maximum(wsum, 1e-30), 0.0)

    acc_rows = [diag_idx]
    acc_cols = [diag_idx]
    acc_data = [np.ones(size, dtype=np.float64)]
    edges = []
    for (dz, dx, _wc, dist), w in zip(dirs, ws):
        frac = w * inv_w
        mask = frac > 1e-4
        if not np.any(mask):
            continue
        r_src = rc[mask]
        r_dst = rank2d[1 + dz:n - 1 + dz, 1 + dx:m - 1 + dx][mask]
        f_val = frac[mask]
        acc_rows.append(r_dst)
        acc_cols.append(r_src)
        acc_data.append(-f_val)
        edges.append((r_src, r_dst, f_val / dist))

    acc_matrix = sparse.csr_matrix(
        (np.concatenate(acc_data), (np.concatenate(acc_rows), np.concatenate(acc_cols))),
        shape=(size, size),
    )
    rhs = np.full(size, spacing * spacing, dtype=np.float64)
    area_ranked = spsolve_triangular(acc_matrix, rhs, lower=True, unit_diagonal=True)
    return order_desc, rank, area_ranked, edges


def isotropic_laplacian_9pt(h):
    """O(h^4) isotropic 9-point Mehrstellen Laplacian (eliminates 0/90 deg diffusion bias)."""
    p = np.pad(h, 1, mode="edge")
    card = p[:-2, 1:-1] + p[2:, 1:-1] + p[1:-1, :-2] + p[1:-1, 2:]
    diag = p[:-2, :-2] + p[:-2, 2:] + p[2:, :-2] + p[2:, 2:]
    return (4.0 * card + diag - 20.0 * h) / 6.0


def mfd_stream_power_erode(
    start,
    kdt=EROSION_KDT,
    iterations=EROSION_ITERATIONS,
    diffuse_kd=EROSION_DIFFUSE_KD,
    freeze_mask=None,
    spacing=8.0,
    m_exp=EROSION_M_EXP,
    p_exp=EROSION_MFD_P,
    reroute_every=EROSION_REROUTE_EVERY,
    seed_micro_relief=True,
):
    """Multi-Flow-Direction implicit stream-power hydraulic erosion + isotropic diffusion.

    Distributes water across all downslope neighbors using Quinn contour weights and
    Freeman exponent `p_exp`, solving exact DAG flow accumulation and unconditionally
    stable backward-Euler incision via sparse triangular solves.
    """
    h = start.astype(np.float64, copy=True)
    n, m = h.shape
    size = n * m
    frozen = np.asarray(freeze_mask, dtype=bool) if freeze_mask is not None else None
    diag_idx = np.arange(size, dtype=np.int32)

    if seed_micro_relief:
        rng = np.random.default_rng(SEED + 501)
        micro_seed = gaussian_filter(rng.normal(0.0, 0.45, (n, m)), sigma=1.1)
    else:
        micro_seed = None

    routing = None
    for it in range(iterations):
        if it % reroute_every == 0:
            if micro_seed is not None:
                seed_amp = 0.85 if it == 0 else (0.25 if it < 12 else 0.08)
                route_surface = h + micro_seed * seed_amp
            else:
                route_surface = h
            filled = priority_flood(route_surface, epsilon=1e-3)
            order_desc, rank, area_ranked, edges = compute_mfd_routing(filled, spacing=spacing, p_exp=p_exp)
            area_eff = np.minimum(area_ranked, 1.2e6) ** m_exp
            routing = (order_desc, rank, area_eff, edges)

        order_desc, _rank, area_eff, edges = routing

        # Differential rock hardness:
        # - Flat green plateaus (<10 deg): minimal incision so tableland caps stay intact
        # - Mountain flanks (16..46 deg): full dendritic gully branching
        # - Sheer limestone walls (>50 deg): hard caprock (0.15..0.28), notched by strong streams
        slope = slope_degrees_grid(h, spacing)
        plateau_gate = smoothstep(8.0, 16.0, slope)
        cliff_hard = 0.16 + 0.84 * (1.0 - smoothstep(46.0, 64.0, slope))
        upland_boost = 0.75 + 0.45 * smoothstep(240.0, 420.0, h)
        k_local = kdt * plateau_gate * cliff_hard * upland_boost
        if frozen is not None:
            k_local[frozen] = 0.0
        k_ranked = k_local.ravel()[order_desc]
        coeff_ranked = k_ranked * area_eff

        diag_acc = np.ones(size, dtype=np.float64)
        inc_rows, inc_cols, inc_data = [], [], []
        for r_src, r_dst, f_over_L in edges:
            alpha = coeff_ranked[r_src] * f_over_L
            keep = alpha > 1e-7
            if not np.any(keep):
                continue
            rs = r_src[keep]
            rd = r_dst[keep]
            al = alpha[keep]
            a_src = (size - 1) - rs
            a_dst = (size - 1) - rd
            np.add.at(diag_acc, a_src, al)
            inc_rows.append(a_src)
            inc_cols.append(a_dst)
            inc_data.append(-al)

        inc_rows.append(diag_idx)
        inc_cols.append(diag_idx)
        inc_data.append(diag_acc)
        inc_matrix = sparse.csr_matrix(
            (np.concatenate(inc_data), (np.concatenate(inc_rows), np.concatenate(inc_cols))),
            shape=(size, size),
        )
        h_asc = h.ravel()[order_desc[::-1]]
        h_new_asc = spsolve_triangular(inc_matrix, h_asc, lower=True, unit_diagonal=False)
        h.ravel()[order_desc[::-1]] = h_new_asc

        if diffuse_kd > 0.0:
            lap = isotropic_laplacian_9pt(h)
            diff_mask = 1.0 - smoothstep(42.0, 56.0, slope)
            h[1:-1, 1:-1] += diffuse_kd * diff_mask[1:-1, 1:-1] * lap[1:-1, 1:-1]

        if frozen is not None:
            h[frozen] = start[frozen]
    return h


def stream_power_erode(start, kdt=EROSION_KDT, iterations=EROSION_ITERATIONS, diffuse_kd=EROSION_DIFFUSE_KD, freeze_mask=None):
    """Alias for the new MFD stream-power erosion pass (replaces the old D8 solver)."""
    return mfd_stream_power_erode(
        start,
        kdt=kdt,
        iterations=iterations,
        diffuse_kd=diffuse_kd,
        freeze_mask=freeze_mask,
    )


def slope_degrees_grid(h, spacing):
    p = np.pad(h, 1, mode="edge")
    dz = (p[2:, 1:-1] - p[:-2, 1:-1]) / (2 * spacing)
    dx = (p[1:-1, 2:] - p[1:-1, :-2]) / (2 * spacing)
    return np.degrees(np.arctan(np.hypot(dx, dz)))


def slope8_degrees(h):
    sm = moving_mean(h, 5, 0)
    sm = moving_mean(sm, 5, 1)
    p = np.pad(sm, ((2, 2), (2, 2)), mode="edge")
    dz = (p[4:, 2:-2] - p[:-4, 2:-2]) / 8.0
    dx = (p[2:-2, 4:] - p[2:-2, :-4]) / 8.0
    return np.degrees(np.arctan(np.hypot(dx, dz)))


def erosion_zone_gain(h):
    slope = slope8_degrees(h)
    base = np.maximum(smoothstep(235.0, 340.0, h), smoothstep(10.0, 20.0, slope))
    return base * (1.0 - 0.55 * smoothstep(56.0, 72.0, slope))


def erosion_stage(h_in, kdt=EROSION_KDT, protection8=None):
    """Run MFD hydraulic erosion on the 8 m grid and smoothly upsample delta to 2 m."""
    h8 = h_in[::4, ::4]
    frozen = (protection8 <= 0.001) if protection8 is not None else None
    eroded = mfd_stream_power_erode(
        h8,
        kdt=kdt,
        iterations=EROSION_ITERATIONS,
        diffuse_kd=EROSION_DIFFUSE_KD,
        freeze_mask=frozen,
        spacing=8.0,
    )
    raw_delta8 = eroded - h8
    clamped = np.clip(raw_delta8, -55.0, 20.0)
    active8 = (protection8 > 0.5) if protection8 is not None else np.ones_like(h8, dtype=bool)
    clamp_info = {
        "lowerHits": int(np.count_nonzero(raw_delta8 < -55.0)),
        "upperHits": int(np.count_nonzero(raw_delta8 > 20.0)),
        "activeLowerHits": int(np.count_nonzero((raw_delta8 < -55.0) & active8)),
        "activeUpperHits": int(np.count_nonzero((raw_delta8 > 20.0) & active8)),
        "activeSamples": int(np.count_nonzero(active8)),
        "frozenSamples": int(np.count_nonzero(frozen)) if frozen is not None else 0,
    }
    clamp_info["hitFraction"] = float((clamp_info["lowerHits"] + clamp_info["upperHits"]) / raw_delta8.size)
    clamp_info["activeHitFraction"] = float(
        (clamp_info["activeLowerHits"] + clamp_info["activeUpperHits"]) / max(1, clamp_info["activeSamples"])
    )
    delta8 = clamped
    # Smoothly filter across the 4-pixel (8 m -> 2 m) upsample stride so coarse bilinear
    # kinks never appear on 2 m hillshades, and guard razor-sharp 2 m sheer cliff rims.
    delta = gaussian_filter(resize_bilinear(delta8, h_in.shape[0]), sigma=2.4)
    spacing_in = 8192.0 / max(1, h_in.shape[0] - 1)
    slope_in = slope_degrees_grid(h_in, spacing_in)
    cliff_rim_guard = 1.0 - 0.85 * smoothstep(50.0, 64.0, slope_in)
    gain = cliff_rim_guard
    gain8 = gain[::4, ::4]
    return delta, gain, gain8, delta8, clamp_info


def limestone_escarpments(h, _zone=None):
    """Two-horizon C1-smooth limestone escarpment and green plateau transformation.

    Reshapes conical foothills and mountain flanks (15-42 deg) into broad gently-sloping
    green tablelands (5-13 deg) bounded by steep sheer white limestone cliff walls (48-68 deg)
    with organically fractured rocky promontories, avoiding repetitive rice-terrace striping
    or lattice grid artifacts.
    """
    n = h.shape[0]
    coords = np.linspace(-4096.0, 4096.0, n, dtype=np.float64)
    spacing = float(coords[1] - coords[0])
    orig_slope = slope_degrees_grid(h, spacing)
    # Smooth slope over ~32 m before gating sheer pillars so we never multiply a +50 m
    # plateau lift by a 1-pixel slope step along a sharp cliff rim.
    smooth_slope = gaussian_filter(orig_slope, sigma=max(2.0, 32.0 / spacing))

    # Non-axis rotation matrices to eliminate any value-noise square-lattice alignment
    c1, s1 = math.cos(math.radians(37.0)), math.sin(math.radians(37.0))
    c2, s2 = math.cos(math.radians(61.0)), math.sin(math.radians(61.0))

    delta = np.empty_like(h, dtype=np.float64)
    band_size = 256
    for r0 in range(0, n, band_size):
        r1 = min(n, r0 + band_size)
        xx = coords[None, :]
        zz = coords[r0:r1, None]
        hb = h[r0:r1]
        sb = smooth_slope[r0:r1]

        # Domain-warped & rotated coordinates for completely isotropic rocky planform
        rx1 = xx * c1 - zz * s1 + 48.0 * bw.noise(xx, zz, 380, 331)
        rz1 = xx * s1 + zz * c1 + 48.0 * bw.noise(xx, zz, 380, 332)
        rx2 = xx * c2 - zz * s2 + 24.0 * bw.noise(rx1, rz1, 160, 333)
        rz2 = xx * s2 + zz * c2 + 24.0 * bw.noise(rx1, rz1, 160, 334)

        tilt1 = 58.0 * bw.noise(rx1, rz1, 1550, 301) + 24.0 * bw.noise(rx2, rz2, 520, 302)
        tilt2 = 76.0 * bw.noise(rx1, rz1, 1700, 304) + 30.0 * bw.noise(rx2, rz2, 580, 305)
        n820 = bw.noise(rx1, rz1, 820, 303)
        n900 = bw.noise(rx2, rz2, 900, 306)

        # Smooth rotated multi-scale headland warp (no abs() creases on flat plateaus)
        fracture = 22.0 * bw.noise(rx1, rz1, 230, 310) + 10.0 * bw.noise(rx2, rz2, 85, 311)
        he = hb + fracture

        base1 = 216.0 + tilt1
        span1 = 185.0 + 30.0 * n820
        base2 = base1 + span1 + 32.0 + tilt2 * 0.65
        span2 = 250.0 + 42.0 * n900

        # Subtle rocky promontory relief strictly on steep cliff faces (0 on flat plateaus)
        buttress_noise = 4.2 * bw.noise(rx2, rz2, 58, 315)

        u1 = np.clip((he - base1) / span1, 0.0, 1.0)
        face1 = smoothstep(0.04, 0.12, u1) * (1.0 - smoothstep(0.22, 0.30, u1))
        lift1 = (18.2 * (u1 * u1) * ((1.0 - u1) ** 5)) * span1 + face1 * buttress_noise

        u2 = np.clip((he - base2) / span2, 0.0, 1.0)
        face2 = smoothstep(0.04, 0.12, u2) * (1.0 - smoothstep(0.22, 0.30, u2))
        lift2 = (18.6 * (u2 * u2) * ((1.0 - u2) ** 5)) * span2 + face2 * buttress_noise

        prominence = 0.55 + 0.45 * smoothstep(
            -0.32, 0.42, bw.noise(rx1, rz1, 720, 320) + 0.35 * bw.noise(rx2, rz2, 280, 321)
        )
        not_sheer_pillar = 1.0 - smoothstep(56.0, 72.0, sb)
        above_floor = smoothstep(192.0, 222.0, hb)
        delta[r0:r1] = (lift1 + lift2) * prominence * not_sheer_pillar * above_floor

    return delta, orig_slope


def chalk_ledges(h, zone=None):
    """Backward-compatible entry point delegating to limestone_escarpments."""
    return limestone_escarpments(h, zone)


def height_gradient_hillshade(h, spacing=2.0):
    p = np.pad(h, 1, mode="edge")
    dz = (p[2:, 1:-1] - p[:-2, 1:-1]) / (2 * spacing)
    dx = (p[1:-1, 2:] - p[1:-1, :-2]) / (2 * spacing)
    normal_len = np.sqrt(dx * dx + dz * dz + 1)
    light = np.array([-1.0, -1.0, 1.4], dtype=np.float64)
    light /= np.linalg.norm(light)
    shade = (-dx * light[0] - dz * light[1] + light[2]) / normal_len
    return np.rint(np.clip(shade, 0, 1) * 255).astype(np.uint8)


def save_gray(path, pixels):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    Image.fromarray(pixels, "L").save(path)


def downsample_hillshade(h, n=1025):
    shade = height_gradient_hillshade(h, spacing=2.0)
    step = round((h.shape[0] - 1) / (n - 1))
    return shade[::step, ::step]


def crop_indices(center, metres=1600, n=4097):
    half = metres / 4
    cx = (center[0] + 4096) / 2
    cz = (center[1] + 4096) / 2
    size = metres // 2
    x0 = int(np.clip(round(cx - half), 0, n - size))
    z0 = int(np.clip(round(cz - half), 0, n - size))
    return z0, z0 + size, x0, x0 + size


def make_previews(before, stage_outputs, protection, previews, repro_mask=None):
    previews = Path(previews)
    previews.mkdir(parents=True, exist_ok=True)
    a = stage_outputs.get("A", before)
    c = stage_outputs.get("C", a)
    b = stage_outputs.get("B", c)
    save_gray(previews / "hillshade_before_after.png", np.concatenate([downsample_hillshade(before), downsample_hillshade(b)], axis=1))
    regions = json.loads((ROOT / "world/regions/regions.json").read_text(encoding="utf-8"))["regions"]
    centres = {r["id"]: r["centre"] for r in regions if r["id"] in {"weisswall", "aschgrat", "lyrenschlucht", "dornengang"}}
    centres["spiegelstrom_se"] = [2100, 2700]
    centres["ne_rim"] = [2900, -3300]
    for name, centre in centres.items():
        z0, z1, x0, x1 = crop_indices(centre)
        rows = []
        for left, right in ((before, a), (a, c), (c, b)):
            rows.append(np.concatenate([
                height_gradient_hillshade(left[z0:z1, x0:x1]),
                height_gradient_hillshade(right[z0:z1, x0:x1])
            ], axis=1))
        save_gray(previews / f"crop_{name}_stages.png", np.concatenate(rows, axis=0))
    mask = np.rint(np.clip(protection, 0, 1) * 255).astype(np.uint8)
    save_gray(previews / "protection_mask.png", resize_bilinear(mask, 1025).astype(np.uint8))
    if repro_mask is not None:
        save_gray(previews / "repro_mask.png", np.rint(np.clip(repro_mask, 0, 1) * 255).astype(np.uint8))


def percentiles(values):
    values = np.asarray(values)
    if values.size == 0:
        return {"p50": 0.0, "p95": 0.0, "p99": 0.0, "max": 0.0, "fractionGt0_5m": 0.0}
    return {
        "p50": float(np.percentile(values, 50)),
        "p95": float(np.percentile(values, 95)),
        "p99": float(np.percentile(values, 99)),
        "max": float(values.max()),
        "fractionGt0_5m": float(np.mean(values > 0.5)),
    }


def delta_stats(delta, erosion_mask=None):
    absolute = np.abs(delta)
    result = {"all": percentiles(absolute)}
    if erosion_mask is not None:
        result["insideErosionZone"] = percentiles(absolute[erosion_mask])
        result["outsideErosionZone"] = percentiles(absolute[~erosion_mask])
    return result


def verify_identity(final, protection, manifest, out):
    identical = []
    fully_protected = []
    stride = manifest["samples"] - 1
    for tz in range(manifest["tilesZ"]):
        for tx in range(manifest["tilesX"]):
            tile_w = protection[tz * stride:tz * stride + manifest["samples"],
                                tx * stride:tx * stride + manifest["samples"]]
            name = f"{tx}_{tz}"
            if np.all(tile_w == 0):
                fully_protected.append(name)
            if (Path(out) / f"{tx}_{tz}.r16").read_bytes() == base_tile_bytes(ROOT, tx, tz):
                identical.append(name)
    missing_protected = sorted(set(fully_protected) - set(identical))
    assert not missing_protected, f"fully protected tiles changed: {missing_protected}"
    slice_tiles = {"8_10", "9_10", "8_11", "9_11"}
    missing_slice = sorted(slice_tiles - set(identical))
    assert not missing_slice, f"slice tiles changed: {missing_slice}"
    return identical, fully_protected


def parse_stages(value):
    stages = {part.strip().upper() for part in value.split(",") if part.strip()}
    invalid = stages - {"A", "B", "C"}
    if invalid:
        raise ValueError(f"unknown stages: {sorted(invalid)}")
    return stages


def run(out=None, stats=False, previews=DEFAULT_PREVIEWS, stages=DEFAULT_STAGES, kdt=EROSION_KDT):
    started = time.perf_counter()
    selected = parse_stages(stages)
    out = Path(out) if out else ROOT / "world/terrain/runtime"
    timings = {}
    t = time.perf_counter()
    base, manifest = load_base(ROOT)
    timings["load base"] = time.perf_counter() - t

    t = time.perf_counter()
    gen_v1 = cached_generator("v1")
    timings["generate v1/cache load"] = time.perf_counter() - t
    repro = reproducibility_report(gen_v1, base)
    repro["gate"] = "pass" if repro["maxAbsOutsidePostEditedTiles"] <= 0.03 else "reported-mismatch-masked"

    t = time.perf_counter()
    protection, protection_coarse = protection_weight(load_world_json())
    # Preserve the 1-2 extreme minHeight/maxHeight anchor points at the outer map corners so
    # uint16 quantization stays full-range [0, 65535] without changing manifest.json or slice tiles.
    extrema = (base >= manifest["maxHeight"] - 0.05) | (base <= manifest["minHeight"] + 0.05)
    if np.any(extrema):
        extrema_coarse = dilate_binary_square(extrema[::4, ::4], 1)
        extrema_dist_m = np.sqrt(distance_transform_cells(extrema_coarse)) * 8.0
        extrema_w_coarse = smoothstep(0.0, 40.0, extrema_dist_m)
        protection_coarse = protection_coarse * extrema_w_coarse
        protection = protection * resize_bilinear(extrema_w_coarse, base.shape[0])
        protection[extrema] = 0.0
    repro_full, repro_coarse, repro_mask_stats = reproducibility_mask(base, gen_v1)
    protection_a = protection * repro_full
    zone, _zone_coarse = region_zone()
    timings["protection and region masks"] = time.perf_counter() - t

    current = base.copy()
    outputs = {}
    stage_stats = {}

    if "A" in selected:
        t = time.perf_counter()
        gen_v2 = cached_generator("v2")
        change = protection_a * (gen_v2.astype(np.float64) - gen_v1.astype(np.float64))
        current = current + change
        timings["A source generator delta (escarpment canyons)"] = time.perf_counter() - t
    else:
        change = None

    erosion_mask = protection > 0.5
    if change is not None:
        stage_stats["A"] = delta_stats(change, erosion_mask)
    outputs["A"] = current.copy()

    # Geologically, limestone plateau/escarpment strata (C) precede branching MFD erosion (B)
    # so hydraulic gullies naturally notch cliff rims and sculpt mountain flanks.
    if "C" in selected:
        t = time.perf_counter()
        ledge, _slope = limestone_escarpments(current, zone)
        change = protection * ledge
        current = current + change
        stage_stats["C"] = delta_stats(change, erosion_mask)
        timings["C limestone escarpments and plateaus"] = time.perf_counter() - t
    outputs["C"] = current.copy()

    erosion_tuning = None
    if "B" in selected:
        t = time.perf_counter()
        delta, gain, gain8, delta8, clamp_info = erosion_stage(current, kdt=kdt, protection8=protection_coarse)
        change = protection * gain * delta
        current = current + change
        stage_stats["B"] = delta_stats(change, erosion_mask)
        active8 = (protection_coarse > 0.5) & (gain8 > 0.5)
        raw_abs = np.abs(delta8[active8])
        erosion_tuning = {
            "activeDeltaP50": float(np.percentile(raw_abs, 50)),
            "activeDeltaP95": float(np.percentile(raw_abs, 95)),
            "activeDeltaMax": float(raw_abs.max()),
            "activeSamples": int(active8.sum()),
            "clamp": clamp_info,
        }
        timings["B MFD hydraulic erosion"] = time.perf_counter() - t
    outputs["B"] = current.copy()

    final = np.clip(current, manifest["minHeight"], manifest["maxHeight"])
    stage_stats["total"] = delta_stats(final - base, erosion_mask)
    t = time.perf_counter()
    write_tiles(final, manifest, out)
    timings["encode/write"] = time.perf_counter() - t
    identical, fully_protected = verify_identity(final, protection, manifest, out)

    t = time.perf_counter()
    make_previews(base, outputs, protection, previews, repro_coarse)
    timings["previews"] = time.perf_counter() - t
    timings["total"] = time.perf_counter() - started

    payload = {
        "baseRevision": BASE_REV,
        "out": str(out),
        "previews": str(previews),
        "stages": sorted(selected),
        "erosionKdt": kdt,
        "erosionTuning": erosion_tuning,
        "reproducibility": {k: v for k, v in repro.items() if k != "perTileMax"},
        "reproducibilityMask": repro_mask_stats,
        "byteIdenticalTiles": identical,
        "fullyProtectedTiles": fully_protected,
        "stats": stage_stats,
        "timingsSeconds": timings,
        "protectionZeroFraction": float(np.mean(protection == 0)),
        "zoneMean": float(zone.mean()),
    }
    print(json.dumps(payload, indent=2))
    if stats:
        Path(previews).mkdir(parents=True, exist_ok=True)
        (Path(previews) / "geology_stats.json").write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")
    return payload


def main(argv=None):
    parser = argparse.ArgumentParser()
    parser.add_argument("--out", default=str(ROOT / "world/terrain/runtime"))
    parser.add_argument("--stats", action="store_true")
    parser.add_argument("--previews", default=str(DEFAULT_PREVIEWS))
    parser.add_argument("--stages", default=DEFAULT_STAGES)
    parser.add_argument("--erode-kdt", type=float, default=EROSION_KDT)
    args = parser.parse_args(argv)
    run(args.out, args.stats, args.previews, args.stages, args.erode_kdt)


if __name__ == "__main__":
    main()
