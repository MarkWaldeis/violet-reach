"""Offline geology post-process for the committed runtime heightfield.

The pass is anchored to a reproducibility gate for the original generator and
then applies three independent, previewable stages: source-generation delta,
stream-power erosion, and sparse chalk ledges.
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

import build_world as bw

ROOT = Path(__file__).resolve().parents[2]
BASE_REV = "88720e1"
SEED = 73129
DEFAULT_PREVIEWS = Path.home() / "devin-screenshots" / "violet-reach" / "terrain-r8"
SLICE_TOUCHED_TILES = {"8_10", "8_11", "9_10", "9_11"}
EROSION_KDT = 0.005
DEFAULT_STAGES = "A"
EROSION_DIFFUSE_KD = 0.01


def smoothstep(edge0, edge1, value):
    t = np.clip((value - edge0) / (edge1 - edge0), 0, 1)
    return t * t * (3 - 2 * t)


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
    result = np.ones_like(x, dtype=np.float64)
    xs, zs = x[0], z[:, 0]
    for river in rivers:
        points = river["polyline"]
        for a, b in zip(points[:-1], points[1:]):
            vx, vz = b[0] - a[0], b[1] - a[1]
            denom = vx * vx + vz * vz
            if denom == 0:
                continue
            margin = max(a[3], b[3]) / 2 + 370
            xsl = axis_slice(xs, min(a[0], b[0]) - margin, max(a[0], b[0]) + margin)
            zsl = axis_slice(zs, min(a[1], b[1]) - margin, max(a[1], b[1]) + margin)
            xx, zz = x[zsl, xsl], z[zsl, xsl]
            t = np.clip(((xx - a[0]) * vx + (zz - a[1]) * vz) / denom, 0, 1)
            dist = np.hypot(xx - (a[0] + t * vx), zz - (a[1] + t * vz))
            width = a[3] + t * (b[3] - a[3])
            result[zsl, xsl] = np.minimum(result[zsl, xsl], smoothstep(width / 2 + 60, width / 2 + 360, dist))
    return result


def polygon_inside(n, polygon):
    scale = (n - 1) / 8192.0
    xy = [((px + 4096) * scale, (pz + 4096) * scale) for px, pz in polygon]
    image = Image.new("L", (n, n), 0)
    ImageDraw.Draw(image).polygon(xy, fill=1)
    return np.asarray(image, dtype=bool)


def lake_weight(x, z, lakes):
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
            xsl = axis_slice(xs, min(a[0], b[0]) - 410, max(a[0], b[0]) + 410)
            zsl = axis_slice(zs, min(a[1], b[1]) - 410, max(a[1], b[1]) + 410)
            xx, zz = x[zsl, xsl], z[zsl, xsl]
            t = np.clip(((xx - a[0]) * vx + (zz - a[1]) * vz) / denom, 0, 1)
            dist[zsl, xsl] = np.minimum(dist[zsl, xsl], np.hypot(xx - (a[0] + t * vx), zz - (a[1] + t * vz)))
        weight = smoothstep(120, 400, dist)
        weight[inside] = 0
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
    expanded = {k: bounds[k] + (300 if k.startswith("max") else -300) for k in bounds}
    ws = smoothstep(0, 500, rect_distance(x, z, expanded))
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


def carve_v2(h, axis, rivers, lakes):
    # Exact carve() with warped far river banks; lake carving and the inner corridor are unchanged.
    spacing = float(axis[1] - axis[0])
    xx, yy = np.meshgrid(axis, axis)
    for lake in lakes:
        _, cx, cy, r, level = lake
        d = bw.lake_distance(xx, yy, lake, rivers)
        bank = np.maximum(d, 0)
        target = level + np.where(d < 0, -22 * bw.smoothstep(-d / 180), bw.bank_rise(bank))
        shore = bw.smoothstep((180 - abs(d)) / 100)
        h[:] = np.minimum(h, target) * (1 - shore) + target * shore
    del xx, yy
    for _, points in rivers:
        maximum = float(h.max())
        for p, q in zip(points[:-1], points[1:]):
            pad = max(p[3], q[3]) * .5 + max(100, (maximum - min(p[2], q[2]) + 6) / .385 + 12)
            lo = np.maximum(0, np.floor((np.minimum(p[:2], q[:2]) - pad - axis[0]) / spacing).astype(int))
            hi = np.minimum(len(axis), np.ceil((np.maximum(p[:2], q[:2]) + pad - axis[0]) / spacing).astype(int) + 1)
            vec = q[:2] - p[:2]
            for row in range(lo[1], hi[1], 128):
                end = min(row + 128, hi[1])
                xx, yy = axis[None, lo[0]:hi[0]], axis[row:end, None]
                t = np.clip(((xx - p[0]) * vec[0] + (yy - p[1]) * vec[1]) / np.dot(vec, vec), 0, 1)
                d = np.sqrt((xx - p[0] - t * vec[0]) ** 2 + (yy - p[1] - t * vec[1]) ** 2)
                level, width = p[2] + t * (q[2] - p[2]), p[3] + t * (q[3] - p[3])
                bank = np.maximum(d - width * .5, 0)
                fade = bw.smoothstep((bank - 120) / 180)
                warped = bank + fade * (45 * bw.noise(xx, yy, 320, 201) + 14 * bw.noise(xx, yy, 75, 202))
                warped = np.maximum(warped, 0)
                bed = np.where(d < width * .5, level - 2.5 + 2.15 * bw.smoothstep(d / (width * .5)),
                               level - .35 + bw.bank_rise(warped))
                cut = np.s_[row:end, lo[0]:hi[0]]
                h[cut] = np.minimum(h[cut], bed)
    if any(lake[0] == 'Spiegelsee' for lake in lakes):
        ix = np.flatnonzero((axis >= 330) & (axis <= 630))
        iy = np.flatnonzero((axis >= -1654) & (axis <= -1354))
        if len(ix) and len(iy):
            cut = np.ix_(iy, ix)
            h[cut] = bw.inlet_terrain(axis[ix][None, :], axis[iy][:, None], h[cut])
    return h


def carve_lake_rows(args):
    row0, row1, band, axis, rivers, lakes = args
    out = band.copy()
    xx, yy = axis[None, :], axis[row0:row1, None]
    for lake in lakes:
        d = bw.lake_distance(xx, yy, lake, rivers)
        bank = np.maximum(d, 0)
        target = lake[4] + np.where(d < 0, -22 * bw.smoothstep(-d / 180), bw.bank_rise(bank))
        shore = bw.smoothstep((180 - abs(d)) / 100)
        out[:] = np.minimum(out, target) * (1 - shore) + target * shore
    return row0, out


def carve_river_rows(args):
    row0, row1, band, axis, points, maximum, spacing, warp_banks = args
    out = band.copy()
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
        if warp_banks:
            fade = bw.smoothstep((bank - 120) / 180)
            bank = bank + fade * (45 * bw.noise(xx, yy, 320, 201) + 14 * bw.noise(xx, yy, 75, 202))
            bank = np.maximum(bank, 0)
        bed = np.where(d < width * .5, level - 2.5 + 2.15 * bw.smoothstep(d / (width * .5)),
                       level - .35 + bw.bank_rise(bank))
        rows = slice(ra - row0, rb - row0)
        cols = slice(int(lo[0]), int(hi[0]))
        out[rows, cols] = np.minimum(out[rows, cols], bed)
    return row0, out


def carve_parallel(h, axis, rivers, lakes, warp_banks=False, workers=8):
    # Algebraically identical to carve(): repeated np.minimum operations commute,
    # so independent output row bands can be evaluated concurrently.
    spacing = float(axis[1] - axis[0])
    rows = [(r, min(r + 128, len(axis))) for r in range(0, len(axis), 128)]
    pool = mp.Pool(min(workers, len(rows))) if workers > 1 and len(rows) > 1 else None
    try:
        lake_tasks = [(r0, r1, h[r0:r1], axis, rivers, lakes) for r0, r1 in rows]
        if pool is None:
            lake_results = [carve_lake_rows(task) for task in lake_tasks]
        else:
            lake_results = pool.map(carve_lake_rows, lake_tasks, chunksize=1)
        for r0, band in lake_results:
            h[r0:r0 + len(band)] = band
        for _, points in rivers:
            maximum = float(h.max())
            tasks = [(r0, r1, h[r0:r1], axis, points, maximum, spacing, warp_banks) for r0, r1 in rows]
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
    path = Path(tempfile.gettempdir()) / f"violet_reach_geology_{kind}_88720e1.npy"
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


def d8_receivers(filled):
    n, m = filled.shape
    centre = filled[1:-1, 1:-1]
    receiver_i = np.full(centre.shape, -1, dtype=np.int32)
    distance_i = np.full(centre.shape, np.inf, dtype=np.float32)
    best = np.zeros(centre.shape, dtype=np.float64)
    rows = np.arange(1, n - 1, dtype=np.int64)[:, None]
    cols = np.arange(1, m - 1, dtype=np.int64)[None, :]
    for dz, dx in ((-1, -1), (-1, 0), (-1, 1), (0, -1), (0, 1), (1, -1), (1, 0), (1, 1)):
        dist = math.hypot(dz, dx) * 8.0
        neighbour = filled[1 + dz:n - 1 + dz, 1 + dx:m - 1 + dx]
        drop = (centre - neighbour) / dist
        better = drop > best
        best[better] = drop[better]
        receiver_i[better] = ((rows + dz) * m + cols + dx)[better]
        distance_i[better] = dist
    receiver = np.full((n, m), -1, dtype=np.int32)
    distance = np.zeros((n, m), dtype=np.float32)
    receiver[1:-1, 1:-1] = receiver_i
    distance[1:-1, 1:-1] = distance_i
    return receiver.ravel(), distance.ravel()


def compute_routing(filled):
    receiver, distance = d8_receivers(filled)
    flat = filled.ravel()
    order_desc = np.argsort(flat)[::-1]
    area = np.full(flat.shape, 64.0, dtype=np.float64)
    rf = receiver
    af = area
    for i in order_desc:
        r = rf[i]
        if r >= 0:
            af[r] += af[i]
    return receiver, distance, area, order_desc


def diffuse(h, kd=0.12):
    centre = h[1:-1, 1:-1]
    lap = (h[:-2, 1:-1] + h[2:, 1:-1] + h[1:-1, :-2] + h[1:-1, 2:] - 4 * centre)
    centre += kd * lap


def stream_power_erode(start, kdt=EROSION_KDT, iterations=40, diffuse_kd=EROSION_DIFFUSE_KD, freeze_mask=None):
    h = start.astype(np.float64, copy=True)
    frozen = np.asarray(freeze_mask, dtype=bool) if freeze_mask is not None else None
    route_lists = None
    sqrt = math.sqrt
    for iteration in range(iterations):
        if iteration % 10 == 0:
            filled = priority_flood(h)
            receiver, distance, area, order_desc = compute_routing(filled)
            route_lists = (receiver.tolist(), distance.tolist(), area.tolist(), order_desc[::-1].tolist())
        receivers, distances, areas, ascending = route_lists
        hf = h.ravel()
        heights = hf.tolist()
        for i in ascending:
            r = receivers[i]
            if r >= 0:
                factor = kdt * sqrt(areas[i]) / distances[i]
                heights[i] = (heights[i] + factor * heights[r]) / (1 + factor)
        hf[:] = heights
        diffuse(h, diffuse_kd)
        if frozen is not None:
            h[frozen] = start[frozen]
    return h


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
    base = np.maximum(smoothstep(330, 450, h), smoothstep(14, 24, slope))
    return base * (1 - smoothstep(40, 55, slope))


def erosion_cliff_mask(h):
    slope = slope8_degrees(h)
    cliff8 = slope[::4, ::4] > 45
    dilated = dilate_binary_square(cliff8, 2)
    distance_m = np.sqrt(distance_transform_cells(dilated)) * 8.0
    c8 = smoothstep(0.0, 24.0, distance_m)
    return resize_bilinear(c8, h.shape[0]), c8


def erosion_stage(ha, kdt=EROSION_KDT):
    h8 = ha[::4, ::4]
    cliff, cliff8 = erosion_cliff_mask(ha)
    frozen = cliff8 == 0
    eroded = stream_power_erode(h8, kdt=kdt, diffuse_kd=EROSION_DIFFUSE_KD, freeze_mask=frozen)
    raw_delta8 = eroded - h8
    clamped = np.clip(raw_delta8, -60, 20)
    active8 = (erosion_zone_gain(ha)[::4, ::4] * cliff8) > 0.5
    clamp_info = {
        "lowerHits": int(np.count_nonzero(raw_delta8 < -60)),
        "upperHits": int(np.count_nonzero(raw_delta8 > 20)),
        "activeLowerHits": int(np.count_nonzero((raw_delta8 < -60) & active8)),
        "activeUpperHits": int(np.count_nonzero((raw_delta8 > 20) & active8)),
        "activeSamples": int(np.count_nonzero(active8)),
        "frozenSamples": int(np.count_nonzero(frozen)),
    }
    clamp_info["hitFraction"] = float((clamp_info["lowerHits"] + clamp_info["upperHits"]) / raw_delta8.size)
    clamp_info["activeHitFraction"] = float((clamp_info["activeLowerHits"] + clamp_info["activeUpperHits"]) / max(1, clamp_info["activeSamples"]))
    delta8 = clamped
    delta = binomial3(resize_bilinear(delta8, ha.shape[0]))
    gain = erosion_zone_gain(ha) * cliff
    gain8 = gain[::4, ::4]
    return delta, gain, gain8, delta8, clamp_info


def chalk_ledges(h, zone):
    coords = np.linspace(-4096, 4096, h.shape[0])
    xx, zz = np.meshgrid(coords, coords)
    slope = slope8_degrees(h)
    n700 = bw.noise(xx, zz, 700, 170)
    n300 = bw.noise(xx, zz, 300, 171)
    n60 = bw.noise(xx, zz, 60, 172)
    step = 45 + 12 * n700
    phase = 0.35 * n300
    hj = h + 6 * n60
    tt = hj / step + phase
    frac = tt - np.floor(tt)
    profile = smoothstep(0.72, 0.98, frac)
    ht = (np.floor(tt) + profile - phase) * step - 6 * n60
    band = smoothstep(35, 45, slope) * (1 - smoothstep(78, 86, slope))
    return zone * band * 0.5 * (ht - h), slope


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
    b = stage_outputs.get("B", a)
    c = stage_outputs.get("C", b)
    save_gray(previews / "hillshade_before_after.png", np.concatenate([downsample_hillshade(before), downsample_hillshade(c)], axis=1))
    regions = json.loads((ROOT / "world/regions/regions.json").read_text(encoding="utf-8"))["regions"]
    centres = {r["id"]: r["centre"] for r in regions if r["id"] in {"weisswall", "aschgrat", "lyrenschlucht", "dornengang"}}
    centres["ne_rim"] = [2900, -3300]
    for name, centre in centres.items():
        z0, z1, x0, x1 = crop_indices(centre)
        rows = []
        for left, right in ((before, a), (a, b), (b, c)):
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
    repro_full, repro_coarse, repro_mask_stats = reproducibility_mask(base, gen_v1)
    protection = protection * repro_full
    zone, zone_coarse = region_zone()
    timings["protection and region masks"] = time.perf_counter() - t

    current = base.copy()
    outputs = {}
    stage_stats = {}

    if "A" in selected:
        t = time.perf_counter()
        gen_v2 = cached_generator("v2")
        change = protection * (gen_v2.astype(np.float64) - gen_v1.astype(np.float64))
        new = current + change
        timings["A source generator delta"] = time.perf_counter() - t
        current = new
    else:
        change = None

    gain_for_zone = erosion_zone_gain(current) * erosion_cliff_mask(current)[0]
    erosion_mask = gain_for_zone > 0
    erosion_tuning = None
    if change is not None:
        stage_stats["A"] = delta_stats(change, erosion_mask)
    outputs["A"] = current.copy()

    if "B" in selected:
        t = time.perf_counter()
        delta, gain, gain8, delta8, clamp_info = erosion_stage(current, kdt=kdt)
        change = protection * gain * delta
        new = current + change
        stage_stats["B"] = delta_stats(change, erosion_mask)
        active8 = gain8 > 0.5
        raw_abs = np.abs(delta8[active8])
        erosion_tuning = {"activeDeltaP95": float(np.percentile(raw_abs, 95)), "activeDeltaMax": float(raw_abs.max()), "activeSamples": int(active8.sum()), "clamp": clamp_info}
        timings["B stream-power erosion"] = time.perf_counter() - t
        current = new
    outputs["B"] = current.copy()

    if "C" in selected:
        t = time.perf_counter()
        ledge, slope = chalk_ledges(current, zone)
        change = protection * ledge
        new = current + change
        stage_stats["C"] = delta_stats(change, erosion_mask)
        timings["C sparse chalk ledges"] = time.perf_counter() - t
        current = new
    outputs["C"] = current.copy()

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
