"""Local height edits for the Spiegelsee crystal hollow and northern limestone rim.

The sculpt is relative to the pre-pass R16, never to the previous bake. Leave the
waterline, spillway, bridge, tile borders and all unpainted samples untouched.
"""
import argparse
import json
import subprocess
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[2]
TILE = Path("world/terrain/runtime/9_10.r16")
BASE = "e8d037c993341172f74fa5e4d2b1d441eb21ea11"


def fade(a, b, x):
    t = np.clip((x - a) / (b - a), 0, 1)
    return t * t * (3 - 2 * t)


def hollow_radius(x, z):
    # Broken ellipse across the slope, with a narrow vein leading east.
    u, v = x - 590, z - 1464
    return np.hypot(u * .74 + np.sin(v * .47), v + .22 * u + .74 * np.sin(u * .52))


def rim_edge(z):
    spur = fade(1208, 1220, z) * (1 - fade(1232, 1242, z))
    return 672 + 17 * spur + 3.8 * np.sin((z - 1176) * .085) + 2.2 * np.sin(z * .23) + .9 * np.sin(z * .53)


def mineral_soil(x, z):
    """Bare earth for the material weights and the grass exclusion, in metres."""
    r = hollow_radius(x, z) + .9 * np.sin(z * .64 + x * .8)
    bowl = 1 - fade(7.5, 13.8, r)
    dx = x - rim_edge(z)
    toes = fade(1144, 1178, z) * (1 - fade(1265, 1296, z))
    talus = (1 - fade(8, 27, np.abs(dx - 8 + 4 * np.sin(z * .22)))) * toes
    return np.maximum(bowl, talus * (.74 + .23 * np.cos(z * .34 + dx * .23)))


def grade_trail(h, x, z, profile):
    """Blend a narrow walking shelf into the hillside, easing out at both ends."""
    distance = np.full_like(h, np.inf)
    elevation = h.copy()
    for (ax, az, ah), (bx, bz, bh) in zip(profile, profile[1:]):
        dx, dz = bx - ax, bz - az
        t = np.clip(((x - ax) * dx + (z - az) * dz) / (dx * dx + dz * dz), 0, 1)
        d = np.hypot(x - ax - t * dx, z - az - t * dz)
        elevation = np.where(d < distance, ah + t * (bh - ah), elevation)
        distance = np.minimum(distance, d)
    ends = np.minimum.reduce([np.hypot(x - px, z - pz) for px, pz, _ in (profile[0], profile[-1])])
    # Cover the vertices of the 4 m walking mesh as well as the 2 m height field.
    return h + (elevation - h) * (1 - fade(2.4, 5.3, distance)) * fade(0, 4, ends)


def sculpt(h, x, z):
    r = hollow_radius(x, z)
    # A small level bed under the needle, a raised near lip at the trail, and a
    # higher back wall cut into the uphill side. The terrace starts at z=1489.
    lip = fade(4, 9, r) * (1 - fade(10, 16, r))
    floor = 198.5 - (x - 590) * .046 - (z - 1464) * .066
    bed = 1 - fade(3.8, 9.8, r)
    out = h + (floor - h) * bed + lip * (1.18 + .5 * np.sin(x * .44 + z * .32))
    # Flatten just the column pads, not the whole hillside.
    for cx, cz, y in [(528, 1445, 201.4), (516, 1436, 198.8), (552, 1448, 205.0)]:
        d = np.hypot(x - cx, z - cz)
        out += (y - out) * (1 - fade(3.8, 7.8, d)) * .89 * fade(512, 514, x)

    # Survey points (east, south, elevation). The path passes between the column
    # footings, then follows the outer lip instead of dropping into the hollow.
    colonnade = grade_trail(out, x, z, [
        (511, 1440.7, 196.1), (516, 1441.8, 197.8), (528, 1439.6, 201.85),
        (535.5, 1442.5, 203.65), (548, 1442.5, 206.35), (553, 1442.7, 206.65),
        (557.5, 1447.5, 206.35), (560, 1452, 206.2), (565, 1454, 206.2),
    ])
    out += (colonnade - out) * fade(512, 514, x)
    out = grade_trail(out, x, z, [
        (569, 1455.6, 206.2), (574, 1457.8, 205.5), (579, 1460, 204.25),
        (583, 1468, 201.2), (590, 1474, 199.7), (598, 1481, 196.5), (598, 1485, 195.15),
    ])

    # Ease the first climb out of the sea gate. Cut into the hill beyond the
    # level threshold, leaving both pier footprints and the shoreline alone.
    run = x - 528 - .26 * (z - 1503)
    trail_z = np.interp(x, [529.5, 541, 555, 570], [1502.6, 1499, 1497.5, 1495.8])
    shoulders = 1 - fade(2.6, 10.5, np.abs(z - trail_z))
    grade = 180.18 + .365 * np.maximum(run, 0)
    cut = fade(8.8, 11.4, (x - z + 988) / np.sqrt(2)) * (1 - fade(33, 42, run))
    out -= np.maximum(h - grade, 0) * shoulders * cut

    # Join the isolated rock outcrops with a broad two-level hanging bench.
    # Keep their anchors on the lower shelf, then cut notches between the ribs.
    edge = rim_edge(z)
    extent = fade(1110, 1195, z) * (1 - fade(1248, 1316, z))
    # Grade the grove to one summit elevation rather than adding the cliff's
    # undulations to the existing slope beneath the roots.
    summit = 261.5 + .11 * (642 - x) + 2.8 * np.cos((z - 1214) * .05) + np.sin(.11 * x + .09 * z)
    face = .71 * (1 - fade(-8, -1.5, x - edge)) + .29 * (1 - fade(-.5, 5, x - edge))
    ridge = (summit - h) * fade(562, 630, x) * face
    toes = fade(4, 13, x - edge) * (1 - fade(15, 51, x - edge))
    ridge += (2.4 * np.sin(z * .125 + x * .061) + .64 * np.sin(z * .33 - x * .17)) * toes
    out += extent * ridge

    # Round the limestone break only. A hard crest can miss the 8 m mirror
    # mesh by >8 m, forcing the entire lakeshore tile to its fallback LOD.
    band = (1 - fade(11, 22, np.abs(x - edge))) * fade(1112, 1144, z) * (1 - fade(1280, 1310, z))
    smooth = out
    for _ in range(6):
        for axis in (0, 1):
            smooth = .25 * (np.roll(smooth, -1, axis) + 2 * smooth + np.roll(smooth, 1, axis))
    return out + (smooth - out) * band


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--write", action="store_true", help="apply to the runtime R16")
    args = parser.parse_args()
    path = ROOT / TILE
    m = json.loads(path.with_name("manifest.json").read_text())
    base = subprocess.check_output(["git", "show", f"{BASE}:{TILE.as_posix()}"], cwd=ROOT)
    n = m["samples"]
    step = (m["maxHeight"] - m["minHeight"]) / 65535
    raw = np.frombuffer(base, dtype="<u2").reshape(n, n)
    h = m["minHeight"] + raw * step
    axis = np.linspace(0, m["tileSize"], n)
    x, z = np.meshgrid(axis + 512, axis + 1024)
    encoded = np.rint((sculpt(h, x, z) - m["minHeight"]) / step).astype("<u2")
    changed = raw != encoded
    reaches_lake = np.any(changed & ((h < 180.25) | (m["minHeight"] + encoded * step <= 180)))
    if changed[[0, -1], :].any() or changed[:, [0, -1]].any() or reaches_lake:
        raise ValueError("edit crosses a tile boundary or reaches the lake")
    current = np.fromfile(path, dtype="<u2").reshape(n, n)
    if not (np.array_equal(current[changed], raw[changed]) or np.array_equal(current[changed], encoded[changed])):
        raise ValueError("unrelated edits in the sculpt region; review before rebaking")
    current[changed] = encoded[changed]
    delta = (encoded.astype(float) - raw) * step
    print(f"{TILE}: {changed.sum()} samples, {delta.min():+.2f} to {delta.max():+.2f} m")
    if args.write:
        path.write_bytes(current.tobytes())


if __name__ == "__main__":
    main()
