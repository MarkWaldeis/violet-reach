"""Build pre-keyed botanical RGBA leaf sprigs and 2048x2048 4x4 foliage atlases.

Reads lossless Grok source PNGs from art/textures/src/foliage/<species>_01..04.png,
performs luminance-invariant magenta chroma keying + zero-halo interior-color
reconstruction + full-tile RGB dilation + palette harmonization + multi-scale
botanical normal generation, and writes:

  art/textures/foliage/<species>/sprig_01..04.png   (1024x1024 RGBA, full RGB bleed)
  art/textures/foliage/<species>/atlas_albedo.png   (2048x2048 RGBA, 4x4 grid)
  art/textures/foliage/<species>/atlas_normal.png   (2048x2048 RGB, tangent-space)
  art/textures/foliage/<species>/atlas.json         (contract metadata & QA metrics)

Usage:
  python tools/textures/build_foliage_atlas.py --all
  python tools/textures/build_foliage_atlas.py oak beech
"""
import argparse
import hashlib
import json
import math
from pathlib import Path

import numpy as np
from PIL import Image

ROOT = Path(__file__).resolve().parents[2]
SRC_DIR = ROOT / "art" / "textures" / "src" / "foliage"
OUT_ROOT = ROOT / "art" / "textures" / "foliage"

ATLAS_SIZE = 2048
TILE_PX = 512
MARGIN_PX = 8
SPRIG_SIZE = 1024

SPECIES_CONFIG = {
    "oak": {
        "target_hex": "#566134",
        "grade_strength": 0.32,
        "alpha_cutoff": 0.36,
        "orientation": "upward",
        "tone_factors": [0.74, 0.87, 1.00, 1.12],
        "tone_warmth": [-0.02, -0.01, 0.0, 0.025],
    },
    "beech": {
        "target_hex": "#5E713D",
        "grade_strength": 0.38,
        "alpha_cutoff": 0.36,
        "orientation": "upward",
        "tone_factors": [0.74, 0.87, 1.00, 1.12],
        "tone_warmth": [-0.02, -0.01, 0.0, 0.025],
    },
    "willow": {
        "target_hex": "#758258",
        "grade_strength": 0.34,
        "alpha_cutoff": 0.34,
        "orientation": "cascade",
        "tone_factors": [0.76, 0.88, 1.00, 1.11],
        "tone_warmth": [-0.015, -0.005, 0.0, 0.02],
    },
    "ancient": {
        "target_hex": "#4B572E",
        "grade_strength": 0.34,
        "alpha_cutoff": 0.36,
        "orientation": "upward",
        "tone_factors": [0.72, 0.86, 1.00, 1.11],
        "tone_warmth": [-0.02, -0.01, 0.0, 0.02],
    },
}


def srgb_to_linear(c):
    c = np.clip(c, 0.0, 1.0)
    return np.where(c <= 0.04045, c / 12.92, np.power((c + 0.055) / 1.055, 2.4))


def linear_to_srgb(c):
    c = np.clip(c, 0.0, 1.0)
    return np.where(c <= 0.0031308, c * 12.92, 1.055 * np.power(np.maximum(c, 0.0), 1.0 / 2.4) - 0.055)


def rgb_to_hsv(rgb):
    r, g, b = rgb[..., 0], rgb[..., 1], rgb[..., 2]
    mx = np.maximum(np.maximum(r, g), b)
    mn = np.minimum(np.minimum(r, g), b)
    d = mx - mn
    safe = np.maximum(d, 1e-6)
    h = np.where(
        d < 1e-6,
        0.0,
        np.where(
            mx == r,
            ((g - b) / safe) % 6.0,
            np.where(mx == g, (b - r) / safe + 2.0, (r - g) / safe + 4.0),
        ),
    ) / 6.0
    s = np.where(mx > 1e-6, d / np.maximum(mx, 1e-6), 0.0)
    return np.stack([h, s, mx], axis=-1).astype(np.float32)


def hsv_to_rgb(hsv):
    h = (hsv[..., 0] % 1.0) * 6.0
    s = np.clip(hsv[..., 1], 0.0, 1.0)
    v = np.clip(hsv[..., 2], 0.0, 1.0)
    i = np.floor(h).astype(np.int32)
    f = h - i
    p = v * (1.0 - s)
    q = v * (1.0 - s * f)
    t = v * (1.0 - s * (1.0 - f))
    i = i % 6
    r = np.choose(i, [v, q, p, p, t, v])
    g = np.choose(i, [t, v, v, q, p, p])
    b = np.choose(i, [p, p, t, v, v, q])
    return np.stack([r, g, b], axis=-1).astype(np.float32)


def _box_blur(arr, radius=1):
    out = arr.astype(np.float32)
    for _ in range(radius):
        p = np.pad(out, ((1, 1), (1, 1)) + ((0, 0),) * (out.ndim - 2), mode="edge")
        out = (
            p[0:-2, 0:-2] + p[0:-2, 1:-1] + p[0:-2, 2:]
            + p[1:-1, 0:-2] + p[1:-1, 1:-1] + p[1:-1, 2:]
            + p[2:, 0:-2] + p[2:, 1:-1] + p[2:, 2:]
        ) / 9.0
    return out


def _gaussian_blur(arr, sigma):
    radius = max(1, int(math.ceil(sigma * 3.0)))
    xs = np.arange(-radius, radius + 1, dtype=np.float32)
    k = np.exp(-0.5 * (xs / max(sigma, 1e-4)) ** 2)
    k /= k.sum()
    # Separable 1D convolutions (zero external scipy dependency)
    p = np.pad(arr, ((0, 0), (radius, radius)), mode="edge")
    tmp = np.zeros_like(arr, dtype=np.float32)
    for idx, w in enumerate(k):
        tmp += p[:, idx:idx + arr.shape[1]] * w
    p2 = np.pad(tmp, ((radius, radius), (0, 0)), mode="edge")
    out = np.zeros_like(arr, dtype=np.float32)
    for idx, w in enumerate(k):
        out += p2[idx:idx + arr.shape[0], :] * w
    return out


def _erode_mask(mask, passes=1):
    m = mask.astype(bool)
    for _ in range(passes):
        p = np.pad(m, 1, mode="constant", constant_values=False)
        m = (
            p[1:-1, 1:-1]
            & p[0:-2, 1:-1] & p[2:, 1:-1]
            & p[1:-1, 0:-2] & p[1:-1, 2:]
            & p[0:-2, 0:-2] & p[0:-2, 2:]
            & p[2:, 0:-2] & p[2:, 2:]
        )
    return m


def _dilate_mask(mask, passes=1):
    m = mask.astype(bool)
    for _ in range(passes):
        p = np.pad(m, 1, mode="constant", constant_values=False)
        m = (
            p[1:-1, 1:-1]
            | p[0:-2, 1:-1] | p[2:, 1:-1]
            | p[1:-1, 0:-2] | p[1:-1, 2:]
        )
    return m


def _remove_small_specks(alpha, min_pixels=64):
    """Drop isolated tiny stray background speckles while keeping main sprig intact."""
    binary = alpha > 0.25
    h, w = binary.shape
    visited = np.zeros((h, w), dtype=bool)
    keep = np.zeros((h, w), dtype=bool)
    ys, xs = np.nonzero(binary)
    if len(ys) == 0:
        return alpha
    # Downsample 2x for fast connected components check
    bh, bw = h // 2, w // 2
    small = binary.reshape(bh, 2, bw, 2).any(axis=(1, 3))
    s_vis = np.zeros_like(small)
    s_keep = np.zeros_like(small)
    min_small = max(4, min_pixels // 4)
    sy_all, sx_all = np.nonzero(small)
    for sy0, sx0 in zip(sy_all.tolist(), sx_all.tolist()):
        if s_vis[sy0, sx0]:
            continue
        stack = [(sy0, sx0)]
        s_vis[sy0, sx0] = True
        comp = []
        while stack:
            cy, cx = stack.pop()
            comp.append((cy, cx))
            for dy, dx in ((-1, 0), (1, 0), (0, -1), (0, 1), (-1, -1), (-1, 1), (1, -1), (1, 1)):
                ny, nx = cy + dy, cx + dx
                if 0 <= ny < bh and 0 <= nx < bw and small[ny, nx] and not s_vis[ny, nx]:
                    s_vis[ny, nx] = True
                    stack.append((ny, nx))
        if len(comp) >= min_small:
            for cy, cx in comp:
                s_keep[cy, cx] = True
    keep_full = np.repeat(np.repeat(s_keep, 2, axis=0), 2, axis=1)
    keep_full = _dilate_mask(keep_full, passes=2)
    return np.where(keep_full, alpha, 0.0).astype(np.float32)


def dilate_rgb_full(rgb, valid_mask, local_passes=10):
    """Fill every non-valid pixel cleanly from valid_mask using local 8-neighbor averaging
    followed by a fast push-pull pyramid so zero black or magenta leaks exist at ANY mip level.
    Never wraps across image borders."""
    out = rgb.astype(np.float32).copy()
    known = valid_mask.astype(bool).copy()
    if not known.any():
        return out
    out[~known] = 0.0

    # Phase 1: exact 8-neighbor isotropic averaging right next to the botanical boundary
    for _ in range(local_passes):
        if known.all():
            return out
        kp = np.pad(known.astype(np.float32), 1, mode="constant", constant_values=0.0)
        cp = np.pad(out, ((1, 1), (1, 1), (0, 0)), mode="constant", constant_values=0.0)
        acc = np.zeros_like(out)
        cnt = np.zeros(known.shape, dtype=np.float32)
        for dy, dx, wt in (
            (-1, 0, 1.0), (1, 0, 1.0), (0, -1, 1.0), (0, 1, 1.0),
            (-1, -1, 0.707), (-1, 1, 0.707), (1, -1, 0.707), (1, 1, 0.707),
        ):
            ys = slice(1 + dy, 1 + dy + out.shape[0])
            xs = slice(1 + dx, 1 + dx + out.shape[1])
            w = kp[ys, xs] * wt
            acc += cp[ys, xs] * w[..., None]
            cnt += w
        fill = (~known) & (cnt > 1e-6)
        if not fill.any():
            break
        out[fill] = acc[fill] / cnt[fill, None]
        known |= fill

    if known.all():
        return out

    # Phase 2: push-pull pyramid to fill remaining transparent pixels across entire tile
    def _pull_push(c, w):
        h, ww = w.shape
        if h <= 2 or ww <= 2:
            s = w.sum()
            mean = (c * w[..., None]).sum(axis=(0, 1)) / max(float(s), 1e-6)
            return np.where(w[..., None] > 0.5, c, mean)
        # Pad to even dimensions if needed
        ph, pw = h % 2, ww % 2
        if ph or pw:
            c_pad = np.pad(c, ((0, ph), (0, pw), (0, 0)), mode="edge")
            w_pad = np.pad(w, ((0, ph), (0, pw)), mode="constant", constant_values=0.0)
        else:
            c_pad, w_pad = c, w
        nh, nw = c_pad.shape[0] // 2, c_pad.shape[1] // 2
        cw = (c_pad * w_pad[..., None]).reshape(nh, 2, nw, 2, c.shape[2]).sum(axis=(1, 3))
        ws = w_pad.reshape(nh, 2, nw, 2).sum(axis=(1, 3))
        c_down = np.zeros((nh, nw, c.shape[2]), dtype=np.float32)
        np.divide(cw, ws[..., None], out=c_down, where=ws[..., None] > 1e-6)
        w_down = (ws > 1e-6).astype(np.float32)
        c_coarse = _pull_push(c_down, w_down)
        # Bilinear upsample coarse back to (h, ww)
        up = np.repeat(np.repeat(c_coarse, 2, axis=0), 2, axis=1)[:h, :ww]
        return np.where(w[..., None] > 0.5, c, up)

    return _pull_push(out, known.astype(np.float32))


def key_botanical_sprig(srgb_img, species="oak"):
    """Luminance-invariant magenta chroma keyer with strict interior-only RGB reconstruction.

    Eliminates both dark magenta drop-shadow leaks AND bright despilled white/cream halos.
    Returns (srgb_dilated_rgb, alpha, diagnostics).
    """
    srgb = np.asarray(srgb_img, dtype=np.float32) / 255.0
    h, w, _ = srgb.shape
    r, g, b = srgb[..., 0], srgb[..., 1], srgb[..., 2]

    # Sample clean background color from corners
    corners = np.concatenate([
        srgb[:28, :28].reshape(-1, 3),
        srgb[:28, -28:].reshape(-1, 3),
        srgb[-28:, :28].reshape(-1, 3),
        srgb[-28:, -28:].reshape(-1, 3),
    ], axis=0)
    bg = np.median(corners, axis=0)

    # Opponent magenta-ness: positive on magenta/pink/purple (even in deep drop shadows!),
    # negative on green leaves, and <= 0 on warm brown woody twigs (where R > G > B).
    bg_mag = float((bg[0] + bg[2]) * 0.5 - bg[1])
    # Primary chromatic magenta excess: how much red+blue overwhelm green
    mag_avg = (r + b) * 0.5 - g
    # Strict blue-over-green excess: real green leaves and brown twigs NEVER have B >> G,
    # whereas magenta and dark magenta shadows ALWAYS have B >> G!
    blue_over_green = b - g
    hsv = rgb_to_hsv(srgb)
    hue, sat, val = hsv[..., 0], hsv[..., 1], hsv[..., 2]
    # Magenta/hot-pink hue band is ~0.76..0.99 (274°..356°)
    is_mag_hue = (hue >= 0.74) & (hue <= 0.995)

    # Normalized chroma matte in [0, 1] where 0 = background magenta, 1 = foreground foliage/twig
    # Notice: even a dark shadow on magenta (e.g. sRGB 0.35, 0.01, 0.25) has
    # blue_over_green = 0.24 and mag_avg = 0.29 and is_mag_hue = True -> keyed cleanly to 0!
    # Meanwhile a dark brown woody twig (e.g. sRGB 0.22, 0.16, 0.10) has
    # blue_over_green = -0.06 and hue = 0.08 -> kept cleanly at 1!
    chroma_mag = np.maximum(mag_avg, blue_over_green * 0.95)
    # Protect thin warm-brown woody twigs/petioles (hue in [0.02, 0.22], R >= G >= B) whose
    # reddish bark can give small positive mag_avg even though blue is strictly <= green.
    warm_wood = (hue >= 0.015) & (hue <= 0.22) & (blue_over_green <= 0.015) & (val < 0.72)
    chroma_mag = np.where(warm_wood, np.minimum(chroma_mag, np.maximum(blue_over_green, 0.0)), chroma_mag)
    # Soft matte transition: anything with chroma_mag > 0.14 is clearly background/pink fringe;
    # pure leaves have chroma_mag < -0.02; brown twigs have chroma_mag <= +0.02 and blue_over_green <= 0.
    # For pixels in magenta hue with notable saturation, ramp alpha smoothly to 0.
    mag_strength = np.where(
        is_mag_hue & (sat > 0.16),
        np.clip((chroma_mag - 0.015) / max(bg_mag * 0.36, 0.14), 0.0, 1.0),
        np.clip((chroma_mag - 0.05) / max(bg_mag * 0.40, 0.18), 0.0, 1.0),
    )
    alpha_raw = 1.0 - np.clip(mag_strength, 0.0, 1.0)

    # Also suppress any residual pinkish shadow pixel where R > G + 0.06 and B > G + 0.03
    pink_shadow = (r > g + 0.045) & (b > g + 0.025) & (sat > 0.20)
    alpha_raw = np.where(pink_shadow, np.minimum(alpha_raw, np.clip(1.0 - (blue_over_green - 0.02) / 0.08, 0.0, 1.0)), alpha_raw)

    # Gentle edge tightening so 50% alpha sits right on the true leaf contour (not out in pink halo)
    # Use a slightly gentler floor on warm woody twigs so hair-thin zig-zag stems stay continuous.
    tighten_floor = np.where(warm_wood, 0.08, 0.18)
    tighten_span = np.where(warm_wood, 0.72, 0.68)
    alpha = np.clip((alpha_raw - tighten_floor) / tighten_span, 0.0, 1.0).astype(np.float32)
    alpha = _remove_small_specks(alpha, min_pixels=48)

    # Subtle 1px anti-aliased smoothing ONLY on boundary pixels to eliminate jagged stairsteps
    # while keeping solid leaf interiors at exact 1.0 and background at exact 0.0
    alpha_smooth = _box_blur(alpha, radius=1)
    edge_band = (alpha > 0.01) & (alpha < 0.99)
    alpha = np.where(edge_band, alpha * 0.65 + alpha_smooth * 0.35, alpha)
    alpha[alpha < 0.015] = 0.0
    alpha[alpha > 0.985] = 1.0

    # STRICT INTERIOR-ONLY FOREGROUND COLOR EXTRACTION (ZERO WHITE/CREAM/PINK HALO!)
    # Pure interior pixels have full alpha, zero magenta spill, and are NOT on the outer 1px
    # anti-aliased fringe. For thick leaf interiors we erode 2px; for thin willow leaves or
    # fine twigs (where 2px erosion would erase the structure) we fall back to 1px or clean-chroma pixels.
    clean_chroma = (alpha >= 0.92) & (mag_avg <= 0.025) & (blue_over_green <= 0.015)
    eroded_2 = _erode_mask(clean_chroma, passes=2)
    eroded_1 = _erode_mask(clean_chroma, passes=1)
    # Keep 1px-eroded pixels only where 2px-eroded has no nearby pixel (thin twigs / slender willow tips)
    thin_struct = eroded_1 & (~_dilate_mask(eroded_2, passes=3))
    very_thin = clean_chroma & (~_dilate_mask(eroded_1, passes=2))
    solid_fg = eroded_2 | thin_struct | very_thin

    # Mild botanical despill on solid_fg just in case any subtle bounce light touched thin petioles
    fg_rgb = srgb.copy()
    fg_excess = np.maximum(0.0, (fg_rgb[..., 0] + fg_rgb[..., 2]) * 0.5 - fg_rgb[..., 1])
    # Only despill where blue > green (leaves & twigs shouldn't lose warm woody red!)
    blue_spill = np.maximum(0.0, fg_rgb[..., 2] - fg_rgb[..., 1])
    fg_rgb[..., 2] = np.clip(fg_rgb[..., 2] - blue_spill * 0.85, 0.0, 1.0)
    fg_rgb[..., 0] = np.clip(fg_rgb[..., 0] - np.minimum(fg_excess, blue_spill) * 0.70, 0.0, 1.0)

    # Dilate pure interior leaf/twig RGB outward across boundary fringe AND entire transparent area!
    # Result: boundary pixels get crisp interior leaf green (NEVER pale despilled cream or black!).
    dilated_srgb = dilate_rgb_full(fg_rgb, solid_fg, local_passes=12)

    # Diagnostics
    opaque = alpha > 0.36
    mag_leak = float((opaque & ((dilated_srgb[..., 0] + dilated_srgb[..., 2]) * 0.5 > dilated_srgb[..., 1] + 0.05)).sum() / max(int(opaque.sum()), 1))
    # Bright halo check: compare mean luminance of 2px boundary ring vs interior
    ring = opaque & (~_erode_mask(opaque, passes=2))
    inner = _erode_mask(opaque, passes=2)
    lum = dilated_srgb[..., 0] * 0.2126 + dilated_srgb[..., 1] * 0.7152 + dilated_srgb[..., 2] * 0.0722
    ring_lum = float(lum[ring].mean()) if ring.any() else 0.0
    inner_lum = float(lum[inner].mean()) if inner.any() else 0.0
    diag = {
        "bg_srgb": [round(float(x), 3) for x in bg],
        "raw_coverage": round(float(opaque.mean()), 4),
        "magenta_leak": round(mag_leak, 5),
        "edge_to_inner_lum_ratio": round(ring_lum / max(inner_lum, 1e-4), 3),
    }
    return dilated_srgb, alpha, diag


def crop_and_place_tile(srgb, alpha, tile_px, margin_px, orientation="upward"):
    """Crop to tight botanical alpha bbox and fit cleanly into [margin_px, tile_px - margin_px].
    Returns (tile_srgb, tile_alpha, aspect_w_over_h).
    """
    mask = alpha > 0.14
    if not mask.any():
        return np.zeros((tile_px, tile_px, 3), dtype=np.float32), np.zeros((tile_px, tile_px), dtype=np.float32), 1.0
    ys, xs = np.nonzero(mask)
    h, w = alpha.shape
    pad = 4
    x0 = max(0, int(xs.min()) - pad)
    x1 = min(w, int(xs.max()) + pad + 1)
    y0 = max(0, int(ys.min()) - pad)
    y1 = min(h, int(ys.max()) + pad + 1)

    crop_rgb = srgb[y0:y1, x0:x1]
    crop_a = alpha[y0:y1, x0:x1]
    cw, ch = x1 - x0, y1 - y0
    aspect = float(cw) / max(float(ch), 1.0)

    inner = tile_px - margin_px * 2
    # Resize RGB and Alpha separately with Lanczos (RGB is already fully dilated -> zero halo ringing!)
    rgb_im = Image.fromarray(np.clip(crop_rgb * 255.0 + 0.5, 0, 255).astype(np.uint8), mode="RGB")
    a_im = Image.fromarray(np.clip(crop_a * 255.0 + 0.5, 0, 255).astype(np.uint8), mode="L")
    rgb_rs = np.asarray(rgb_im.resize((inner, inner), Image.Resampling.LANCZOS), dtype=np.float32) / 255.0
    a_rs = np.asarray(a_im.resize((inner, inner), Image.Resampling.BICUBIC), dtype=np.float32) / 255.0
    a_rs = np.clip(a_rs, 0.0, 1.0)

    # Place inside tile with margin_px transparent border
    tile_rgb = np.zeros((tile_px, tile_px, 3), dtype=np.float32)
    tile_a = np.zeros((tile_px, tile_px), dtype=np.float32)
    tile_rgb[margin_px:margin_px + inner, margin_px:margin_px + inner] = rgb_rs
    tile_a[margin_px:margin_px + inner, margin_px:margin_px + inner] = a_rs

    # Re-dilate RGB across the tile's margin_px border so bilinear filtering near tile edges stays clean!
    valid = tile_a > 0.35
    tile_rgb = dilate_rgb_full(tile_rgb, valid, local_passes=max(12, margin_px + 4))
    return tile_rgb, tile_a, aspect


def harmonize_palette(srgb, alpha, target_hex, strength):
    """Gently harmonize leaf greens toward Violet Reach palette while keeping brown twigs natural."""
    h_str = target_hex.lstrip("#")
    tgt_srgb = np.array([int(h_str[i:i + 2], 16) / 255.0 for i in (0, 2, 4)], dtype=np.float32)
    tgt_lin = srgb_to_linear(tgt_srgb)
    tgt_hsv = rgb_to_hsv(tgt_lin.reshape(1, 1, 3))[0, 0]

    lin = srgb_to_linear(srgb)
    hsv = rgb_to_hsv(lin)
    # Sample leaf pixels only (exclude brown woody twigs from driving the green hue shift)
    leaf_mask = (alpha > 0.5) & (hsv[..., 0] >= 0.16) & (hsv[..., 0] <= 0.45) & (hsv[..., 1] > 0.12)
    if not leaf_mask.any():
        leaf_mask = alpha > 0.5
    if not leaf_mask.any():
        return srgb

    sample = hsv[leaf_mask]
    mean_hue = math.atan2(
        float(np.sin(sample[:, 0] * math.tau).mean()),
        float(np.cos(sample[:, 0] * math.tau).mean()),
    ) / math.tau % 1.0
    med_s = float(np.median(sample[:, 1]))
    med_v = float(np.median(sample[:, 2]))

    # Smooth weight: 1.0 on green leaves, 0.25 on brown woody twigs so bark twigs stay brown
    is_green = np.clip((hsv[..., 0] - 0.12) / 0.06, 0.0, 1.0) * np.clip((0.50 - hsv[..., 0]) / 0.06, 0.0, 1.0)
    w = 0.25 + 0.75 * is_green

    dh = ((float(tgt_hsv[0]) - mean_hue + 0.5) % 1.0) - 0.5
    hsv[..., 0] = (hsv[..., 0] + dh * strength * w) % 1.0
    hsv[..., 1] = np.clip(hsv[..., 1] + (float(tgt_hsv[1]) - med_s) * strength * 0.85 * w, 0.0, 1.0)
    # Gentle luminance anchor without crushing dark-to-bright leaf depth variation
    v_scale = (float(tgt_hsv[2]) / max(med_v, 1e-4)) ** (strength * 0.55)
    v_scale = float(np.clip(v_scale, 0.72, 1.38))
    hsv[..., 2] = np.clip(hsv[..., 2] * (1.0 + (v_scale - 1.0) * w), 0.0, 1.0)

    out_lin = hsv_to_rgb(hsv)
    # Guard against bluish shadows in olive crowns (keep blue subordinate to green)
    out_lin[..., 2] = np.minimum(out_lin[..., 2], out_lin[..., 1] * 0.86 + out_lin[..., 0] * 0.08)
    return linear_to_srgb(out_lin)


def build_botanical_normal(tile_srgb, tile_alpha):
    """Multi-scale tangent-space normal map combining crisp leaf venation, medium leaf-blade
    cupping, and gentle macro sprig dome curvature — with zero alpha-edge cliff spikes."""
    lin = srgb_to_linear(tile_srgb)
    lum = lin[..., 0] * 0.2126 + lin[..., 1] * 0.7152 + lin[..., 2] * 0.0722
    # Dilate luminance strictly from solid leaf interior so alpha boundaries never create fake cliffs
    solid = tile_alpha > 0.65
    lum_clean = dilate_rgb_full(lum[..., None], solid, local_passes=10)[..., 0]

    # Fine vein relief (sigma 0.8 -> 1.8 band)
    fine = _gaussian_blur(lum_clean, 0.8) - _gaussian_blur(lum_clean, 2.2)
    # Medium leaf camber / cupping (sigma 3.0 -> 9.0 band)
    medium = _gaussian_blur(lum_clean, 3.0) - _gaussian_blur(lum_clean, 9.0)

    def _sobel(field):
        p = np.pad(field, 1, mode="edge")
        gx = (
            (p[0:-2, 2:] + 2.0 * p[1:-1, 2:] + p[2:, 2:])
            - (p[0:-2, 0:-2] + 2.0 * p[1:-1, 0:-2] + p[2:, 0:-2])
        ) * 0.125
        gy = (
            (p[2:, 0:-2] + 2.0 * p[2:, 1:-1] + p[2:, 2:])
            - (p[0:-2, 0:-2] + 2.0 * p[0:-2, 1:-1] + p[0:-2, 2:])
        ) * 0.125
        return gx, gy

    fgx, fgy = _sobel(fine)
    mgx, mgy = _sobel(medium)

    # Gentle macro dome curvature across the sprig bounding region (centered on foreground mass)
    h, w = tile_alpha.shape
    yy, xx = np.mgrid[0:h, 0:w].astype(np.float32)
    if solid.any():
        cy = float(yy[solid].mean())
        cx = float(xx[solid].mean())
        ry = max(float(yy[solid].std()) * 2.2, h * 0.25)
        rx = max(float(xx[solid].std()) * 2.2, w * 0.25)
    else:
        cy, cx, ry, rx = h * 0.5, w * 0.5, h * 0.35, w * 0.35
    dome_x = np.clip((xx - cx) / rx, -1.0, 1.0) * 0.16
    dome_y = np.clip((yy - cy) / ry, -1.0, 1.0) * 0.16

    # glTF / OpenGL tangent-space convention (+X right, +Y up in UV -> -dy in image rows, +Z out)
    nx = -(fgx * 4.5 + mgx * 2.6) + dome_x
    ny = +(fgy * 4.5 + mgy * 2.6) - dome_y
    nz = np.ones_like(nx, dtype=np.float32)
    # Clamp steepness for natural organic shading (never harsh metallic facets)
    nx = np.clip(nx, -0.65, 0.65)
    ny = np.clip(ny, -0.65, 0.65)
    length = np.sqrt(nx * nx + ny * ny + nz * nz)
    n_rgb = np.stack([nx / length * 0.5 + 0.5, ny / length * 0.5 + 0.5, nz / length * 0.5 + 0.5], axis=-1).astype(np.float32)

    # Dilate interior normals outward across edges & transparent texels
    n_dilated = dilate_rgb_full(n_rgb, solid, local_passes=10)
    # Re-normalize after dilation
    nv = n_dilated * 2.0 - 1.0
    nv[..., 2] = np.maximum(nv[..., 2], 0.35)
    nv /= np.maximum(np.linalg.norm(nv, axis=-1, keepdims=True), 1e-6)
    return (nv * 0.5 + 0.5).astype(np.float32)


def measure_mip_coverage(alpha, cutoff):
    """Measure opaque fraction at mip levels 0, 1, 2, 3 (box-downsampled like GPU mipmaps)."""
    a = alpha.astype(np.float32)
    covs = []
    for _ in range(4):
        covs.append(round(float((a >= cutoff).mean()), 4))
        h, w = a.shape
        a = a[: (h // 2) * 2, : (w // 2) * 2].reshape(h // 2, 2, w // 2, 2).mean(axis=(1, 3))
    return covs


def apply_tone_row(tile_srgb, factor, warmth):
    """Apply subtle crown-depth brightness & sunlit olive warmth shift in linear space."""
    lin = srgb_to_linear(tile_srgb)
    # Warmth shifts red+slightly green up on sunlit outer shells, cools slightly in deep interior
    tint = np.array([1.0 + warmth * 1.4, 1.0 + warmth * 0.4, 1.0 - warmth * 1.2], dtype=np.float32)
    lin = np.clip(lin * float(factor) * tint, 0.0, 1.0)
    lin[..., 2] = np.minimum(lin[..., 2], lin[..., 1] * 0.88 + lin[..., 0] * 0.08)
    return linear_to_srgb(lin)


def save_rgba_png(path, srgb, alpha):
    rgba = np.empty((srgb.shape[0], srgb.shape[1], 4), dtype=np.uint8)
    rgba[..., :3] = np.clip(srgb * 255.0 + 0.5, 0, 255).astype(np.uint8)
    rgba[..., 3] = np.clip(alpha * 255.0 + 0.5, 0, 255).astype(np.uint8)
    Image.fromarray(rgba, mode="RGBA").save(path, "PNG", compress_level=6)


def save_rgb_png(path, rgb):
    arr = np.clip(rgb * 255.0 + 0.5, 0, 255).astype(np.uint8)
    Image.fromarray(arr, mode="RGB").save(path, "PNG", compress_level=6)


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def build_species(species):
    cfg = SPECIES_CONFIG[species]
    out_dir = OUT_ROOT / species
    out_dir.mkdir(parents=True, exist_ok=True)

    tiles_rgb = []
    tiles_alpha = []
    tiles_normal = []
    sprig_aspects = []
    sprig_diags = []

    for idx in range(1, 5):
        src_path = SRC_DIR / f"{species}_{idx:02d}.png"
        if not src_path.is_file():
            raise FileNotFoundError(f"Missing Grok source sprig: {src_path}")
        im = Image.open(src_path).convert("RGB")
        srgb_dilated, alpha, diag = key_botanical_sprig(im, species=species)
        srgb_graded = harmonize_palette(srgb_dilated, alpha, cfg["target_hex"], cfg["grade_strength"])
        # Re-dilate after grading so transparent areas carry exact graded RGB
        srgb_graded = dilate_rgb_full(srgb_graded, alpha > 0.45, local_passes=10)

        # Save 1024x1024 pre-keyed RGBA sprig (aspect-cropped into square with clean margin)
        sprig_rgb, sprig_a, aspect = crop_and_place_tile(
            srgb_graded, alpha, SPRIG_SIZE, MARGIN_PX * 2, orientation=cfg["orientation"]
        )
        sprig_out = out_dir / f"sprig_{idx:02d}.png"
        save_rgba_png(sprig_out, sprig_rgb, sprig_a)

        # Build 512x512 atlas tile + botanical normal tile
        tile_rgb, tile_a, _ = crop_and_place_tile(
            srgb_graded, alpha, TILE_PX, MARGIN_PX, orientation=cfg["orientation"]
        )
        tile_n = build_botanical_normal(tile_rgb, tile_a)

        diag["aspect_w_over_h"] = round(aspect, 4)
        diag["tile_mip_coverage"] = measure_mip_coverage(tile_a, cfg["alpha_cutoff"])
        diag["sprig_file"] = f"sprig_{idx:02d}.png"
        diag["source"] = f"art/textures/src/foliage/{species}_{idx:02d}.png"
        tiles_rgb.append(tile_rgb)
        tiles_alpha.append(tile_a)
        tiles_normal.append(tile_n)
        sprig_aspects.append(round(aspect, 4))
        sprig_diags.append(diag)

    # Assemble 2048x2048 4x4 atlas:
    # Columns 0..3 (left->right) = sprig_01..04
    # Rows (Blender UV bottom->top): tone 0 (deepest interior) at bottom (UV v=0..0.25, PIL y=1536..2048)
    # through tone 3 (sunlit outer shell) at top (UV v=0.75..1.0, PIL y=0..512).
    atlas_rgb = np.zeros((ATLAS_SIZE, ATLAS_SIZE, 3), dtype=np.float32)
    atlas_a = np.zeros((ATLAS_SIZE, ATLAS_SIZE), dtype=np.float32)
    atlas_n = np.zeros((ATLAS_SIZE, ATLAS_SIZE, 3), dtype=np.float32)

    for tone in range(4):
        pil_row = 3 - tone  # tone 3 at top (PIL row 0), tone 0 at bottom (PIL row 3)
        y0 = pil_row * TILE_PX
        factor = cfg["tone_factors"][tone]
        warmth = cfg["tone_warmth"][tone]
        for col in range(4):
            x0 = col * TILE_PX
            toned = apply_tone_row(tiles_rgb[col], factor, warmth)
            atlas_rgb[y0:y0 + TILE_PX, x0:x0 + TILE_PX] = toned
            atlas_a[y0:y0 + TILE_PX, x0:x0 + TILE_PX] = tiles_alpha[col]
            atlas_n[y0:y0 + TILE_PX, x0:x0 + TILE_PX] = tiles_normal[col]

    albedo_path = out_dir / "atlas_albedo.png"
    normal_path = out_dir / "atlas_normal.png"
    save_rgba_png(albedo_path, atlas_rgb, atlas_a)
    save_rgb_png(normal_path, atlas_n)

    meta = {
        "species": species,
        "atlas_size": ATLAS_SIZE,
        "columns": 4,
        "rows": 4,
        "tile_px": TILE_PX,
        "margin_px": MARGIN_PX,
        "tone_rows": "bottom_to_top",
        "tone_rows_note": "In Blender/glTF UV space: v=0..0.25 is tone 0 (deep interior) and v=0.75..1.0 is tone 3 (sunlit outer). In PNG image rows (top->bottom): row 0 = tone 3, row 3 = tone 0.",
        "orientation": cfg["orientation"],
        "alpha_cutoff": cfg["alpha_cutoff"],
        "palette_target_hex": cfg["target_hex"],
        "sprig_aspects": sprig_aspects,
        "albedo_file": "atlas_albedo.png",
        "albedo_sha256": sha256_file(albedo_path),
        "normal_file": "atlas_normal.png",
        "normal_sha256": sha256_file(normal_path),
        "sprigs": sprig_diags,
    }
    meta_path = out_dir / "atlas.json"
    meta_path.write_text(json.dumps(meta, indent=2) + "\n", encoding="utf-8")
    print(
        f"[{species}] built atlas_albedo.png + atlas_normal.png | aspects={sprig_aspects} "
        f"| mag_leak={[d['magenta_leak'] for d in sprig_diags]} "
        f"| edge_lum={[d['edge_to_inner_lum_ratio'] for d in sprig_diags]}",
        flush=True,
    )
    return meta


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("species", nargs="*", choices=list(SPECIES_CONFIG.keys()))
    ap.add_argument("--all", action="store_true")
    args = ap.parse_args()
    targets = list(SPECIES_CONFIG.keys()) if args.all else args.species
    if not targets:
        ap.error("Specify species names or --all")
    for sp in targets:
        build_species(sp)


if __name__ == "__main__":
    main()
