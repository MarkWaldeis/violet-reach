"""Unit tests for the offline geology post-process."""
import hashlib
import json
import sys
import tempfile
import unittest
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).parent))
import geology_pass as geology


def manifest_for(samples):
    return dict(version=1, tilesX=1, tilesZ=1, tileSize=(samples - 1) * 2,
                samples=samples, originX=-4096, originZ=-4096,
                minHeight=100.0, maxHeight=700.0)


def synthetic(samples=65):
    coords = np.linspace(0, 1, samples)
    x, z = np.meshgrid(coords, coords)
    return 350 + 120 * np.sin(5 * x + 1.3 * z) + 40 * np.cos(17 * z - 3 * x)


def processed_hash(h, protection, out):
    stages, _ = geology.process(h, protection, np.zeros_like(h), droplets=600,
                                batch_size=200, max_steps=8, seed=73129)
    final = np.clip(stages[-1], 100, 700)
    geology.write_tiles(final, manifest_for(h.shape[0]), out)
    return hashlib.sha256((Path(out) / "0_0.r16").read_bytes()).hexdigest()


class GeologyPassTest(unittest.TestCase):
    def test_fully_protected_slice_tile_is_byte_identical(self):
        runtime = json.loads((geology.ROOT / "world/terrain/runtime/manifest.json").read_text(encoding="utf-8"))
        raw = geology.base_tile_bytes(geology.ROOT, 8, 10)
        tile = np.frombuffer(raw, dtype="<u2").reshape(257, 257).astype(np.float64)
        h = runtime["minHeight"] + tile / 65535 * (runtime["maxHeight"] - runtime["minHeight"])
        manifest = dict(runtime, tilesX=1, tilesZ=1, tileSize=512, samples=257)
        with tempfile.TemporaryDirectory() as base, tempfile.TemporaryDirectory() as out:
            geology.write_tiles(h, manifest, base)
            stages, _ = geology.process(h, np.zeros_like(h), np.zeros_like(h), droplets=100,
                                        batch_size=100, max_steps=4, seed=73129)
            geology.write_tiles(stages[-1], manifest, out)
            self.assertEqual((Path(base) / "0_0.r16").read_bytes(), (Path(out) / "0_0.r16").read_bytes())

    def test_determinism(self):
        h = synthetic()
        rng = np.random.default_rng(4)
        protection = rng.random(h.shape)
        with tempfile.TemporaryDirectory() as first, tempfile.TemporaryDirectory() as second:
            a = processed_hash(h, protection, first)
            b = processed_hash(h, protection, second)
        self.assertEqual(a, b)

    def test_masks_zero_at_slice_river_and_lake_centres(self):
        protection, _ = geology.protection_weight(geology.load_world_json())

        def sample(x, z):
            return protection[round((z + 4096) / 2), round((x + 4096) / 2)]

        slice_data = json.loads((geology.ROOT / "world/slice.json").read_text(encoding="utf-8"))
        self.assertEqual(sample(slice_data["centre"]["x"], slice_data["centre"]["z"]), 0)

        water = json.loads((geology.ROOT / "world/hydrology.json").read_text(encoding="utf-8"))
        point = water["rivers"][0]["polyline"][len(water["rivers"][0]["polyline"]) // 2]
        self.assertEqual(sample(point[0], point[1]), 0)
        for lake in water["lakes"]:
            cx = sum(p[0] for p in lake["outline"]) / len(lake["outline"])
            cz = sum(p[1] for p in lake["outline"]) / len(lake["outline"])
            self.assertEqual(sample(cx, cz), 0, lake["name"])


if __name__ == "__main__":
    unittest.main()
