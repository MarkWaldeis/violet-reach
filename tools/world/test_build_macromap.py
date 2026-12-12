#!/usr/bin/env python3
"""Regression checks for macro-map channel-packed WebP encoding."""
import os
from pathlib import Path
import sys
import tempfile

import numpy as np
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parent))
import build_macromap as macro  # noqa: E402

FAILURES = []


def expect(name, condition):
    print(("ok   " if condition else "FAIL ") + name)
    if not condition:
        FAILURES.append(name)


def main():
    plateau = np.full((96, 96), 180, dtype=np.float32)
    expect("open plateau receives direct sun", np.all(macro.terrain_sun_visibility(plateau, 4) == 1))
    plateau[24:40, 24:40] += 100
    plateau[-3:, -3:] += 900
    sunlight = macro.terrain_sun_visibility(plateau, 4)
    expect("northwest cliff casts into the valley, not onto the rim", sunlight[49, 48] == 0 and sunlight[33, 33] == 1)
    expect("the shadow ends beyond the cliff's reach", sunlight[85, 85] == 1)
    expect("world edges do not wrap across the horizon", sunlight[1, 1] == 1)

    rng = np.random.default_rng(73129)
    arr = rng.random((37, 41, 4), dtype=np.float32)
    arr[..., 3] = 0.0  # legitimate packed data in RGB with a zero fourth channel
    with tempfile.TemporaryDirectory() as td:
        path = Path(td) / "packed.webp"
        macro.save_rgba_webp(arr, path, exact_data=True)
        roundtrip = np.asarray(Image.open(path).convert("RGBA"), dtype=np.uint8)
        expected = np.clip(np.round(arr * 255.0), 0, 255).astype(np.uint8)
        expect("exact channel-packed RGBA survives zero alpha byte-identically", np.array_equal(roundtrip, expected))

    axis = np.linspace(-600.0, 600.0, 301, dtype=np.float32)
    gx, gz = np.meshgrid(axis, axis)
    patches = 0.5 + 0.5 * (0.6 * macro.value_noise(gx, gz, 52.0, 104) + 0.4 * macro.value_noise(gx, gz, 18.0, 105))
    tussock = 0.5 + 0.5 * (0.46 * macro.value_noise(gx, gz, 15.0, 108) + 0.54 * macro.value_noise(gx, gz, 38.0, 109))
    moisture = np.clip(0.5 + 0.2 * macro.value_noise(gx, gz, 240.0, 101), 0.0, 1.0)
    soil = np.zeros_like(gx)
    mask = np.ones_like(gx)
    mask[:, :40] = 0.0
    density = macro.grass_patch_density(mask, moisture, patches, tussock, soil)
    smooth = np.clip(0.82 + 0.18 * moisture + 0.12 * (patches - 0.5), 0.0, 1.0)
    expect("grass patch density stays in 0..1", float(density.min()) >= 0.0 and float(density.max()) <= 1.0)
    expect("grass patch density keeps hard zero masks", float(np.abs(density[:, :40]).max()) == 0.0)
    expect("grass patch density mean stays close to smooth cover", abs(float(density[:, 40:].mean()) / float(smooth[:, 40:].mean()) - 1.0) < 0.03)
    expect("grass patch density has more local variance", float(density[:, 40:].std()) > 1.3 * float(smooth[:, 40:].std()))

    public = Path(__file__).resolve().parents[2] / "web" / "explore" / "public" / "ground"
    wa = public / "macro_weights_a.webp"
    wb = public / "macro_weights_b.webp"
    if wa.exists() and wb.exists():
        a = np.asarray(Image.open(wa).convert("RGBA"), dtype=np.uint16)
        b = np.asarray(Image.open(wb).convert("RGBA"), dtype=np.uint16)
        total = (a.sum(axis=2) + b.sum(axis=2)).astype(np.int16)
        expect("macro layer weights remain normalized after decoding", float(np.abs(total - 255).mean()) < 1.0)
    else:
        expect("macro weight fixtures exist", False)

    if FAILURES:
        raise SystemExit(f"{len(FAILURES)} macro-map checks failed: {FAILURES}")
    print("macro-map checks passed")


if __name__ == "__main__":
    main()
