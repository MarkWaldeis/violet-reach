#!/usr/bin/env python3
"""Self-test for the Blender gate in vr.py: builds throwaway asset folders and checks each rule."""
import json
from contextlib import redirect_stdout
from io import StringIO
import os
from pathlib import Path
import struct
import sys
import tempfile
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, str(Path(__file__).resolve().parent / "blender"))
import vr  # noqa: E402
import vrmat  # noqa: E402


def make(root, **overrides):
    d = os.path.join(root, "props", "thing")
    os.makedirs(os.path.join(d, "review"), exist_ok=True)
    with open(os.path.join(d, "build.py"), "w") as f:
        f.write("def build():\n    pass\n")
    with open(os.path.join(d, "review", "sheet.jpg"), "wb") as f:
        f.write(b"sheet")
    meta = {"id": "thing", "category": "props", "status": "approved", "builder": "session-a",
            "title": "Thing", "size_m": [1, 1, 1], "texture_size": 512, "lod_triangles": [200, 80, 20],
            "review": {"reviewer": "session-b", "scores": {c: 9 for c in vr.CRITERIA},
                       "source_sha256": vr.source_hash(d),
                       "sheet_sha256": vr.sha256(os.path.join(d, "review", "sheet.jpg"))}}
    meta.update(overrides)
    with open(os.path.join(d, "review", "sheet.json"), "w") as f:
        json.dump({"source_sha256": vr.source_hash(d),
                   "sheet_sha256": vr.sha256(os.path.join(d, "review", "sheet.jpg"))}, f)
    vr.save(d, meta)
    return d, meta


def expect(name, problems, fragment):
    ok = (not problems) if fragment is None else any(fragment in p for p in problems)
    print(("ok   " if ok else "FAIL ") + name)
    return ok


def check_output():
    out = StringIO()
    with redirect_stdout(out):
        try:
            vr.cmd_check(None)
        except SystemExit as exc:
            assert exc.code == 1
            return out.getvalue().splitlines()
    return []


def shipping_checks(root):
    base = Path(root)
    web = base / "web" / "public" / "assets"
    placements = base / "world" / "placements.json"
    placements.parent.mkdir()
    d, meta = make(base / "assets", status="exported", title="Grasbüschel A — Geröll")
    canonical = vr.export_path(d)
    canonical.parent.mkdir()
    chunk = b'{"asset":{"version":"2.0"}} '
    canonical.write_bytes(struct.pack("<4sIII4s", b"glTF", 2, 20 + len(chunk), len(chunk), b"JSON") + chunk)
    meta["export"] = {"file": "export/thing.glb", "bytes": canonical.stat().st_size,
                      "sha256": vr.sha256(canonical), "source_sha256": vr.source_hash(d),
                      "sheet_sha256": meta["review"]["sheet_sha256"], "lod_triangles": meta["lod_triangles"],
                      "texture_size": meta["texture_size"]}
    vr.save(d, meta)

    with patch.multiple(vr, ROOT=base, ASSETS=base / "assets", WEB_ASSETS=web, PLACEMENTS=placements):
        vr.sync_web()
        yield expect("approved export and matching manifest pass", check_output(), None)

        manifest = web / "manifest.json"
        raw_manifest = manifest.read_bytes()
        utf8_ok = False
        try:
            utf8_ok = "Grasbüschel A — Geröll" in raw_manifest.decode("utf-8") and b"\r" not in raw_manifest
        except UnicodeDecodeError:
            utf8_ok = False
        yield expect("public manifest is written and verified as UTF-8", [] if utf8_ok else ["not utf-8"], None)

        content = manifest.read_text(encoding="utf-8")
        manifest.write_text('{"assets":[{"id":"rogue","file":"rogue.glb"}]}', encoding="utf-8")
        yield expect("invented manifest entry is refused", check_output(), "public manifest")
        manifest.write_text(content, encoding="utf-8")

        runtime = web / "thing.glb"
        runtime.unlink()
        yield expect("missing runtime binary is refused", check_output(), "public GLB")
        runtime.write_bytes(canonical.read_bytes()[:-1] + b"x")
        yield expect("substituted runtime binary is refused", check_output(), "public GLB")

        runtime.write_bytes(canonical.read_bytes())
        rogue = web.parent / "rogue.gltf"
        rogue.touch()
        yield expect("model outside the public asset registry is refused", check_output(), "rogue.gltf")
        rogue.unlink()

        placements.write_text('{"placements":[{"asset":"rogue"}]}')
        yield expect("unregistered placement is refused", check_output(), "placements.json")
        placements.write_text('{"placements":[{"asset":"thing","x":0,"z":0,"yaw":0,"scale":1}]}')
        yield expect("gated placement passes", check_output(), None)
        tilted = {"asset": "thing", "x": 0, "z": 0, "yaw": .4, "scale": 1, "pitch": .1, "roll": -.2}
        yield expect("tilted single passes", vr.placement_problems({"placements": [tilted]}), None)
        yield expect("fallen single passes", vr.placement_problems({"placements": [{**tilted, "roll": 1.5707963267948966}]}), None)
        for key in ("pitch", "roll"):
            for value in (True, None, "0.1", float("nan"), float("inf")):
                yield expect("invalid single rotation refused", vr.placement_problems({"placements": [{**tilted, key: value}]}), "invalid")

        scatter = {"asset": "thing", "scatter": {"seed": 42, "count": 2000,
                   "rect": {"minX": 0, "minZ": 0, "maxX": 100, "maxZ": 100},
                   "min_spacing": 1, "max_slope": 35, "min_height_above_water": 1,
                   "max_height_above_water": 100, "scale": [0.8, 1.2], "align_to_slope": True}}
        placements.write_text(json.dumps({"placements": [scatter]}))
        yield expect("gated scatter passes", check_output(), None)
        yield expect("single rotation on scatter refused", vr.placement_problems({"placements": [{**scatter, "pitch": .1}]}), "invalid")
        scatter["asset"] = "rogue"
        placements.write_text(json.dumps({"placements": [scatter]}))
        yield expect("scatter cannot bypass asset gate", check_output(), "has not passed")
        scatter["asset"] = "thing"
        for key, value in [("count", -1), ("seed", True), ("scale", [2, 1]), ("max_slope", 91),
                           ("min_spacing", float("nan")), ("rect", {}), ("surface", "lava"),
                           ("path_clearance", -1), ("path_clearance", True)]:
            broken = json.loads(json.dumps(scatter))
            broken["scatter"][key] = value
            yield expect(f"invalid scatter {key} refused", vr.placement_problems({"placements": [broken]}), "invalid")
        polygon = json.loads(json.dumps(scatter))
        del polygon["scatter"]["rect"]
        polygon["scatter"]["polygon"] = [[0, 0], [100, 0], [0, 100]]
        yield expect("polygon scatter passes", vr.placement_problems({"placements": [polygon]}), None)
        yield expect("empty placements pass", vr.placement_problems({"placements": []}), None)
        for document in ({}, {"placements": {}}, {"placements": [None]}, {"placements": [{"asset": "thing"}]}):
            yield expect("malformed placements refused", vr.placement_problems(document), "expected" if "placements" not in document or isinstance(document["placements"], dict) else "invalid")
        placements.write_text('{"placements":[]}')

        meta["texture_size"] *= 2
        vr.save(d, meta)
        yield expect("changed bake settings require re-export", check_output(), "texture settings changed")
        del meta["export"]
        vr.save(d, meta)
        yield expect("exported asset without a receipt is refused", check_output(), "export receipt is missing")

        meta["status"] = "blender_review"
        vr.save(d, meta)
        with patch.object(vr, "blender", side_effect=AssertionError("bake should not start")):
            try:
                vr.cmd_export(SimpleNamespace(id="thing"))
            except SystemExit as exc:
                yield expect("unapproved export never invokes Blender", [str(exc)], "has not passed")
            else:
                yield False


def main():
    results = []
    with tempfile.TemporaryDirectory() as root:
        d, _ = make(root)
        original = vr.source_hash(d)
        real_sha256 = vr.sha256

        def changed_library(path):
            return "changed" if str(path).endswith("vrmat.py") else real_sha256(path)

        with patch.object(vr, "sha256", side_effect=changed_library):
            results.append(expect("legacy asset hash ignores vrmat", [] if vr.source_hash(d) == original else ["changed"], None))
        for statement in ("import vrmat", "import vrmat as materials", "from vrmat import get", "from tools.blender import vrmat"):
            Path(d, "build.py").write_text(statement + "\ndef build(): pass\n")
            baseline = vr.source_hash(d)
            with patch.object(vr, "sha256", side_effect=changed_library):
                results.append(expect(statement + " includes library hash", ["changed"] if vr.source_hash(d) != baseline else [], "changed"))
            with patch.object(vr, "sha256", side_effect=lambda p: "changed" if str(p).endswith("palette.json") else real_sha256(p)):
                results.append(expect(statement + " includes palette hash", ["changed"] if vr.source_hash(d) != baseline else [], "changed"))
        Path(d, "build.py").write_text('# import vrmat\nTEXT = "vrmat"\n')
        baseline = vr.source_hash(d)
        with patch.object(vr, "sha256", side_effect=changed_library):
            results.append(expect("comments and strings do not opt into vrmat", [] if vr.source_hash(d) == baseline else ["changed"], None))
        for statement in ("import vrcolumn", "import vrcolumn as column", "from vrcolumn import mesh", "from vrcolumn import drum", "from tools.blender import vrcolumn"):
            Path(d, "build.py").write_text(statement + "\ndef build(): pass\n")
            baseline = vr.source_hash(d)
            with patch.object(vr, "sha256", side_effect=lambda p: "changed" if str(p).endswith("vrcolumn.py") else real_sha256(p)):
                results.append(expect(statement + " includes geometry helper hash", ["changed"] if vr.source_hash(d) != baseline else [], "changed"))
            for dependency in ("vrmat.py", "palette.json"):
                with patch.object(vr, "sha256", side_effect=lambda p: "changed" if str(p).endswith(dependency) else real_sha256(p)):
                    results.append(expect(statement + " includes transitive " + dependency, ["changed"] if vr.source_hash(d) != baseline else [], "changed"))
        Path(d, "build.py").write_text('# import vrcolumn\nTEXT = "vrcolumn"\n')
        baseline = vr.source_hash(d)
        with patch.object(vr, "sha256", side_effect=lambda p: "changed" if str(p).endswith("vrcolumn.py") else real_sha256(p)):
            results.append(expect("comments and strings do not opt into vrcolumn", [] if vr.source_hash(d) == baseline else ["changed"], None))
        for statement in ("import vrmeshy", "import vrmeshy as meshy", "from vrmeshy import load_raw", "from tools.blender import vrmeshy"):
            Path(d, "build.py").write_text(statement + "\ndef build(): pass\n")
            baseline = vr.source_hash(d)
            with patch.object(vr, "sha256", side_effect=lambda p: "changed" if str(p).endswith("vrmeshy.py") else real_sha256(p)):
                results.append(expect(statement + " includes meshy helper hash", ["changed"] if vr.source_hash(d) != baseline else [], "changed"))
        Path(d, "build.py").write_text('# import vrmeshy\nTEXT = "vrmeshy"\n')
        baseline = vr.source_hash(d)
        with patch.object(vr, "sha256", side_effect=lambda p: "changed" if str(p).endswith("vrmeshy.py") else real_sha256(p)):
            results.append(expect("comments and strings do not opt into vrmeshy", [] if vr.source_hash(d) == baseline else ["changed"], None))
        for statement in ("import vrtrellis", "import vrtrellis as trellis", "from vrtrellis import prepare", "from tools.blender import vrtrellis"):
            Path(d, "build.py").write_text(statement + "\ndef build(): pass\n")
            baseline = vr.source_hash(d)
            with patch.object(vr, "sha256", side_effect=lambda p: "changed" if str(p).endswith("vrtrellis.py") else real_sha256(p)):
                results.append(expect(statement + " includes trellis helper hash", ["changed"] if vr.source_hash(d) != baseline else [], "changed"))
            with patch.object(vr, "sha256", side_effect=lambda p: "changed" if str(p).endswith("vrmeshy.py") else real_sha256(p)):
                results.append(expect(statement + " includes transitive meshy helper hash", ["changed"] if vr.source_hash(d) != baseline else [], "changed"))
        Path(d, "build.py").write_text('# import vrtrellis\nTEXT = "vrtrellis"\n')
        baseline = vr.source_hash(d)
        with patch.object(vr, "sha256", side_effect=lambda p: "changed" if str(p).endswith("vrtrellis.py") else real_sha256(p)):
            results.append(expect("comments and strings do not opt into vrtrellis", [] if vr.source_hash(d) == baseline else ["changed"], None))
        Path(d, "build.py").write_text("def build(): pass\n")
        plain = vr.source_hash(d)
        Path(d, "trellis.json").write_text('{"asset":"thing","source_glb_sha256":"a"}\n')
        results.append(expect("trellis.json enters the source hash", ["changed"] if vr.source_hash(d) != plain else [], "changed"))
        baseline = vr.source_hash(d)
        Path(d, "trellis.json").write_text('{"asset":"thing","source_glb_sha256":"b"}\n')
        results.append(expect("edited trellis.json changes the source hash", ["changed"] if vr.source_hash(d) != baseline else [], "changed"))
        Path(d, "trellis.json").unlink()
        results.append(expect("hash without trellis.json is the plain source hash", [] if vr.source_hash(d) == plain else ["changed"], None))
        for statement in ("import vrtrees", "import vrtrees as trees", "from vrtrees import build_tree", "from tools.blender import vrtrees"):
            Path(d, "build.py").write_text(statement + "\ndef build(): pass\n")
            baseline = vr.source_hash(d)
            with patch.object(vr, "sha256", side_effect=lambda p: "changed" if str(p).endswith("vrtrees.py") else real_sha256(p)):
                results.append(expect(statement + " includes tree helper hash", ["changed"] if vr.source_hash(d) != baseline else [], "changed"))
        Path(d, "build.py").write_text('# import vrtrees\nTEXT = "vrtrees"\n')
        baseline = vr.source_hash(d)
        with patch.object(vr, "sha256", side_effect=lambda p: "changed" if str(p).endswith("vrtrees.py") else real_sha256(p)):
            results.append(expect("comments and strings do not opt into vrtrees", [] if vr.source_hash(d) == baseline else ["changed"], None))
        for statement in ("import vrtrees_polish", "from vrtrees_polish import brighten_bark"):
            Path(d, "build.py").write_text(statement + "\ndef build(): pass\n")
            baseline = vr.source_hash(d)
            with patch.object(vr, "sha256", side_effect=lambda p: "changed" if str(p).endswith("vrtrees_polish.py") else real_sha256(p)):
                results.append(expect(statement + " includes tree polish helper hash", ["changed"] if vr.source_hash(d) != baseline else [], "changed"))
        for statement in ("import vrcliffs", "import vrcliffs as cliffs", "from vrcliffs import shape_cliff", "from tools.blender import vrcliffs"):
            Path(d, "build.py").write_text(statement + "\ndef build(): pass\n")
            baseline = vr.source_hash(d)
            with patch.object(vr, "sha256", side_effect=lambda p: "changed" if str(p).endswith("vrcliffs.py") else real_sha256(p)):
                results.append(expect(statement + " includes cliff helper hash", ["changed"] if vr.source_hash(d) != baseline else [], "changed"))
        Path(d, "build.py").write_text('# import vrcliffs\nTEXT = "vrcliffs"\n')
        baseline = vr.source_hash(d)
        with patch.object(vr, "sha256", side_effect=lambda p: "changed" if str(p).endswith("vrcliffs.py") else real_sha256(p)):
            results.append(expect("comments and strings do not opt into vrcliffs", [] if vr.source_hash(d) == baseline else ["changed"], None))
        Path(d, "build.py").write_text("def build(): pass\n")
        Path(d, "build.py").write_bytes(("def build(): pass" + chr(10)).encode())
        lf_hash = vr.source_hash(d)
        Path(d, "build.py").write_bytes(("def build(): pass" + chr(13) + chr(10)).encode())
        results.append(expect("source hash ignores CRLF conversion", [] if vr.source_hash(d) == lf_hash else ["changed"], None))
        Path(d, "build.py").write_bytes(("def build(): pass" + chr(10)).encode())
        Path(d, "meshy.json").write_text('{"asset":"thing","model":{"sha256":"a"}}\n')
        baseline = vr.source_hash(d)
        Path(d, "meshy.json").write_text('{"asset":"thing","model":{"sha256":"b"}}\n')
        results.append(expect("edited meshy.json changes the source hash", ["changed"] if vr.source_hash(d) != baseline else [], "changed"))
        Path(d, "meshy.json").unlink()
        plain = vr.source_hash(d)
        Path(d, "meshy.json").write_text('{"asset":"thing","model":{"sha256":"a"}}\n')
        results.append(expect("meshy.json enters the source hash", ["changed"] if vr.source_hash(d) != plain else [], "changed"))
        Path(d, "meshy.json").unlink()
        results.append(expect("hash without meshy.json is the plain source hash", [] if vr.source_hash(d) == plain else ["changed"], None))
    colors = vrmat.load_palette()
    results.append(expect("all material colors match sRGB and linear palette", [] if colors else ["empty"], None))
    results.append(expect("ochre accent remains in palette without an inlay material",
                          [] if "accent_ochre" in colors and "ochre_inlay" not in vrmat.SPECS else ["inconsistent"], None))
    try:
        vrmat.get("ochre_inlay")
    except KeyError:
        results.append(expect("removed inlay material is refused", ["refused"], "refused"))
    else:
        results.append(False)
    try:
        vrmat.get("unknown")
    except KeyError:
        results.append(expect("unknown material name is refused", ["refused"], "refused"))
    else:
        results.append(False)
    for invalid in ({"colors": {}}, {"colors": {"broken": {"srgb_hex": "#FFFFFF", "linear_rgb": [0, 0, 0]}}}):
        with patch.object(Path, "read_text", return_value=json.dumps(invalid)):
            try:
                vrmat.load_palette()
            except ValueError:
                results.append(expect("empty or inconsistent palette is refused", ["refused"], "refused"))
            else:
                results.append(False)
    with tempfile.TemporaryDirectory() as root:
        d, meta = make(root)
        results.append(expect("approved asset passes", vr.gate_problems(d, meta), None))

        d, meta = make(root, status="blender_review")
        results.append(expect("unapproved status is refused", vr.gate_problems(d, meta), "status is"))

        d, meta = make(root, review=None)
        results.append(expect("missing review is refused", vr.gate_problems(d, meta), "no review"))

        d, meta = make(root, builder="session-b")
        results.append(expect("self-review is refused", vr.gate_problems(d, meta), "reviewer is the builder"))

        d, meta = make(root)
        meta["review"]["scores"]["material"] = 7
        results.append(expect("a score below 8 is refused", vr.gate_problems(d, meta), "material=7"))
        meta["review"]["scores"]["material"] = 11
        results.append(expect("a score above 10 is refused", vr.gate_problems(d, meta), "above 10"))

        d, meta = make(root)
        with open(os.path.join(d, "build.py"), "a") as f:
            f.write("# changed after review\n")
        results.append(expect("build.py edited after review is refused", vr.gate_problems(d, meta), "build.py changed"))

        d, meta = make(root)
        with open(os.path.join(d, "review", "sheet.jpg"), "wb") as f:
            f.write(b"another sheet")
        results.append(expect("swapped review sheet is refused", vr.gate_problems(d, meta), "not the sheet"))
        meta["review"]["sheet_sha256"] = vr.sha256(os.path.join(d, "review", "sheet.jpg"))
        results.append(expect("review alone cannot bless a substituted sheet", vr.gate_problems(d, meta), "render receipt"))

    with tempfile.TemporaryDirectory() as root:
        results.extend(shipping_checks(root))
    if not all(results):
        raise SystemExit(1)
    print(f"{len(results)} gate rules hold")


if __name__ == "__main__":
    main()
