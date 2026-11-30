"""Unit tests for the redesigned offline geology post-process."""
import hashlib
import json
import sys
import tempfile
import unittest
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).parent))
import geology_pass as geology


class GeologyPassTest(unittest.TestCase):
    def test_stage0_reproducibility_on_non_slice_tile(self):
        gen = geology.cached_generator("v1")
        base, _ = geology.load_base()
        tx, tz = 4, 4
        diff = np.abs((base - gen)[geology.tile_slice(tx, tz)])
        self.assertLessEqual(float(diff.max()), 0.03)


    def test_reproducibility_mask_marks_worst_mismatch(self):
        gen = geology.cached_generator("v1")
        base, _ = geology.load_base()
        _, coarse, stats = geology.reproducibility_mask(base, gen)
        self.assertGreater(stats["fractionLt1"], 0)
        self.assertGreater(stats["fractionLt0_01"], 0)
        ix = round((-2794 + 4096) / 8)
        iz = round((-3198 + 4096) / 8)
        self.assertEqual(float(coarse[iz, ix]), 0.0)

    def test_stream_power_determinism(self):
        rng = np.random.default_rng(73129)
        h = 400 + np.add.outer(np.linspace(30, 0, 65), np.linspace(0, 25, 65)) + rng.normal(0, 0.5, (65, 65))
        a = geology.stream_power_erode(h, kdt=0.002, iterations=12)
        b = geology.stream_power_erode(h, kdt=0.002, iterations=12)
        self.assertEqual(hashlib.sha256(a.tobytes()).hexdigest(), hashlib.sha256(b.tobytes()).hexdigest())


    def test_frozen_cliff_cells_reset_each_iteration(self):
        rng = np.random.default_rng(73129)
        h = 350 + rng.normal(0, 2, (33, 33))
        h[16, 16] += 100
        frozen = np.zeros_like(h, dtype=bool)
        frozen[16, 16] = True
        eroded = geology.stream_power_erode(h, kdt=0.002, iterations=3, freeze_mask=frozen)
        self.assertEqual(float(eroded[16, 16]), float(h[16, 16]))

    def test_fully_protected_slice_tile_is_byte_identical(self):
        runtime = json.loads((geology.ROOT / "world/terrain/runtime/manifest.json").read_text(encoding="utf-8"))
        raw = geology.base_tile_bytes(geology.ROOT, 8, 10)
        tile = np.frombuffer(raw, dtype="<u2").reshape(257, 257).astype(np.float64)
        h = runtime["minHeight"] + tile / 65535 * (runtime["maxHeight"] - runtime["minHeight"])
        manifest = dict(runtime, tilesX=1, tilesZ=1, tileSize=512, samples=257)
        zero = np.zeros_like(h)
        delta, gain, _, _, _ = geology.erosion_stage(h, kdt=0.002)
        after_b = h + zero * gain * delta
        ledges, _ = geology.chalk_ledges(after_b, np.ones_like(h))
        final = after_b + zero * ledges
        with tempfile.TemporaryDirectory() as base_dir, tempfile.TemporaryDirectory() as out_dir:
            geology.write_tiles(h, manifest, base_dir)
            geology.write_tiles(final, manifest, out_dir)
            self.assertEqual((Path(base_dir) / "0_0.r16").read_bytes(), (Path(out_dir) / "0_0.r16").read_bytes())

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
