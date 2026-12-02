"""Generate botanical leaf-branch sprig source images via Grok image_gen.

Usage:
  python tools/textures/gen_foliage_sprigs.py oak_01 oak_02 ...
  python tools/textures/gen_foliage_sprigs.py --species oak beech willow ancient
  python tools/textures/gen_foliage_sprigs.py --all [--force]

Outputs lossless PNGs into art/textures/src/foliage/<name>.png so downstream
chroma keying never suffers JPEG magenta ringing along fine leaf edges.
"""
import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.parse
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from PIL import Image

ROOT = Path(__file__).resolve().parents[2]
OUT_DIR = ROOT / "art" / "textures" / "src" / "foliage"
PROMPTS_PATH = Path(__file__).parent / "prompts.json"
SESS = Path(os.environ.get("USERPROFILE", str(Path.home()))) / ".grok" / "sessions"


def _grok_exe():
    found = shutil.which("grok")
    if found:
        return found
    win_default = Path(os.environ.get("USERPROFILE", str(Path.home()))) / ".grok" / "bin" / "grok.exe"
    return str(win_default) if win_default.is_file() else "grok"


def load_prompts():
    return json.loads(PROMPTS_PATH.read_text(encoding="utf-8"))


def prompt_for(prompts, name):
    sprigs = prompts["foliage_sprigs"]
    if name not in sprigs:
        raise KeyError(f"Unknown foliage sprig prompt: {name}")
    common_key = "_common_willow_sprig" if name.startswith("willow_") else "_common_foliage_sprig"
    return sprigs[name] + " " + prompts[common_key]


def generate_one(name, prompts, force=False, retry=1):
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    out = OUT_DIR / f"{name}.png"
    if out.exists() and not force:
        im = Image.open(out)
        return f"{name}: cached {out.name} {im.size}"
    prompt = prompt_for(prompts, name)
    full = (
        "Use your image generation tool (image_gen) to create exactly one square 1:1 image. "
        "Do not write any files or code. Prompt: " + prompt
    )
    grok = _grok_exe()
    last_err = ""
    for attempt in range(retry + 1):
        cwd = (Path(tempfile.gettempdir()) / "vr_grok_foliage" / f"{name}_{int(time.time()*1000)}_{attempt}").resolve()
        cwd.mkdir(parents=True, exist_ok=True)
        t0 = time.time()
        try:
            r = subprocess.run(
                [grok, "-p", full, "--always-approve"],
                cwd=cwd,
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=360,
            )
        except subprocess.TimeoutExpired:
            last_err = f"TIMEOUT ({time.time()-t0:.0f}s)"
            continue
        enc = urllib.parse.quote(str(cwd), safe="")
        sdir = SESS / enc
        imgs = sorted(sdir.glob("*/images/*"), key=lambda p: p.stat().st_mtime) if sdir.exists() else []
        if not imgs:
            # Fallback: match session dir suffix in case Windows short-path vs long-path differs
            suffix = urllib.parse.quote(cwd.name, safe="")
            for cand in SESS.glob(f"*{suffix}"):
                imgs.extend(cand.glob("*/images/*"))
            imgs.sort(key=lambda p: p.stat().st_mtime)
        imgs += sorted(cwd.rglob("*.png")) + sorted(cwd.rglob("*.jpg")) + sorted(cwd.rglob("*.webp"))
        if not imgs:
            last_err = f"NO_IMAGE ({time.time()-t0:.0f}s) {(r.stdout or '')[-220:]} {(r.stderr or '')[-220:]}"
            continue
        src = imgs[-1]
        im = Image.open(src).convert("RGB")
        im.save(out, "PNG", optimize=True)
        return f"{name}: OK {out.name} {im.size} src={src.name} {time.time()-t0:.0f}s"
    return f"{name}: FAILED {last_err}"


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("names", nargs="*")
    ap.add_argument("--species", nargs="*", help="Filter by species prefixes (oak beech willow ancient)")
    ap.add_argument("--all", action="store_true")
    ap.add_argument("--force", action="store_true")
    ap.add_argument("--par", type=int, default=int(os.environ.get("GROK_PAR", "4")))
    args = ap.parse_args()

    prompts = load_prompts()
    all_names = list(prompts["foliage_sprigs"].keys())
    if args.all:
        names = all_names
    elif args.species:
        prefixes = tuple(f"{s}_" for s in args.species)
        names = [n for n in all_names if n.startswith(prefixes)]
    else:
        names = args.names
    if not names:
        ap.error("Specify sprig names, --species, or --all")

    with ThreadPoolExecutor(max_workers=max(1, args.par)) as ex:
        futs = [ex.submit(generate_one, n, prompts, args.force) for n in names]
        for fut in futs:
            print(fut.result(), flush=True)


if __name__ == "__main__":
    main()
