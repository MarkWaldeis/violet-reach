"""Offline image-QA utilities: exact pixel diffs, heatmaps, zoom sheets, crops and contact sheets.

No browser or GPU is involved; inputs are ordinary image files.  Diff coordinates use
``bbox = {"x", "y", "width", "height"}`` in pixels.  ``differentPixels`` counts pixels whose
largest per-channel absolute difference is greater than the selected threshold.  Channel deltas
are reported in 8-bit units (0..255); no colour-space conversion or resizing is applied to the
diff itself.  Images of different sizes are never resampled silently: such pairs are marked
``comparable: false``.

Usage:
  python tools/qa/imageqa.py diff --a fresh.png --b reuse.png --heatmap heat.png --sheet sheet.jpg --json diff.json
  python tools/qa/imageqa.py crop --input in.png --output crop.png --box x,y,width,height
  python tools/qa/imageqa.py sheet --output overview.jpg --columns 3 image1.png image2.jpg
  python tools/qa/imageqa.py batch jobs.json

Batch spec:
  {"output": "diff-results.json", "summarySheet": "overview.jpg",
   "jobs": [{"id": "G1", "a": "fresh/G1.png", "b": "reuse/G1.png",
             "heatmap": "pixel/G1_heatmap.png", "sheet": "pixel/G1_sheet.jpg", "threshold": 0}]}
"""
import argparse
import json
import math
import sys
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFont

SCHEMA = "violet-reach.imageqa/v1"
TILE_W, TILE_H, LABEL_H, TITLE_H = 480, 270, 24, 30


def load_rgb(path):
    with Image.open(path) as im:
        return im.convert("RGB")


def rgb_array(path):
    return np.asarray(load_rgb(path), dtype=np.uint8)


def font(size):
    for name in ("segoeui.ttf", "arial.ttf", "DejaVuSans.ttf"):
        try:
            return ImageFont.truetype(name, size)
        except OSError:
            pass
    return ImageFont.load_default()


def ensure_parent(path):
    Path(path).parent.mkdir(parents=True, exist_ok=True)


def fit_image(image, width, height, background=(18, 20, 26)):
    scale = min(width / image.width, height / image.height)
    size = (max(1, round(image.width * scale)), max(1, round(image.height * scale)))
    resized = image.resize(size, Image.LANCZOS)
    tile = Image.new("RGB", (width, height), background)
    tile.paste(resized, ((width - size[0]) // 2, (height - size[1]) // 2))
    return tile


def _bbox_from_mask(mask):
    ys, xs = np.nonzero(mask)
    if xs.size == 0:
        return None
    x0, x1 = int(xs.min()), int(xs.max())
    y0, y1 = int(ys.min()), int(ys.max())
    return {"x": x0, "y": y0, "width": x1 - x0 + 1, "height": y1 - y0 + 1}


def _round4(value):
    return round(float(value), 4)


def _diff_arrays(a, b, threshold=0):
    """Return (machine-readable diff, per-pixel max delta, threshold mask)."""
    if not 0 <= threshold <= 255:
        raise ValueError("threshold must be in the range 0..255")
    if a.shape != b.shape:
        result = {
            "comparable": False,
            "sameSize": False,
            "sizeA": [int(a.shape[1]), int(a.shape[0])],
            "sizeB": [int(b.shape[1]), int(b.shape[0])],
            "pixels": None,
            "differentPixels": None,
            "differentShare": None,
            "maxChannelDelta": None,
            "meanAbsDelta": None,
            "rmsDelta": None,
            "bbox": None,
            "exactEqual": False,
            "equalAtThreshold": False,
            "error": "image dimensions differ",
        }
        return result, None, None

    delta = np.abs(a.astype(np.int16) - b.astype(np.int16)).astype(np.uint8)
    per_pixel = delta.max(axis=2)
    mask = per_pixel > threshold
    count = int(np.count_nonzero(mask))
    pixels = int(per_pixel.size)
    delta_f = delta.astype(np.float32)
    channels = {}
    for i, name in enumerate(("r", "g", "b")):
        channels[name] = {"max": int(delta[:, :, i].max()), "meanAbs": _round4(delta_f[:, :, i].mean())}
    result = {
        "comparable": True,
        "sameSize": True,
        "sizeA": [int(a.shape[1]), int(a.shape[0])],
        "sizeB": [int(b.shape[1]), int(b.shape[0])],
        "pixels": pixels,
        "threshold": int(threshold),
        "differentPixels": count,
        "differentShare": _round4(count / pixels if pixels else 0),
        "maxChannelDelta": int(delta.max()),
        "meanAbsDelta": _round4(delta_f.mean()),
        "rmsDelta": _round4(math.sqrt(float((delta_f * delta_f).mean()))),
        "bbox": _bbox_from_mask(mask),
        "exactEqual": bool(count == 0 and int(delta.max()) == 0),
        "equalAtThreshold": count == 0,
        "channels": channels,
    }
    return result, per_pixel, mask


def diff_arrays(a, b, threshold=0):
    return _diff_arrays(a, b, threshold)[0]


def diff_images(path_a, path_b, threshold=0):
    return diff_arrays(rgb_array(path_a), rgb_array(path_b), threshold)


def colourmap(values, scale=64):
    """Map 0..scale deltas onto a dark purple/red/orange/yellow heat ramp."""
    if scale <= 0:
        raise ValueError("heatmap scale must be positive")
    t = np.clip(values.astype(np.float32) / scale, 0, 1) ** 0.65
    stops = np.array([0.0, 0.25, 0.5, 0.75, 1.0], dtype=np.float32)
    colours = np.array([
        [0, 0, 0],
        [82, 24, 139],
        [210, 36, 48],
        [255, 139, 0],
        [255, 255, 180],
    ], dtype=np.float32)
    out = np.zeros((*values.shape, 3), dtype=np.uint8)
    for channel in range(3):
        out[:, :, channel] = np.interp(t, stops, colours[:, channel]).astype(np.uint8)
    return out


def write_heatmap(per_pixel_delta, path, scale=64):
    ensure_parent(path)
    Image.fromarray(colourmap(per_pixel_delta, scale), "RGB").save(path)


def clamp_box(box, width, height):
    x, y, w, h = [int(round(v)) for v in box]
    x = max(0, min(x, width - 1))
    y = max(0, min(y, height - 1))
    w = max(1, min(w, width - x))
    h = max(1, min(h, height - y))
    return (x, y, w, h)


def zoom_box(width, height, bbox, padding=128):
    if bbox:
        return clamp_box(
            (bbox["x"] - padding, bbox["y"] - padding, bbox["width"] + padding * 2, bbox["height"] + padding * 2),
            width, height,
        )
    # Exact matches still get a useful centre detail panel rather than a blank/undefined crop.
    w, h = max(1, width // 2), max(1, height // 2)
    return ((width - w) // 2, (height - h) // 2, w, h)


def crop_xywh(image, box):
    x, y, w, h = clamp_box(box, image.width, image.height)
    return image.crop((x, y, x + w, y + h))


def crop_image(input_path, output_path, box):
    im = load_rgb(input_path)
    x, y, w, h = clamp_box(box, im.width, im.height)
    ensure_parent(output_path)
    im.crop((x, y, x + w, y + h)).save(output_path)
    return {"input": str(input_path), "output": str(output_path), "box": {"x": x, "y": y, "width": w, "height": h}}


def bbox_text(bbox):
    if not bbox:
        return "—"
    return f"{bbox['x']},{bbox['y']} {bbox['width']}x{bbox['height']}"


def make_diff_sheet(path_a, path_b, output, diff, per_pixel_delta, label="", heatmap_scale=64, tile_size=(TILE_W, TILE_H)):
    """Write a compact six-panel sheet: full A/B/heat over zoomed A/B/heat."""
    a, b = load_rgb(path_a), load_rgb(path_b)
    tile_w, tile_h = tile_size
    sheet = Image.new("RGB", (tile_w * 3, TITLE_H + (tile_h + LABEL_H) * 2), (18, 20, 26))
    draw = ImageDraw.Draw(sheet)
    title_font, label_font = font(16), font(13)
    count = diff.get("differentPixels")
    max_delta = diff.get("maxChannelDelta")
    title = f"{label or Path(path_b).stem} · diff {count if count is not None else 'n/a'} px · max Δ{max_delta if max_delta is not None else 'n/a'} · bbox {bbox_text(diff.get('bbox'))}"
    draw.text((10, 6), title, fill=(235, 228, 245), font=title_font)

    if diff.get("comparable"):
        heat = Image.fromarray(colourmap(per_pixel_delta, heatmap_scale), "RGB")
        box = zoom_box(a.width, a.height, diff.get("bbox"))
        panels = [
            (fit_image(a, tile_w, tile_h), "A · fresh/reference"),
            (fit_image(b, tile_w, tile_h), "B · reuse/candidate"),
            (fit_image(heat, tile_w, tile_h), "difference heatmap"),
            (fit_image(crop_xywh(a, box), tile_w, tile_h), "A zoom"),
            (fit_image(crop_xywh(b, box), tile_w, tile_h), "B zoom"),
            (fit_image(crop_xywh(heat, box), tile_w, tile_h), "heatmap zoom"),
        ]
    else:
        panels = [
            (fit_image(a, tile_w, tile_h), f"A · {diff['sizeA'][0]}×{diff['sizeA'][1]}"),
            (fit_image(b, tile_w, tile_h), f"B · {diff['sizeB'][0]}×{diff['sizeB'][1]}"),
        ]
        blank = Image.new("RGB", (tile_w, tile_h), (28, 20, 24))
        panels.extend([(blank, "size mismatch — no pixel diff")] * 4)

    for index, (tile, caption) in enumerate(panels):
        col, row = index % 3, index // 3
        x = col * tile_w
        y = TITLE_H + row * (tile_h + LABEL_H)
        draw.text((x + 8, y + 4), caption, fill=(205, 198, 216), font=label_font)
        sheet.paste(tile, (x, y + LABEL_H))
        draw.rectangle((x, y + LABEL_H, x + tile_w - 1, y + LABEL_H + tile_h - 1), outline=(54, 54, 64))
    ensure_parent(output)
    sheet.save(output, quality=90)
    return output


def contact_sheet(items, output, columns=3, tile_width=480, tile_height=None, background=(18, 20, 26)):
    """Create a labelled JPEG contact sheet from ``[(path, label), ...]``."""
    if not items:
        raise ValueError("contact sheet needs at least one image")
    columns = max(1, int(columns))
    images = [(load_rgb(path), str(label)) for path, label in items]
    if tile_height is None:
        ratios = sorted(im.height / im.width for im, _ in images)
        tile_height = max(120, round(tile_width * ratios[len(ratios) // 2]))
    rows = math.ceil(len(images) / columns)
    sheet = Image.new("RGB", (columns * tile_width, rows * (tile_height + LABEL_H)), background)
    draw = ImageDraw.Draw(sheet)
    label_font = font(13)
    for index, (im, label) in enumerate(images):
        col, row = index % columns, index // columns
        x, y = col * tile_width, row * (tile_height + LABEL_H)
        draw.text((x + 8, y + 4), label, fill=(225, 218, 235), font=label_font)
        sheet.paste(fit_image(im, tile_width, tile_height, background), (x, y + LABEL_H))
    ensure_parent(output)
    sheet.save(output, quality=90)
    return {"output": str(output), "images": len(images), "columns": columns, "tile": [tile_width, tile_height]}


def run_batch(spec_path):
    spec_path = Path(spec_path)
    spec = json.loads(spec_path.read_text(encoding="utf-8"))
    jobs = spec.get("jobs")
    if not isinstance(jobs, list) or not jobs:
        raise ValueError("batch spec needs a non-empty jobs list")
    default_threshold = int(spec.get("threshold", 0))
    heatmap_scale = float(spec.get("heatmapScale", 64))
    tile_size = (int(spec.get("tileWidth", TILE_W)), int(spec.get("tileHeight", TILE_H)))
    results = []
    for job in jobs:
        job_id = str(job.get("id") or Path(job.get("b", "image")).stem)
        threshold = int(job.get("threshold", default_threshold))
        entry = {"id": job_id, "a": job.get("a"), "b": job.get("b"), "threshold": threshold}
        try:
            a, b = rgb_array(job["a"]), rgb_array(job["b"])
            diff, per_pixel, _mask = _diff_arrays(a, b, threshold)
        except Exception as error:  # keep batch machine-readable even when one input is missing/corrupt
            entry.update({"comparable": False, "error": str(error)})
            print(f"{job_id}: ERROR {error}")
            results.append(entry)
            continue

        entry.update(diff)
        artifacts = {}
        artifact_errors = []
        if job.get("heatmap") and per_pixel is not None:
            try:
                write_heatmap(per_pixel, job["heatmap"], heatmap_scale)
                artifacts["heatmap"] = str(job["heatmap"])
            except Exception as error:
                artifact_errors.append(f"heatmap: {error}")
        if job.get("sheet"):
            try:
                make_diff_sheet(job["a"], job["b"], job["sheet"], diff, per_pixel, job.get("label") or job_id, heatmap_scale, tile_size)
                artifacts["sheet"] = str(job["sheet"])
            except Exception as error:
                artifact_errors.append(f"sheet: {error}")
        entry["artifacts"] = artifacts
        if artifact_errors:
            entry["artifactErrors"] = artifact_errors
        if diff.get("comparable"):
            print(f"{job_id}: diff {diff['differentPixels']}/{diff['pixels']} px, max d{diff['maxChannelDelta']}, bbox {bbox_text(diff.get('bbox'))}")
        else:
            print(f"{job_id}: size mismatch {diff['sizeA']} vs {diff['sizeB']}")
        for error in artifact_errors:
            print(f"{job_id}: ARTIFACT ERROR {error}")
        results.append(entry)

    output = spec.get("output")
    payload = {"schema": SCHEMA, "spec": str(spec_path), "results": results}
    if output:
        ensure_parent(output)
        Path(output).write_text(json.dumps(payload, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")

    if spec.get("summarySheet"):
        sheet_items = [(entry["artifacts"]["sheet"], entry["id"]) for entry in results if entry.get("artifacts", {}).get("sheet")]
        if sheet_items:
            payload["summarySheet"] = contact_sheet(
                sheet_items, spec["summarySheet"], int(spec.get("summaryColumns", 2)), int(spec.get("summaryTileWidth", 640))
            )
            if output:
                Path(output).write_text(json.dumps(payload, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    return payload


def parse_xywh(value):
    try:
        parts = [float(part.strip()) for part in value.split(",")]
    except ValueError as error:
        raise argparse.ArgumentTypeError("box must be x,y,width,height") from error
    if len(parts) != 4 or parts[2] <= 0 or parts[3] <= 0:
        raise argparse.ArgumentTypeError("box must be x,y,width,height with positive width/height")
    return parts


def write_json(path, payload):
    ensure_parent(path)
    Path(path).write_text(json.dumps(payload, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n", 1)[0])
    sub = parser.add_subparsers(dest="command", required=True)

    p_diff = sub.add_parser("diff", help="diff two images and optionally write heatmap/sheet/json artifacts")
    p_diff.add_argument("--a", required=True)
    p_diff.add_argument("--b", required=True)
    p_diff.add_argument("--threshold", type=int, default=0)
    p_diff.add_argument("--heatmap")
    p_diff.add_argument("--sheet")
    p_diff.add_argument("--json")
    p_diff.add_argument("--heatmap-scale", type=float, default=64)
    p_diff.add_argument("--label", default="")

    p_crop = sub.add_parser("crop", help="crop x,y,width,height from an image")
    p_crop.add_argument("--input", required=True)
    p_crop.add_argument("--output", required=True)
    p_crop.add_argument("--box", required=True, type=parse_xywh)

    p_sheet = sub.add_parser("sheet", help="create a labelled contact sheet")
    p_sheet.add_argument("images", nargs="+")
    p_sheet.add_argument("--output", required=True)
    p_sheet.add_argument("--columns", type=int, default=3)
    p_sheet.add_argument("--tile-width", type=int, default=480)
    p_sheet.add_argument("--tile-height", type=int)
    p_sheet.add_argument("--labels", help="optional comma-separated labels, one per image")

    p_batch = sub.add_parser("batch", help="run a batch spec JSON")
    p_batch.add_argument("spec")

    args = parser.parse_args(argv)
    if args.command == "diff":
        a, b = rgb_array(args.a), rgb_array(args.b)
        diff, per_pixel, _mask = _diff_arrays(a, b, args.threshold)
        artifacts = {}
        if args.heatmap and per_pixel is not None:
            write_heatmap(per_pixel, args.heatmap, args.heatmap_scale)
            artifacts["heatmap"] = args.heatmap
        if args.sheet:
            make_diff_sheet(args.a, args.b, args.sheet, diff, per_pixel, args.label or Path(args.b).stem, args.heatmap_scale)
            artifacts["sheet"] = args.sheet
        payload = {"schema": SCHEMA, "a": args.a, "b": args.b, **diff, "artifacts": artifacts}
        if args.json:
            write_json(args.json, payload)
        print(json.dumps(payload, ensure_ascii=False))
        return 0 if diff.get("comparable") else 1

    if args.command == "crop":
        payload = {"schema": SCHEMA, **crop_image(args.input, args.output, args.box)}
        print(json.dumps(payload, ensure_ascii=False))
        return 0

    if args.command == "sheet":
        labels = None
        if args.labels:
            labels = args.labels.split(",")
            if len(labels) != len(args.images):
                parser.error("--labels must contain exactly one comma-separated label per image")
        items = [(path, labels[i] if labels else Path(path).stem) for i, path in enumerate(args.images)]
        payload = {"schema": SCHEMA, **contact_sheet(items, args.output, args.columns, args.tile_width, args.tile_height)}
        print(json.dumps(payload, ensure_ascii=False))
        return 0

    if args.command == "batch":
        spec = json.loads(Path(args.spec).read_text(encoding="utf-8"))
        payload = run_batch(args.spec)
        print(json.dumps({"schema": SCHEMA, "jobs": len(payload["results"]), "output": spec.get("output")}, ensure_ascii=False))
        # Batch is a reporting tool: mismatched/missing inputs are represented in the JSON and
        # must not discard the rest of the matrix.  Operational errors (bad spec, unreadable
        # output location) still escape as nonzero Python failures.
        return 0

    return 2


if __name__ == "__main__":
    sys.exit(main())
