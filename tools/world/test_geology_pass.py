"""Unit tests for the offline geology post-process (escarpments, plateaus, and MFD erosion)."""
import hashlib
import json
import math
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

    def test_mfd_stream_power_determinism(self):
        rng = np.random.default_rng(73129)
        h = 400 + np.add.outer(np.linspace(30, 0, 65), np.linspace(0, 25, 65)) + rng.normal(0, 0.5, (65, 65))
        a = geology.mfd_stream_power_erode(h, kdt=0.004, iterations=12)
        b = geology.mfd_stream_power_erode(h, kdt=0.004, iterations=12)
        self.assertEqual(hashlib.sha256(a.tobytes()).hexdigest(), hashlib.sha256(b.tobytes()).hexdigest())

    def test_mfd_splits_flow_across_multiple_neighbors_on_off_axis_slope(self):
        # Plane tilted at 22.5 degrees (halfway between East 0 deg and SE 45 deg):
        # D8 would lock onto a single axis, whereas MFD must distribute flow across multiple neighbors
        # and drain smoothly down the true 22.5-degree gradient.
        n = 49
        zz, xx = np.mgrid[0:n, 0:n].astype(np.float64)
        angle = math.radians(22.5)
        plane = 500.0 - 2.0 * (xx * math.cos(angle) + zz * math.sin(angle))
        order_desc, rank, area_ranked, edges = geology.compute_mfd_routing(plane, spacing=8.0, p_exp=1.45)
        centre_flat = (n // 2) * n + (n // 2)
        centre_rank = int(rank[centre_flat])
        out_edges = sum(int(np.count_nonzero(r_src == centre_rank)) for r_src, _, _ in edges)
        self.assertGreaterEqual(out_edges, 2, "MFD must distribute water across >=2 downslope neighbors")
        # Implicit erosion without random seeding must stay smooth and monotone (zero dotted overshoot)
        eroded = geology.mfd_stream_power_erode(
            plane, kdt=0.006, iterations=8, diffuse_kd=0.01, seed_micro_relief=False
        )
        self.assertLessEqual(float(eroded.max()), float(plane.max()) + 1e-6)
        self.assertGreaterEqual(float(eroded.min()), float(plane.min()) - 1e-6)
        # Check no high-frequency checkerboard / dotted oscillation along the slope
        interior_lap = np.abs(geology.isotropic_laplacian_9pt(eroded)[4:-4, 4:-4])
        self.assertLess(float(np.percentile(interior_lap, 99)), 0.5)

    def test_limestone_escarpments_create_steep_cliffs_and_flat_plateaus(self):
        # Smooth 30-degree ramp rising from 180 m to 640 m across ~800 m horizontal
        n = 129
        coords = np.linspace(-4096.0, 4096.0, n)
        spacing = float(coords[1] - coords[0])
        ramp = 180.0 + np.clip((coords[None, :] + 4096.0) * math.tan(math.radians(30.0)), 0.0, 460.0)
        h = np.broadcast_to(ramp, (n, n)).copy()
        orig_slope = geology.slope_degrees_grid(h, spacing)
        delta, _ = geology.limestone_escarpments(h)
        shaped = h + delta
        new_slope = geology.slope_degrees_grid(shaped, spacing)
        band = (h >= 220.0) & (h <= 560.0) & (orig_slope > 20.0)
        self.assertGreater(int(np.count_nonzero(band)), 50)
        self.assertGreater(float(np.percentile(new_slope[band], 95)), float(np.percentile(orig_slope[band], 95)) + 8.0)
        self.assertLess(float(np.percentile(new_slope[band], 15)), float(np.percentile(orig_slope[band], 15)) - 5.0)

    def test_frozen_cliff_cells_reset_each_iteration(self):
        rng = np.random.default_rng(73129)
        h = 350 + rng.normal(0, 2, (33, 33))
        h[16, 16] += 100
        frozen = np.zeros_like(h, dtype=bool)
        frozen[16, 16] = True
        eroded = geology.stream_power_erode(h, kdt=0.004, iterations=4, freeze_mask=frozen)
        self.assertEqual(float(eroded[16, 16]), float(h[16, 16]))

    def test_fully_protected_slice_tile_is_byte_identical(self):
        runtime = json.loads((geology.ROOT / "world/terrain/runtime/manifest.json").read_text(encoding="utf-8"))
        raw = geology.base_tile_bytes(geology.ROOT, 8, 10)
        tile = np.frombuffer(raw, dtype="<u2").reshape(257, 257).astype(np.float64)
        h = runtime["minHeight"] + tile / 65535 * (runtime["maxHeight"] - runtime["minHeight"])
        manifest = dict(runtime, tilesX=1, tilesZ=1, tileSize=512, samples=257)
        zero = np.zeros_like(h)
        ledges, _ = geology.limestone_escarpments(h)
        after_c = h + zero * ledges
        delta, gain, _, _, _ = geology.erosion_stage(after_c, kdt=0.004)
        final = after_c + zero * gain * delta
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
