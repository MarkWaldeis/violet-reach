"""Synthetic-image tests for imageqa.py; no browser, GPU or project capture is needed."""
import io
import json
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path

import numpy as np
from PIL import Image

from imageqa import (
    colourmap, contact_sheet, crop_image, diff_arrays, diff_images, load_rgb, main as cli_main,
    make_diff_sheet, run_batch, write_heatmap, _diff_arrays,
)


class ImageQATest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()

    def save(self, name, array):
        path = self.dir / name
        Image.fromarray(array.astype(np.uint8), "RGB").save(path)
        return path

    def test_exact_pair_has_zero_diff_and_no_bbox(self):
        yy, xx = np.mgrid[0:11, 0:17]
        a = np.dstack((xx * 9 % 256, yy * 17 % 256, (xx + yy) * 5 % 256)).astype(np.uint8)
        result = diff_arrays(a, a.copy())
        self.assertTrue(result["comparable"])
        self.assertTrue(result["exactEqual"])
        self.assertTrue(result["equalAtThreshold"])
        self.assertEqual(result["differentPixels"], 0)
        self.assertEqual(result["maxChannelDelta"], 0)
        self.assertIsNone(result["bbox"])

    def test_count_max_and_merged_bbox_are_exact(self):
        a = np.zeros((12, 20, 3), dtype=np.uint8)
        b = a.copy()
        b[2, 3] = [7, 0, 0]
        b[5:9, 10:13, 2] = 20
        result = diff_arrays(a, b)
        self.assertEqual(result["differentPixels"], 13)
        self.assertEqual(result["maxChannelDelta"], 20)
        self.assertEqual(result["bbox"], {"x": 3, "y": 2, "width": 10, "height": 7})
        self.assertEqual(result["channels"]["r"]["max"], 7)
        self.assertEqual(result["channels"]["b"]["max"], 20)

        at7 = diff_arrays(a, b, threshold=7)
        self.assertEqual(at7["differentPixels"], 12)
        self.assertEqual(at7["bbox"], {"x": 10, "y": 5, "width": 3, "height": 4})
        at20 = diff_arrays(a, b, threshold=20)
        self.assertEqual(at20["differentPixels"], 0)
        self.assertTrue(at20["equalAtThreshold"])
        self.assertFalse(at20["exactEqual"])

    def test_size_mismatch_is_not_silently_resampled(self):
        result = diff_arrays(np.zeros((4, 5, 3), dtype=np.uint8), np.zeros((4, 6, 3), dtype=np.uint8))
        self.assertFalse(result["comparable"])
        self.assertEqual(result["error"], "image dimensions differ")
        self.assertIsNone(result["differentPixels"])
        self.assertIsNone(result["maxChannelDelta"])

    def test_heatmap_diff_sheet_and_batch_outputs(self):
        a = np.full((24, 32, 3), 40, dtype=np.uint8)
        b = a.copy()
        b[4:8, 9:12] += np.array([30, 10, 80], dtype=np.uint8)
        pa, pb = self.save("a.png", a), self.save("b.png", b)
        diff, per_pixel, _ = _diff_arrays(a, b, 0)
        heat = self.dir / "heat.png"
        sheet = self.dir / "sheet.jpg"
        write_heatmap(per_pixel, heat)
        make_diff_sheet(pa, pb, sheet, diff, per_pixel, "synthetic")
        self.assertTrue(heat.exists())
        self.assertTrue(sheet.exists())
        self.assertGreater(load_rgb(sheet).width, 1000)
        self.assertEqual(tuple(colourmap(np.array([[0, 64]]), 64)[0, 0]), (0, 0, 0))
        self.assertGreater(int(colourmap(np.array([[0, 64]]), 64)[0, 1, 0]), 200)

        out = self.dir / "batch.json"
        overview = self.dir / "overview.jpg"
        spec = self.dir / "spec.json"
        spec.write_text(json.dumps({"output": str(out), "summarySheet": str(overview), "jobs": [{
            "id": "T1", "a": str(pa), "b": str(pb), "heatmap": str(self.dir / "h.png"), "sheet": str(self.dir / "s.jpg"),
        }]}), encoding="utf-8")
        with redirect_stdout(io.StringIO()):
            payload = run_batch(spec)
        self.assertTrue(out.exists())
        self.assertTrue(overview.exists())
        written = json.loads(out.read_text(encoding="utf-8"))
        self.assertEqual(written["results"][0]["differentPixels"], 12)
        self.assertIn("summarySheet", written)
        self.assertEqual(payload["results"][0]["id"], "T1")

    def test_crop_clamps_and_contact_sheet_uses_requested_layout(self):
        a = np.zeros((20, 30, 3), dtype=np.uint8)
        a[:, :, 1] = 100
        path = self.save("crop-source.png", a)
        out = self.dir / "crop.png"
        result = crop_image(path, out, (25, 15, 20, 20))
        self.assertEqual(result["box"], {"x": 25, "y": 15, "width": 5, "height": 5})
        self.assertEqual(load_rgb(out).size, (5, 5))
        sheet = self.dir / "contact.jpg"
        info = contact_sheet([(path, "one"), (path, "two"), (path, "three")], sheet, columns=2, tile_width=100, tile_height=50)
        self.assertEqual(info["tile"], [100, 50])
        self.assertEqual(load_rgb(sheet).size, (200, 2 * (50 + 24)))

    def test_diff_cli_writes_machine_json(self):
        a = np.zeros((6, 6, 3), dtype=np.uint8)
        b = a.copy()
        b[1, 1] = [1, 2, 3]
        pa, pb = self.save("ca.png", a), self.save("cb.png", b)
        out = self.dir / "diff.json"
        with redirect_stdout(io.StringIO()):
            code = cli_main(["diff", "--a", str(pa), "--b", str(pb), "--json", str(out)])
        self.assertEqual(code, 0)
        payload = json.loads(out.read_text(encoding="utf-8"))
        self.assertEqual(payload["differentPixels"], 1)
        self.assertEqual(payload["maxChannelDelta"], 3)
        self.assertEqual(diff_images(pa, pb)["bbox"], {"x": 1, "y": 1, "width": 1, "height": 1})


if __name__ == "__main__":
    unittest.main()
