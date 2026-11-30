"""Offline geology post-process for the committed runtime heightfield.

Phase 1 analysis tool: deterministic, tile-based, and never derived from the
current output tiles (the base revision is read through git every time).
"""
import argparse
import hashlib
import json
import math
import subprocess
import time
from pathlib import Path

import numpy as np
from numpy.lib.stride_tricks import sliding_window_view
from PIL import Image, ImageDraw

from build_world import noise

ROOT = Path(__file__).resolve().parents[2]
BASE_REV = "88720e1"
SEED = 73129
DEFAULT_PREVIEWS = Path.home() / "devin-screenshots" / "violet-reach" / "terrain-r8"


def smoothstep(edge0, edge1, value):
    t = np.clip((value - edge0) / (edge1 - edge0), 0, 1)
    return t * t * (3 - 2 * t)


def resize_bilinear(a, out_n):
    pos = np.linspace(0, a.shape[0] - 1, out_n)
    z0 = np.floor(pos).astype(int)
    z1 = np.minimum(z0 + 1, a.shape[0] - 1)
    fz = pos - z0
    rows = a[z0] * (1 - fz)[:, None] + a[z1] * fz[:, None]
    x0 = z0
    x1 = z1
    fx = fz
    cols = rows[:, x0] * (1 - fx)[None, :] + rows[:, x1] * fx[None, :]
    return cols


def moving_extreme(a, size, axis, maximum=True):
    pad = size // 2
    padded = np.pad(a, [(pad, pad) if i == axis else (0, 0) for i in range(2)], mode="edge")
    windows = sliding_window_view(padded, size, axis=axis)
    return windows.max(axis=-1) if maximum else windows.min(axis=-1)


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


def morphological_close(a, size):
    dilated = moving_extreme(a, size, 1, True)
    dilated = moving_extreme(dilated, size, 0, True)
    eroded = moving_extreme(dilated, size, 1, False)
    return moving_extreme(eroded, size, 0, False)


def binomial3(a):
    p = np.pad(a, 1, mode="edge")
    return (p[:-2, :-2] + 2 * p[:-2, 1:-1] + p[:-2, 2:]
            + 2 * p[1:-1, :-2] + 4 * p[1:-1, 1:-1] + 2 * p[1:-1, 2:]
            + p[2:, :-2] + 2 * p[2:, 1:-1] + p[2:, 2:]) / 16


def rect_distance(x, z, bounds):
    dx = np.maximum(np.maximum(bounds["minX"] - x, x - bounds["maxX"]), 0)
    dz = np.maximum(np.maximum(bounds["minZ"] - z, z - bounds["maxZ"]), 0)
    return np.hypot(dx, dz)


def axis_slice(coords, lo, hi):
    spacing = coords[1] - coords[0]
    i0 = max(0, int(np.floor((lo - coords[0]) / spacing)))
    i1 = min(len(coords), int(np.ceil((hi - coords[0]) / spacing)) + 1)
    return slice(i0, max(i0 + 1, i1))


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


def polygon_inside(n, coords, polygon):
    # PIL pixel centres correspond to coarse-sample centres; this is only a mask rasterisation aid.
    scale = (n - 1) / 8192.0
    xy = [((px + 4096) * scale, (pz + 4096) * scale) for px, pz in polygon]
    image = Image.new("L", (n, n), 0)
    ImageDraw.Draw(image).polygon(xy, fill=1)
    return np.asarray(image, dtype=bool)


def lake_weight(x, z, lakes, coords):
    result = np.ones_like(x, dtype=np.float64)
    n = x.shape[0]
    xs, zs = x[0], z[:, 0]
    for lake in lakes:
        outline = lake["outline"]
        inside = polygon_inside(n, coords, outline)
        dist = np.full_like(x, np.inf, dtype=np.float64)
        for a, b in zip(outline, outline[1:] + outline[:1]):
            vx, vz = b[0] - a[0], b[1] - a[1]
            denom = vx * vx + vz * vz
            if denom == 0:
                continue
            margin = 410
            xsl = axis_slice(xs, min(a[0], b[0]) - margin, max(a[0], b[0]) + margin)
            zsl = axis_slice(zs, min(a[1], b[1]) - margin, max(a[1], b[1]) + margin)
            xx, zz = x[zsl, xsl], z[zsl, xsl]
            t = np.clip(((xx - a[0]) * vx + (zz - a[1]) * vz) / denom, 0, 1)
            dist[zsl, xsl] = np.minimum(dist[zsl, xsl], np.hypot(xx - (a[0] + t * vx), zz - (a[1] + t * vz)))
        w = smoothstep(120, 400, dist)
        w[inside] = 0
        result = np.minimum(result, w)
    return result


def protection_weight(world):
    n = 1025
    coords = np.linspace(-4096, 4096, n)
    x, z = np.meshgrid(coords, coords)
    bounds = dict(world["slice"]["bounds"])
    expanded = {k: bounds[k] + (300 if k.startswith("max") else -300) for k in bounds}
    ws = smoothstep(0, 500, rect_distance(x, z, expanded))
    wr = river_weight(x, z, world["hydrology"]["rivers"])
    wl = lake_weight(x, z, world["hydrology"]["lakes"], coords)
    coarse = np.minimum(ws, np.minimum(wr, wl))
    return resize_bilinear(coarse, 4097), coarse


def region_zone():
    data = json.loads((ROOT / "world/regions/regions.json").read_text(encoding="utf-8"))["regions"]
    wanted = {"weisswall", "aschgrat", "lyrenschlucht", "dornengang"}
    indices = {r["index"] for r in data if r["id"] in wanted}
    image = np.asarray(Image.open(ROOT / "world/regions/regions.png").convert("L"))
    mask = np.isin(image, list(indices)).astype(np.float64)
    for axis in (0, 1):
        mask = moving_mean(mask, 19, axis)  # 152 m on the 8 m region grid
    return resize_bilinear(mask, 4097), mask


def bilinear_sample_height(h, x, z):
    x0 = np.floor(x).astype(int)
    z0 = np.floor(z).astype(int)
    fx = x - x0
    fz = z - z0
    x0 = np.clip(x0, 0, h.shape[1] - 2)
    z0 = np.clip(z0, 0, h.shape[0] - 2)
    h00 = h[z0, x0]
    h10 = h[z0, x0 + 1]
    h01 = h[z0 + 1, x0]
    h11 = h[z0 + 1, x0 + 1]
    return (h00 * (1 - fx) + h10 * fx) * (1 - fz) + (h01 * (1 - fx) + h11 * fx) * fz, x0, z0, fx, fz


def erode_droplets(source, droplets=1_500_000, batch_size=250_000, max_steps=64, seed=SEED):
    h = source.copy()
    rng = np.random.default_rng(seed)
    inertia, capacity_factor = 0.05, 4.0
    min_capacity, erode_speed, deposit_speed = 0.01, 0.3, 0.3
    evaporate_speed, gravity = 0.02, 4.0
    n = h.shape[0]
    batches = math.ceil(droplets / batch_size)
    for _batch in range(batches):
        count = min(batch_size, droplets - _batch * batch_size)
        x = rng.random(count) * (n - 3) + 1
        z = rng.random(count) * (n - 3) + 1
        angle = rng.random(count) * 2 * np.pi
        dx, dz = np.cos(angle), np.sin(angle)
        speed = np.ones(count)
        water = np.ones(count)
        sediment = np.zeros(count)
        active = np.ones(count, dtype=bool)
        for _step in range(max_steps):
            if not active.any():
                break
            height, x0, z0, fx, fz = bilinear_sample_height(h, x, z)
            h00 = h[z0, x0]
            h10 = h[z0, x0 + 1]
            h01 = h[z0 + 1, x0]
            h11 = h[z0 + 1, x0 + 1]
            gx = (h10 - h00) * (1 - fz) + (h11 - h01) * fz
            gz = (h01 - h00) * (1 - fx) + (h11 - h10) * fx
            dx = dx * inertia - gx * (1 - inertia)
            dz = dz * inertia - gz * (1 - inertia)
            length = np.hypot(dx, dz)
            length = np.where(length < 1e-9, 1.0, length)
            dx, dz = dx / length, dz / length
            nx, nz = x + dx, z + dz
            inside = active & (nx >= 0) & (nz >= 0) & (nx < n - 1) & (nz < n - 1)
            active &= inside
            if not active.any():
                continue
            new_height, *_ = bilinear_sample_height(h, nx, nz)
            delta_h = new_height - height
            capacity = np.maximum(-delta_h, min_capacity) * speed * water * capacity_factor
            depositing = active & ((sediment > capacity) | (delta_h > 0))
            eroding = active & ~depositing

            for mask, is_deposit in ((depositing, True), (eroding, False)):
                if not mask.any():
                    continue
                if is_deposit:
                    amount = np.where(delta_h[mask] > 0,
                                      np.minimum(delta_h[mask], sediment[mask]),
                                      (sediment[mask] - capacity[mask]) * deposit_speed)
                    amount = np.maximum(amount, 0)
                else:
                    amount = np.minimum((capacity[mask] - sediment[mask]) * erode_speed,
                                        np.maximum(-delta_h[mask], 0))
                    amount = np.maximum(amount, 0)
                idx = np.flatnonzero(mask)
                xx0, zz0, fxx, fzz = x0[idx], z0[idx], fx[idx], fz[idx]
                signed = amount if is_deposit else -amount
                weights = ((1 - fxx) * (1 - fzz), fxx * (1 - fzz), (1 - fxx) * fzz, fxx * fzz)
                for ox, oz, weight in ((0, 0, weights[0]), (1, 0, weights[1]), (0, 1, weights[2]), (1, 1, weights[3])):
                    np.add.at(h, (zz0 + oz, xx0 + ox), signed * weight)
                if is_deposit:
                    sediment[idx] -= amount
                else:
                    sediment[idx] += amount
            speed = np.sqrt(np.maximum(0, speed * speed - delta_h * gravity))
            water *= 1 - evaporate_speed
            x, z = nx, nz
    return h


def slope_degrees(h, spacing=2.0, smooth_samples=5, offset=2):
    sm = moving_mean(h, smooth_samples, 0)
    sm = moving_mean(sm, smooth_samples, 1)
    p = np.pad(sm, ((offset, offset), (offset, offset)), mode="edge")
    dz = (p[2 * offset:, offset:-offset] - p[:-2 * offset, offset:-offset]) / (2 * offset * spacing)
    dx = (p[offset:-offset, 2 * offset:] - p[offset:-offset, :-2 * offset]) / (2 * offset * spacing)
    return np.degrees(np.arctan(np.hypot(dx, dz)))


def process(h0, protection, zone, droplets=1_500_000, batch_size=250_000, max_steps=64, seed=SEED, timings=None):
    def mark(name, start):
        if timings is not None:
            timings[name] = timings.get(name, 0) + time.perf_counter() - start

    t = time.perf_counter()
    closed = morphological_close(h0, 37)
    h1 = h0 + protection * (closed - h0)
    mark("groove fill", t)

    t = time.perf_counter()
    h1_4 = h1[::2, ::2]
    eroded = erode_droplets(h1_4, droplets, batch_size, max_steps, seed)
    delta = binomial3(eroded - h1_4)
    delta_full = resize_bilinear(delta, h0.shape[0])
    delta_full = np.clip(delta_full, -40, 40)
    slope = slope_degrees(h1)
    gain = np.maximum(smoothstep(330, 430, h1), smoothstep(18, 28, slope))
    gain = np.maximum(gain, 0.3)
    h2 = h1 + protection * gain * delta_full
    mark("hydraulic erosion", t)

    t = time.perf_counter()
    coords = np.linspace(-4096, 4096, h0.shape[0])
    xx, zz = np.meshgrid(coords, coords)
    n700 = noise(xx, zz, 700, 170)
    n300 = noise(xx, zz, 300, 171)
    n60 = noise(xx, zz, 60, 172)
    step = 26 + 10 * n700
    phase = 0.35 * n300
    hj = h2 + 6 * n60
    tt = hj / step + phase
    frac = tt - np.floor(tt)
    profile = smoothstep(0.55, 0.95, frac)
    ht = (np.floor(tt) + profile - phase) * step - 6 * n60
    band = smoothstep(22, 32, slope) * (1 - smoothstep(72, 82, slope))
    h3 = h2 + protection * zone * band * 0.65 * (ht - h2)
    mark("chalk benches", t)
    return (h1, h2, h3), {"slope": slope, "erosionDelta": delta_full, "gain": gain, "benchDelta": ht - h2}


def load_world_json():
    return {
        "slice": json.loads((ROOT / "world/slice.json").read_text(encoding="utf-8")),
        "hydrology": json.loads((ROOT / "world/hydrology.json").read_text(encoding="utf-8")),
    }


def load_base(repo=ROOT):
    manifest = json.loads((repo / "world/terrain/runtime/manifest.json").read_text(encoding="utf-8"))
    n = manifest["tilesX"] * (manifest["samples"] - 1) + 1
    h = np.empty((n, n), dtype=np.float64)
    low, high = manifest["minHeight"], manifest["maxHeight"]
    scale = (high - low) / 65535
    for tz in range(manifest["tilesZ"]):
        for tx in range(manifest["tilesX"]):
            name = f"world/terrain/runtime/{tx}_{tz}.r16"
            raw = subprocess.run(["git", "-C", str(repo), "show", f"{BASE_REV}:{name}"], check=True, stdout=subprocess.PIPE).stdout
            tile = np.frombuffer(raw, dtype="<u2").reshape(manifest["samples"], manifest["samples"])
            stride = manifest["samples"] - 1
            h[tz * stride:tz * stride + manifest["samples"], tx * stride:tx * stride + manifest["samples"]] = low + tile * scale
    return h, manifest


def write_tiles(h, manifest, out):
    out = Path(out)
    out.mkdir(parents=True, exist_ok=True)
    clipped = np.clip(h, manifest["minHeight"], manifest["maxHeight"])
    encoded = np.rint((clipped - manifest["minHeight"]) / (manifest["maxHeight"] - manifest["minHeight"]) * 65535).astype("<u2")
    for tz in range(manifest["tilesZ"]):
        for tx in range(manifest["tilesX"]):
            stride = manifest["samples"] - 1
            encoded[tz * stride:tz * stride + manifest["samples"], tx * stride:tx * stride + manifest["samples"]].tofile(out / f"{tx}_{tz}.r16")
    return encoded


def base_tile_bytes(repo, tx, tz):
    return subprocess.run(["git", "-C", str(repo), "show", f"{BASE_REV}:world/terrain/runtime/{tx}_{tz}.r16"], check=True, stdout=subprocess.PIPE).stdout


def height_gradient_hillshade(h, spacing=2.0):
    p = np.pad(h, 1, mode="edge")
    dz = (p[2:, 1:-1] - p[:-2, 1:-1]) / (2 * spacing)
    dx = (p[1:-1, 2:] - p[1:-1, :-2]) / (2 * spacing)
    normal_len = np.sqrt(dx * dx + dz * dz + 1)
    light = np.array([-1.0, -1.0, 1.4], dtype=np.float64)
    light /= np.linalg.norm(light)
    shade = (-dx * light[0] - dz * light[1] + light[2]) / normal_len
    shade = np.clip(shade, 0, 1)
    return np.rint(shade * 255).astype(np.uint8)


def save_gray(path, pixels):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    Image.fromarray(pixels, "L").save(path)


def downsample_hillshade(h, n=1025):
    shade = height_gradient_hillshade(h, spacing=2.0)
    step = round((h.shape[0] - 1) / (n - 1))
    return shade[::step, ::step]


def crop_indices(center, metres=1600, n=4097):
    half = metres / 4  # samples at 2 m on either side
    cx = (center[0] + 4096) / 2
    cz = (center[1] + 4096) / 2
    size = metres // 2
    x0 = int(np.clip(round(cx - half), 0, n - size))
    z0 = int(np.clip(round(cz - half), 0, n - size))
    return z0, z0 + size, x0, x0 + size


def make_previews(before, after, protection, previews):
    previews = Path(previews)
    previews.mkdir(parents=True, exist_ok=True)
    hb, ha = downsample_hillshade(before), downsample_hillshade(after)
    save_gray(previews / "hillshade_before_after.png", np.concatenate([hb, ha], axis=1))
    regions = json.loads((ROOT / "world/regions/regions.json").read_text(encoding="utf-8"))["regions"]
    centres = {r["id"]: r["centre"] for r in regions if r["id"] in {"weisswall", "aschgrat", "lyrenschlucht", "dornengang"}}
    centres["ne_rim"] = [2900, -3300]
    for name, centre in centres.items():
        z0, z1, x0, x1 = crop_indices(centre)
        left = height_gradient_hillshade(before[z0:z1, x0:x1])
        right = height_gradient_hillshade(after[z0:z1, x0:x1])
        save_gray(previews / f"crop_{name}_before_after.png", np.concatenate([left, right], axis=1))
    mask = np.rint(np.clip(protection, 0, 1) * 255).astype(np.uint8)
    save_gray(previews / "protection_mask.png", resize_bilinear(mask, 1025).astype(np.uint8))


def stage_stats(h0, stages):
    result = {}
    previous = h0
    for name, stage in zip(("groove fill", "hydraulic erosion", "chalk benches"), stages):
        delta = np.abs(stage - previous).ravel()
        result[name] = {
            "p50": float(np.percentile(delta, 50)),
            "p95": float(np.percentile(delta, 95)),
            "p99": float(np.percentile(delta, 99)),
            "max": float(delta.max()),
        }
        previous = stage
    total = np.abs(stages[-1] - h0)
    result["total"] = {
        "changedFractionGt0_5m": float(np.mean(total > 0.5)),
        "p50": float(np.percentile(total, 50)),
        "p95": float(np.percentile(total, 95)),
        "p99": float(np.percentile(total, 99)),
        "max": float(total.max()),
    }
    return result


def run(out=None, stats=False, previews=DEFAULT_PREVIEWS):
    started = time.perf_counter()
    out = Path(out) if out else ROOT / "world/terrain/runtime"
    timings = {}
    t = time.perf_counter()
    h0, manifest = load_base(ROOT)
    timings["load base"] = time.perf_counter() - t

    t = time.perf_counter()
    protection, protection_coarse = protection_weight(load_world_json())
    zone, zone_coarse = region_zone()
    timings["protection and region masks"] = time.perf_counter() - t

    stages, diagnostics = process(h0, protection, zone, timings=timings)
    final = np.clip(stages[-1], manifest["minHeight"], manifest["maxHeight"])

    t = time.perf_counter()
    write_tiles(final, manifest, out)
    timings["encode/write"] = time.perf_counter() - t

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
            if (out / f"{tx}_{tz}.r16").read_bytes() == base_tile_bytes(ROOT, tx, tz):
                identical.append(name)
    missing_protected = sorted(set(fully_protected) - set(identical))
    assert not missing_protected, f"fully protected tiles changed: {missing_protected}"
    slice_tiles = {"8_10", "9_10", "8_11", "9_11"}
    missing_slice = sorted(slice_tiles - set(identical))
    assert not missing_slice, f"slice tiles changed: {missing_slice}"

    t = time.perf_counter()
    make_previews(h0, final, protection, previews)
    timings["previews"] = time.perf_counter() - t
    timings["total"] = time.perf_counter() - started

    payload = {
        "baseRevision": BASE_REV,
        "out": str(out),
        "previews": str(previews),
        "byteIdenticalTiles": identical,
        "fullyProtectedTiles": fully_protected,
        "stats": stage_stats(h0, stages),
        "timingsSeconds": timings,
        "protectionZeroFraction": float(np.mean(protection == 0)),
        "zoneMean": float(zone.mean()),
    }
    print(json.dumps(payload, indent=2))
    if stats:
        (Path(previews) / "geology_stats.json").write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")
    return payload


def main(argv=None):
    parser = argparse.ArgumentParser()
    parser.add_argument("--out", default=str(ROOT / "world/terrain/runtime"))
    parser.add_argument("--stats", action="store_true")
    parser.add_argument("--previews", default=str(DEFAULT_PREVIEWS))
    args = parser.parse_args(argv)
    run(args.out, args.stats, args.previews)


if __name__ == "__main__":
    main()
