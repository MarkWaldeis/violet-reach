"""Meshy image-to-3D tree reduction: segmented bark bake plus alpha leaf-cluster cards.

Requires the ``fast_simplification`` Python package inside Blender's Python
(currently installed in Blender's user addon modules).  The build intentionally
fails loudly when it is unavailable because Blender's collapse fallback creates
broken bark geometry on these non-manifold Meshy wood meshes.
"""
import hashlib
import json
import math
import os
import struct
import sys
import time

import bmesh
import bpy
import numpy as np
from mathutils import Vector
from mathutils.bvhtree import BVHTree

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import vrlib
import vrmeshy


def _log(stage, started, **values):
    payload = {"stage": stage, "seconds": round(time.time() - started, 2)}
    payload.update(values)
    print("VR_MESHY_TREE " + json.dumps(payload, sort_keys=True), flush=True)


def _read_glb(path):
    blob = open(path, "rb").read()
    if blob[:4] != b"glTF":
        raise SystemExit(f"{path}: not a GLB")
    jlen = struct.unpack("<I", blob[12:16])[0]
    doc = json.loads(blob[20:20 + jlen])
    bin_start = 20 + jlen + 8

    def accessor(index, dtype):
        acc = doc["accessors"][index]
        view = doc["bufferViews"][acc["bufferView"]]
        offset = bin_start + view.get("byteOffset", 0) + acc.get("byteOffset", 0)
        count = {"SCALAR": 1, "VEC2": 2, "VEC3": 3, "VEC4": 4}[acc["type"]] * acc["count"]
        shape = (acc["count"], -1) if acc["type"] != "SCALAR" else (acc["count"],)
        return np.frombuffer(blob, dtype=dtype, count=count, offset=offset).reshape(shape)

    primitive = doc["meshes"][0]["primitives"][0]
    pos = accessor(primitive["attributes"]["POSITION"], np.float32).astype(np.float32)
    uv = accessor(primitive["attributes"]["TEXCOORD_0"], np.float32).astype(np.float32)
    tri = accessor(primitive["indices"], np.uint32).reshape(-1, 3)
    images = []
    for image in doc.get("images", []):
        view = doc["bufferViews"][image["bufferView"]]
        offset = bin_start + view.get("byteOffset", 0)
        ext = ".jpg" if image.get("mimeType") == "image/jpeg" else ".png"
        images.append((ext, blob[offset:offset + view["byteLength"]]))
    return doc, pos, uv, tri, images


def _model_path(asset_dir):
    with open(os.path.join(asset_dir, "meshy.json"), encoding="utf-8") as f:
        meta = json.load(f)
    model = meta["model"]
    path = os.path.join(vrmeshy.meshy_dir(), model["file"].replace("/", os.sep))
    if not os.path.isfile(path):
        raise SystemExit(f"Meshy raw model missing: {path}")
    digest = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            digest.update(chunk)
    if digest.hexdigest() != model["sha256"]:
        raise SystemExit(f"{path}: sha256 mismatch with meshy.json")
    return path, meta


def _repo_root():
    return os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))


def _sha256_file(path):
    digest = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _sync_prepacked_atlas(asset_dir, cfg):
    """Validate and pin a pre-packed botanical foliage atlas from art/textures/foliage/<species>/.

    Returns ``(albedo_path, normal_path, atlas_meta)`` when ``foliage_atlas_dir`` is set,
    otherwise ``None`` (falling back to the legacy four-sprite magenta keyer).
    """
    rel_dir = cfg.get("foliage_atlas_dir")
    if not rel_dir:
        return None
    atlas_dir = os.path.join(_repo_root(), rel_dir.replace("/", os.sep))
    albedo_path = os.path.join(atlas_dir, "atlas_albedo.png")
    normal_path = os.path.join(atlas_dir, "atlas_normal.png")
    meta_json_path = os.path.join(atlas_dir, "atlas.json")
    for p in (albedo_path, normal_path, meta_json_path):
        if not os.path.isfile(p):
            raise SystemExit(f"Pre-packed foliage atlas file missing: {p}")
    with open(meta_json_path, encoding="utf-8") as f:
        atlas_meta = json.load(f)
    rel_prefix = rel_dir.replace("\\", "/").rstrip("/")
    pinned = {
        "dir": rel_prefix,
        "albedo": {"file": f"{rel_prefix}/atlas_albedo.png", "sha256": _sha256_file(albedo_path)},
        "normal": {"file": f"{rel_prefix}/atlas_normal.png", "sha256": _sha256_file(normal_path)},
        "meta": {"file": f"{rel_prefix}/atlas.json", "sha256": _sha256_file(meta_json_path)},
    }
    meshy_meta_path = os.path.join(asset_dir, "meshy.json")
    with open(meshy_meta_path, encoding="utf-8") as f:
        meta = json.load(f)
    if meta.get("foliage_atlas") != pinned:
        meta["foliage_atlas"] = pinned
        with open(meshy_meta_path, "w", encoding="utf-8", newline="\n") as f:
            json.dump(meta, f, indent=2)
            f.write("\n")
    return albedo_path, normal_path, atlas_meta


def _load_prepacked_atlas(asset_id, albedo_path, normal_path, cfg):
    """Load pre-keyed, RGB-dilated RGBA albedo + multi-scale normal atlas directly."""
    albedo_arr = _read_image_array(albedo_path)
    h, w = albedo_arr.shape[:2]
    atlas = bpy.data.images.new(asset_id + "_foliage_atlas", w, h, alpha=True)
    atlas.colorspace_settings.name = "sRGB"
    _set_image_pixels(atlas, albedo_arr)
    strength = float(cfg.get("foliage_strength", 0.0))
    target_hex = cfg.get("foliage_target")
    if target_hex and strength > 1e-4:
        _grade_pixels(atlas, target_hex, strength)
        graded = _image_pixels(atlas)
        graded[..., 3] = albedo_arr[..., 3]
        _set_image_pixels(atlas, graded)
    normal_arr = _read_image_array(normal_path)
    nh, nw = normal_arr.shape[:2]
    normal = bpy.data.images.new(asset_id + "_foliage_normal", nw, nh, alpha=False)
    normal.colorspace_settings.name = "Non-Color"
    normal_arr[..., 3] = 1.0
    _set_image_pixels(normal, normal_arr)
    return atlas, normal


def _sync_leaf_sprites(asset_dir, cfg):
    """Copy the configured Grok leaf sprites into the Meshy asset library and pin their hashes.

    ``leaf_sprite_sources`` are paths relative to ``trees_r11`` in the Meshy library.  The
    build always uses the copied ``<asset>/image/leaf_vNN.png`` files recorded in meshy.json,
    so swapping to a new sprite generation is only a config change.
    """
    sources = cfg.get("leaf_sprite_sources")
    if not sources:
        return
    if len(sources) != 4:
        raise SystemExit("leaf_sprite_sources must name exactly four source sprites")
    root = vrmeshy.meshy_dir()
    meta_path = os.path.join(asset_dir, "meshy.json")
    with open(meta_path, encoding="utf-8") as f:
        meta = json.load(f)
    entries = []
    changed = False
    asset_image_dir = os.path.join(root, cfg["asset_id"], "image")
    os.makedirs(asset_image_dir, exist_ok=True)
    for index, source in enumerate(sources, start=1):
        src = os.path.join(root, "trees_r11", source.replace("/", os.sep))
        if not os.path.isfile(src):
            raise SystemExit(f"leaf sprite source missing: {src}")
        payload = open(src, "rb").read()
        digest = hashlib.sha256(payload).hexdigest()
        name = f"leaf_v{index:02d}.png"
        rel = f'{cfg["asset_id"]}/image/{name}'
        dst = os.path.join(asset_image_dir, name)
        if not os.path.isfile(dst) or hashlib.sha256(open(dst, "rb").read()).hexdigest() != digest:
            with open(dst, "wb") as f:
                f.write(payload)
        old = (meta.get("leaf_sprites") or [{}] * 4)[index - 1] if len(meta.get("leaf_sprites") or []) >= index else {}
        entry = dict(old)
        entry.update({"file": rel, "sha256": digest, "source": "trees_r11/" + source.replace(os.sep, "/"),
                      "resource": "grok-image", "ai_model": "grok image_gen"})
        if entry != old:
            changed = True
        entries.append(entry)
    if changed or meta.get("leaf_sprites") != entries:
        meta["leaf_sprites"] = entries
        with open(meta_path, "w", encoding="utf-8", newline="\n") as f:
            json.dump(meta, f, indent=2)
            f.write("\n")


def _void_rows(array):
    return np.ascontiguousarray(array).view(np.dtype((np.void, array.dtype.itemsize * array.shape[1]))).ravel()


def _exact_weld(pos, return_positions=False):
    _, unique_rows, inverse = np.unique(_void_rows(pos), return_index=True, return_inverse=True)
    inverse = inverse.astype(np.uint32)
    if return_positions:
        return pos[unique_rows].astype(np.float32), inverse
    return inverse


def _class_components(class_mask, wtri, nv):
    parent = list(range(nv))
    size = [1] * nv
    ids = np.flatnonzero(class_mask)
    for fi in ids:
        v0, v1, v2 = (int(v) for v in wtri[fi])
        for a, b in ((v0, v1), (v1, v2), (v2, v0)):
            while parent[a] != a:
                parent[a] = parent[parent[a]]
                a = parent[a]
            while parent[b] != b:
                parent[b] = parent[parent[b]]
                b = parent[b]
            if a != b:
                if size[a] < size[b]:
                    a, b = b, a
                parent[b] = a
                size[a] += size[b]
    roots = []
    for fi in ids:
        x = int(wtri[fi, 0])
        while parent[x] != x:
            parent[x] = parent[parent[x]]
            x = parent[x]
        roots.append(x)
    if not roots:
        return np.full(len(class_mask), -1, dtype=np.int32), np.zeros(0, dtype=np.uint32)
    _, inverse, counts = np.unique(np.array(roots, dtype=np.uint32), return_inverse=True, return_counts=True)
    out = np.full(len(class_mask), -1, dtype=np.int32)
    out[ids] = inverse.astype(np.int32)
    return out, counts.astype(np.uint32)


def _sample_hue(uv, tri, image_path):
    img = bpy.data.images.load(image_path, check_existing=True)
    small = img.copy()
    small.name = img.name + "_analysis1024"
    small.scale(1024, 1024)
    px = np.empty(len(small.pixels), dtype=np.float32)
    small.pixels.foreach_get(px)
    tex = px.reshape(1024, 1024, 4)[..., :3]
    bpy.data.images.remove(small)
    if img.users == 0:
        bpy.data.images.remove(img)
    cuv = uv[tri].mean(axis=1)
    # glTF v=1 is the image bottom; Blender pixel rows are bottom-up, so direct v indexing matches.
    x = np.clip((cuv[:, 0] * 1023).astype(np.int32), 0, 1023)
    y = np.clip(((1.0 - cuv[:, 1]) * 1023).astype(np.int32), 0, 1023)
    rgb = tex[y, x]
    r, g, b = rgb.T
    mx = rgb.max(axis=1)
    mn = rgb.min(axis=1)
    delta = mx - mn
    safe = np.maximum(delta, 1e-6)
    hue = np.where(mx == r, ((g - b) / safe) % 6,
                   np.where(mx == g, (b - r) / safe + 2, (r - g) / safe + 4)) / 6
    sat = delta / np.maximum(mx, 1e-6)
    return hue.astype(np.float32), sat.astype(np.float32), rgb.astype(np.float32)


def _compact_mesh(pos, uv, tri, face_mask):
    faces = tri[face_mask]
    used, inverse = np.unique(faces.reshape(-1), return_inverse=True)
    return (pos[used].astype(np.float32), uv[used].astype(np.float32),
            inverse.reshape(-1, 3).astype(np.uint32))


def _cluster_mesh(pos, uv, tri, cell_size):
    keys = np.floor(pos / max(float(cell_size), 1e-8)).astype(np.int32)
    _, remap = np.unique(_void_rows(keys), return_inverse=True)
    remap = remap.astype(np.uint32)
    count = int(remap.max()) + 1
    sums = np.zeros((count, 3), dtype=np.float64)
    uvs = np.zeros((count, 2), dtype=np.float64)
    nums = np.zeros(count, dtype=np.float64)
    np.add.at(sums, remap, pos)
    np.add.at(uvs, remap, uv)
    np.add.at(nums, remap, 1)
    out_pos = (sums / nums[:, None]).astype(np.float32)
    out_uv = (uvs / nums[:, None]).astype(np.float32)
    rt = remap[tri]
    valid = (rt[:, 0] != rt[:, 1]) & (rt[:, 1] != rt[:, 2]) & (rt[:, 2] != rt[:, 0])
    rt = rt[valid]
    if not len(rt):
        return out_pos, out_uv, rt
    ordered = np.sort(rt, axis=1)
    keys64 = ((ordered[:, 0].astype(np.uint64) << 42)
              | (ordered[:, 1].astype(np.uint64) << 21) | ordered[:, 2].astype(np.uint64))
    _, first = np.unique(keys64, return_index=True)
    return out_pos, out_uv, rt[np.sort(first)].astype(np.uint32)


def _pack_cells(centroids, size):
    q = np.floor(centroids / float(size)).astype(np.int32)
    q -= q.min(axis=0)
    return ((q[:, 0].astype(np.uint64) << 40) | (q[:, 1].astype(np.uint64) << 20)
            | q[:, 2].astype(np.uint64))


def _orthonormal(u, normal):
    u = np.asarray(u, dtype=np.float64)
    u -= normal * np.dot(u, normal)
    lu = np.linalg.norm(u)
    if lu < 1e-8:
        seed = np.array([1.0, 0.0, 0.0]) if abs(normal[0]) < .8 else np.array([0.0, 1.0, 0.0])
        u = seed - normal * np.dot(seed, normal)
        lu = np.linalg.norm(u)
    u /= lu
    v = np.cross(normal, u)
    v /= np.linalg.norm(v)
    return u, v


def _prepare(asset_dir, cfg, started, atlas_meta=None):
    path, lineage = _model_path(asset_dir)
    model_hash = lineage["model"]["sha256"]
    cache_dir = os.path.join(os.path.dirname(path), "cache", "vrmeshytree_" + model_hash[:16])
    os.makedirs(cache_dir, exist_ok=True)
    prep_path = os.path.join(cache_dir, "prep.npz")
    meta_path = os.path.join(cache_dir, "prep.json")
    orientation = cfg.get("orientation", "outward")
    tris_per_site = 6.0 if orientation == "cascade" else 5.0
    target_cards = max(32, int(int(cfg.get("card_triangles", 6400)) / tris_per_site))
    sprig_aspects = None
    if atlas_meta and atlas_meta.get("sprig_aspects"):
        sprig_aspects = [round(float(x), 4) for x in atlas_meta["sprig_aspects"][:4]]
    cache_key = {
        "model": model_hash,
        "height": float(cfg["target_size_m"][2]),
        "zmin": float(cfg.get("expected_z_min", -.65)),
        "leaf_cell": float(cfg.get("leaf_bake_cell_m", .045)),
        "cards": int(target_cards),
        "orientation": orientation,
        "card_version": 13 if orientation == "cascade" else 12,
        "seed": int(cfg.get("seed", 9101)),
        "version": 14,
        "wood_low_sat_max": float(cfg.get("wood_low_sat_max", .08)),
        "trunk_root_flare": float(cfg.get("trunk_root_flare", 0.0)),
        "trunk_mid_clamp_r": float(cfg.get("trunk_mid_clamp_r", 0.0)),
        "prune_below_z": cfg.get("wood_prune_below_z"),
        "prune_radius": cfg.get("wood_prune_radius"),
        "crown_xy_scale": float(cfg.get("crown_xy_scale", 1.0)),
        "horizontal_scale_xy": [float(x) for x in cfg.get("horizontal_scale_xy", (1.0, 1.0))],
        "leaf_component_min_tris": int(cfg.get("leaf_component_min_tris", 120)),
        "sprig_aspects": sprig_aspects,
    }
    if abs(float(cfg.get("wood_low_sat_max", .08)) - .08) < 1e-9:
        cache_key.pop("wood_low_sat_max", None)
    if float(cfg.get("trunk_root_flare", 0.0)) <= 0.0:
        cache_key.pop("trunk_root_flare", None)
    if float(cfg.get("trunk_mid_clamp_r", 0.0)) <= 0.0:
        cache_key.pop("trunk_mid_clamp_r", None)
    if float(cfg.get("crown_xy_scale", 1.0)) == 1.0:
        cache_key.pop("crown_xy_scale", None)
    if list(cfg.get("horizontal_scale_xy", (1.0, 1.0))) == [1.0, 1.0]:
        cache_key.pop("horizontal_scale_xy", None)
    if os.path.isfile(prep_path) and os.path.isfile(meta_path):
        with open(meta_path, encoding="utf-8") as f:
            old = json.load(f)
        if old.get("cache_key") == cache_key:
            return np.load(prep_path), old, cache_dir
    doc, pos0, uv0, tri0, images = _read_glb(path)
    texture_dir = os.path.join(cache_dir, "textures")
    os.makedirs(texture_dir, exist_ok=True)
    texture_paths = []
    for i, (ext, payload) in enumerate(images):
        texture_path = os.path.join(texture_dir, f"texture_{i}{ext}")
        if not os.path.isfile(texture_path) or os.path.getsize(texture_path) != len(payload):
            with open(texture_path, "wb") as f:
                f.write(payload)
        texture_paths.append(texture_path)
    hue, sat, face_rgb = _sample_hue(uv0, tri0, texture_paths[0])
    low_sat_max = float(cfg.get("wood_low_sat_max", .08))
    wood = ((sat > .10) & ((hue < .17) | (hue > .92))) | (sat < low_sat_max)
    weld = _exact_weld(pos0)
    wtri = weld[tri0]
    nv = int(weld.max()) + 1
    wood_comp, wood_counts = _class_components(wood, wtri, nv)
    keep_mask = np.zeros(len(wood_counts), dtype=bool)
    if len(wood_counts):
        keep_mask[np.argmax(wood_counts)] = True
        keep_mask |= wood_counts >= int(cfg.get("wood_component_min_tris", 500))
    wood_final = wood & (wood_comp >= 0) & keep_mask[np.maximum(wood_comp, 0)]
    wood_tiny = wood & (wood_comp >= 0) & (wood_counts[np.maximum(wood_comp, 0)] < 100)
    leaf = ~(wood_final | wood_tiny)
    leaf_comp, leaf_counts = _class_components(leaf, wtri, nv)

    blender_pos = np.empty_like(pos0)
    blender_pos[:, 0] = pos0[:, 0]
    blender_pos[:, 1] = -pos0[:, 2]
    blender_pos[:, 2] = pos0[:, 1]
    zspan = float(blender_pos[:, 2].max() - blender_pos[:, 2].min())
    scale = float(cfg["target_size_m"][2]) / max(zspan, 1e-9)
    blender_pos *= scale
    wood_vertices = np.unique(tri0[wood_final].reshape(-1)) if wood_final.any() else np.array([], dtype=np.uint32)
    if len(wood_vertices):
        wz = blender_pos[wood_vertices, 2]
        low_cut = np.quantile(wz, .12)
        base_vertices = wood_vertices[wz <= low_cut]
        centre_xy = np.median(blender_pos[base_vertices, :2], axis=0)
    else:
        centre_xy = np.median(blender_pos[:, :2], axis=0)
    blender_pos[:, :2] -= centre_xy
    blender_pos[:, 2] += float(cfg.get("expected_z_min", -.65)) - float(blender_pos[:, 2].min())

    # Meshy's proportions do not always match the authored footprint.  Apply the
    # per-tree horizontal correction before either wood extraction or card generation;
    # height is already fixed by the uniform scale above and is intentionally preserved.
    horizontal_scale = [float(x) for x in cfg.get("horizontal_scale_xy", (1.0, 1.0))]
    if len(horizontal_scale) != 2 or min(horizontal_scale) <= 0 or max(horizontal_scale) > 1.3:
        raise SystemExit("horizontal_scale_xy must be two positive scales capped at 1.3")
    blender_pos[:, 0] *= horizontal_scale[0]
    blender_pos[:, 1] *= horizontal_scale[1]

    if cfg.get("wood_prune_below_z") is not None and cfg.get("wood_prune_radius") is not None and wood_final.any():
        centres = blender_pos[tri0].mean(axis=1)
        radial = np.linalg.norm(centres[:, :2], axis=1)
        prune = (centres[:, 2] < float(cfg["wood_prune_below_z"])) & (radial > float(cfg["wood_prune_radius"]))
        pruned_wood_count = int((wood_final & prune).sum())
        wood_final &= ~prune
    else:
        prune = np.zeros(len(tri0), dtype=bool)
        pruned_wood_count = 0

    wood_pos, wood_uv, wood_faces = _compact_mesh(blender_pos, uv0, tri0, wood_final)
    trunk_clamp_r = float(cfg.get("trunk_mid_clamp_r", 0.0) or 0.0)
    if trunk_clamp_r > 0.0 and len(wood_pos):
        # Smoothly tuck lower-trunk stubs inward without deleting faces or opening holes.
        z0, z1 = [float(x) for x in cfg.get("trunk_mid_clamp_z", (1.6, 3.65))]
        wood_pos = wood_pos.copy()
        r = np.hypot(wood_pos[:, 0], wood_pos[:, 1])
        band = (wood_pos[:, 2] >= z0) & (wood_pos[:, 2] <= z1) & (r > trunk_clamp_r)
        if band.any():
            # Smooth transition at band ends so no hard step appears
            fade = np.minimum(np.clip((wood_pos[band, 2] - z0) / 0.35, 0.0, 1.0),
                              np.clip((z1 - wood_pos[band, 2]) / 0.35, 0.0, 1.0))
            target_r = r[band] * (1.0 - fade) + trunk_clamp_r * fade
            clamp_scale = target_r / np.maximum(r[band], 1e-6)
            wood_pos[band, 0] *= clamp_scale
            wood_pos[band, 1] *= clamp_scale
    root_flare = float(cfg.get("trunk_root_flare", 0.0) or 0.0)
    if root_flare > 0.0 and len(wood_pos):
        gz = float(cfg.get("expected_z_min", -.65))
        flare_h = 1.85
        t = np.clip((wood_pos[:, 2] - gz) / flare_h, 0.0, 1.0)
        theta = np.arctan2(wood_pos[:, 1], wood_pos[:, 0])
        flutes = 0.62 + 0.38 * np.cos(6.0 * theta + 0.65 * np.sin(3.0 * theta + 0.4))
        scale_xy = 1.0 + root_flare * ((1.0 - t) ** 2.1) * flutes
        wood_pos = wood_pos.copy()
        wood_pos[:, 0] *= scale_xy
        wood_pos[:, 1] *= scale_xy
    wood_weld_pos, wood_weld = _exact_weld(wood_pos, return_positions=True)
    wood_weld_faces = wood_weld[wood_faces].astype(np.uint32)

    canopy_min_z = cfg.get("canopy_min_z")
    if canopy_min_z is not None and leaf.any():
        leaf_centre_z = blender_pos[tri0].mean(axis=1)[:, 2]
        leaf &= leaf_centre_z >= float(canopy_min_z)

    # Drop tiny disconnected Meshy foliage wisps so no isolated pom-pom cards float in sky.
    min_leaf_comp = int(cfg.get("leaf_component_min_tris", 120))
    if len(leaf_counts) and min_leaf_comp > 0:
        keep_leaf = np.zeros(len(leaf_counts), dtype=bool)
        keep_leaf[np.argmax(leaf_counts)] = True
        keep_leaf |= leaf_counts >= min_leaf_comp
        leaf &= (leaf_comp >= 0) & keep_leaf[np.maximum(leaf_comp, 0)]

    leaf_faces0 = tri0[leaf]
    crown_pos = blender_pos
    crown_xy_scale = float(cfg.get("crown_xy_scale", 1.0))
    if crown_xy_scale != 1.0:
        crown_pos = blender_pos.copy()
        crown_pos[:, :2] *= crown_xy_scale
    leaf_pos, leaf_uv, leaf_faces = _cluster_mesh(crown_pos, uv0, leaf_faces0,
                                                  float(cfg.get("leaf_bake_cell_m", .045)))
    cards, leaf_face_cluster, card_stats = _make_cards(
        leaf_pos, leaf_faces, leaf_uv, texture_paths[0], target_cards, int(cfg.get("seed", 9101)),
        orientation, float(cfg.get("expected_z_min", -.65)),
        wood_pos=wood_weld_pos, sprig_aspects=sprig_aspects)
    card_centre = np.array([c["centre"] for c in cards], dtype=np.float32)
    card_u = np.array([c["u"] for c in cards], dtype=np.float32)
    card_v = np.array([c["v"] for c in cards], dtype=np.float32)
    card_normal = np.array([c["normal"] for c in cards], dtype=np.float32)
    card_half = np.array([c["half"] for c in cards], dtype=np.float32)
    card_cluster = np.array([c["cluster"] for c in cards], dtype=np.int32)
    card_outer = np.array([c.get("outer_score", 0.5) for c in cards], dtype=np.float32)
    kind_map = {"outer": 0, "fill": 1, "cap": 2}
    card_kind = np.array([kind_map.get(c.get("kind", "outer"), 0) for c in cards], dtype=np.int32)

    raw_dims = blender_pos.max(axis=0) - blender_pos.min(axis=0)
    stats = {
        "cache_key": cache_key,
        "raw_triangles": int(len(tri0)), "raw_vertices": int(len(pos0)), "welded_vertices": nv,
        "wood_faces": int(wood_final.sum()), "leaf_faces": int(leaf.sum()), "dropped_tiny_wood_faces": int(wood_tiny.sum()),
        "wood_components": int(len(wood_counts)), "wood_largest": [int(x) for x in np.sort(wood_counts)[-12:][::-1]],
        "leaf_components": int(len(leaf_counts)), "leaf_largest": [int(x) for x in np.sort(leaf_counts)[-12:][::-1]],
        "component_rule": "exact-position welded connectivity; wood hue/saturation rule then keep largest and >=500-triangle wood components, wood components <100 triangles dropped as junk, other small brown fragments returned to foliage",
        "hue_rule": "wood iff saturation>.10 and hue<.17 or hue>.92, or saturation<.08; hue sampled at face-centroid UVs in Meshy base colour",
        "scale": scale, "size_m": [float(x) for x in raw_dims], "min_z": float(blender_pos[:, 2].min()),
        "wood_compact_triangles": int(len(wood_faces)), "pruned_wood_faces": pruned_wood_count, "leaf_bake_triangles": int(len(leaf_faces)),
        "card_stats": card_stats, "textures": texture_paths,
        "leaf_albedo_mean": [float(x) for x in face_rgb[leaf].mean(axis=0)] if leaf.any() else [.2, .4, .1],
        "wood_albedo_mean": [float(x) for x in face_rgb[wood_final].mean(axis=0)] if wood_final.any() else [.12, .09, .06],
    }
    np.savez_compressed(
        prep_path,
        wood_pos=wood_pos.astype(np.float32), wood_uv=wood_uv.astype(np.float32), wood_faces=wood_faces.astype(np.uint32),
        wood_weld_pos=wood_weld_pos.astype(np.float32), wood_weld_faces=wood_weld_faces.astype(np.uint32),
        leaf_pos=leaf_pos.astype(np.float32), leaf_uv=leaf_uv.astype(np.float32), leaf_faces=leaf_faces.astype(np.uint32),
        leaf_face_cluster=leaf_face_cluster.astype(np.int32),
        card_centre=card_centre, card_u=card_u, card_v=card_v, card_normal=card_normal,
        card_half=card_half, card_cluster=card_cluster,
        card_crop=np.array([c.get("crop", (0.0, 1.0, 0.0, 1.0)) for c in cards], dtype=np.float32),
        card_sprite=np.array([c["sprite"] for c in cards], dtype=np.int32),
        card_tone=np.array([c["tone"] for c in cards], dtype=np.int32),
        card_outer=card_outer,
        card_kind=card_kind,
    )
    with open(meta_path, "w", encoding="utf-8", newline="\n") as f:
        json.dump(stats, f, indent=2)
        f.write("\n")
    _log("prepare", started, raw_triangles=stats["raw_triangles"], wood_faces=stats["wood_faces"],
         leaf_faces=stats["leaf_faces"], leaf_bake_triangles=stats["leaf_bake_triangles"])
    return np.load(prep_path), stats, cache_dir


def _mesh_object(name, pos, faces, uv=None):
    mesh = bpy.data.meshes.new(name)
    mesh.from_pydata([tuple(map(float, p)) for p in pos], [], [tuple(map(int, f)) for f in faces])
    mesh.update()
    if uv is not None:
        layer = mesh.uv_layers.new(name="UVMap")
        for poly in mesh.polygons:
            for loop in poly.loop_indices:
                raw_uv = uv[mesh.loops[loop].vertex_index]
                layer.data[loop].uv = (float(raw_uv[0]), float(1.0 - raw_uv[1]))
    obj = bpy.data.objects.new(name, mesh)
    bpy.context.scene.collection.objects.link(obj)
    return obj


def _select(objs, active):
    bpy.ops.object.select_all(action="DESELECT")
    for obj in objs:
        obj.select_set(True)
    bpy.context.view_layer.objects.active = active


def _fast_simplify(obj, target):
    try:
        import fast_simplification
    except ImportError as exc:
        raise SystemExit(
            "fast_simplification is required inside Blender's Python for Meshy tree wood reduction; "
            "install it into Blender's user addon modules") from exc
    mesh = obj.data
    pos = np.empty(len(mesh.vertices) * 3, dtype=np.float32)
    mesh.vertices.foreach_get("co", pos)
    pos = pos.reshape(-1, 3).astype(np.float64)
    faces = []
    for poly in mesh.polygons:
        vs = list(poly.vertices)
        for i in range(1, len(vs) - 1):
            faces.append((vs[0], vs[i], vs[i + 1]))
    if not faces:
        return False
    work_pos = pos
    work_faces = np.array(faces, dtype=np.int32)
    out_pos = out_faces = None
    for _ in range(4):
        out_pos, out_faces = fast_simplification.simplify(
            work_pos, work_faces, target_count=int(target), agg=7.0)
        if len(out_faces) <= int(target) * 1.05:
            break
        work_pos = out_pos
        work_faces = np.asarray(out_faces, dtype=np.int32)
    result = bpy.data.meshes.new(mesh.name + "_qem")
    result.from_pydata([tuple(map(float, p)) for p in out_pos], [], [tuple(map(int, f)) for f in out_faces])
    result.update()
    obj.data = result
    if mesh.users == 0:
        bpy.data.meshes.remove(mesh)
    return True


def _weld_mesh_tolerance(obj, distance):
    if distance <= 0:
        return 0
    before = len(obj.data.vertices)
    bm = bmesh.new()
    bm.from_mesh(obj.data)
    bmesh.ops.remove_doubles(bm, verts=bm.verts, dist=float(distance))
    bm.to_mesh(obj.data)
    bm.free()
    obj.data.update()
    return before - len(obj.data.vertices)


def _keep_largest_mesh_component(obj):
    """Delete disconnected loose wood islands after union/remeshing."""
    bm = bmesh.new()
    bm.from_mesh(obj.data)
    bm.faces.ensure_lookup_table()
    pending = set(bm.faces)
    components = []
    while pending:
        todo = [pending.pop()]
        component = []
        while todo:
            face = todo.pop()
            component.append(face)
            for edge in face.edges:
                for other in edge.link_faces:
                    if other in pending:
                        pending.remove(other)
                        todo.append(other)
        components.append(component)
    if len(components) > 1:
        keep = max(components, key=lambda faces: sum(face.calc_area() for face in faces))
        drop = [face for faces in components if faces is not keep for face in faces]
        bmesh.ops.delete(bm, geom=drop, context="FACES")
        bmesh.ops.delete(bm, geom=[v for v in bm.verts if not v.link_faces], context="VERTS")
    bm.to_mesh(obj.data)
    bm.free()
    obj.data.update()
    return len(components)


def _cleanup_low_wood(obj, hole_sides=12):
    """Iteratively prune jagged branch-tip darts, pinched paper-thin twigs, and slivers."""
    bm = bmesh.new()
    bm.from_mesh(obj.data)
    total_deleted = 0
    for _ in range(4):
        bm.normal_update()
        bad = set()
        # Drop pinched paper-thin upper-canopy twig faces (z > 3.6m only, preserving deep
        # lower trunk/root buttress furrows on ancient/oak trunks).
        for edge in bm.edges:
            lf = list(edge.link_faces)
            if len(lf) > 2:
                for f in lf:
                    if f.calc_center_median().z > 3.6 and f.calc_area() < .035:
                        bad.add(f)
            elif len(lf) == 2:
                if lf[0].normal.dot(lf[1].normal) < -.25:
                    for f in lf:
                        if f.calc_center_median().z > 3.6 and f.calc_area() < .045:
                            bad.add(f)
        for face in bm.faces:
            lengths = [edge.calc_length() for edge in face.edges]
            area = max(float(face.calc_area()), 1e-12)
            longest = max(lengths) if lengths else 0.0
            shortest = min(lengths) if lengths else 0.0
            aspect = longest * longest / (2.0 * area) if area else 999.0
            boundary_edges = sum(1 for edge in face.edges if edge.is_boundary)
            upper = face.calc_center_median().z > 3.4
            # Prune ALL upper open-boundary triangular darts and thin slivers; preserve solid lower trunk
            if (area < 1e-6 or aspect > (7.5 if upper else 12.0)
                    or (shortest > 0 and longest / shortest > (7.5 if upper else 11.0) and area < .020)
                    or (boundary_edges >= 2 and (upper or area < .025))):
                bad.add(face)
        if not bad:
            break
        total_deleted += len(bad)
        bmesh.ops.delete(bm, geom=list(bad), context="FACES")
        bmesh.ops.delete(bm, geom=[v for v in bm.verts if not v.link_faces], context="VERTS")
    # Gently relax open boundary rings at branch/canopy cuts so tips are rounded, not spikes
    for _ in range(2):
        bverts = [v for v in bm.verts if v.is_boundary]
        if not bverts:
            break
        bmesh.ops.smooth_vert(bm, verts=bverts, factor=0.5, use_axis_x=True, use_axis_y=True, use_axis_z=True)
    bmesh.ops.remove_doubles(bm, verts=bm.verts, dist=1e-5)
    bm.to_mesh(obj.data)
    bm.free()
    obj.data.update()
    # Drop any detached floating twig darts separated by pruning
    _keep_largest_mesh_component(obj)
    _select([obj], obj)
    bpy.ops.object.mode_set(mode="EDIT")
    bpy.ops.mesh.select_all(action="SELECT")
    bpy.ops.mesh.fill_holes(sides=int(hole_sides))
    bpy.ops.mesh.normals_make_consistent(inside=False)
    bpy.ops.object.mode_set(mode="OBJECT")
    obj.data.update()
    return total_deleted


def _orient_wood_components_outward(obj):
    """Flip disconnected wood components whose area-weighted normals point toward the trunk axis."""
    bm = bmesh.new()
    bm.from_mesh(obj.data)
    bm.faces.ensure_lookup_table()
    bm.edges.ensure_lookup_table()
    adjacency = [set() for _ in bm.faces]
    for edge in bm.edges:
        linked = [face.index for face in edge.link_faces]
        for a in linked:
            for b in linked:
                if a != b:
                    adjacency[a].add(b)
    unseen = {face.index for face in bm.faces}
    flipped = 0
    while unseen:
        seed = unseen.pop()
        component = [seed]
        stack = [seed]
        while stack:
            face_index = stack.pop()
            for other in adjacency[face_index]:
                if other in unseen:
                    unseen.remove(other)
                    component.append(other)
                    stack.append(other)
        signed = 0.0
        weight_total = 0.0
        faces = []
        for face_index in component:
            face = bm.faces[face_index]
            faces.append(face)
            centre = face.calc_center_median()
            radial = Vector((centre.x, centre.y, 0.0))
            if radial.length < 1e-6:
                continue
            weight = max(face.calc_area(), 1e-9)
            signed += face.normal.dot(radial.normalized()) * weight
            weight_total += weight
        if weight_total and signed / weight_total < 0.0:
            bmesh.ops.reverse_faces(bm, faces=faces)
            flipped += len(faces)
    bm.to_mesh(obj.data)
    bm.free()
    obj.data.update()
    return flipped


def _voxel_remesh(obj, voxel_size):
    _select([obj], obj)
    obj.data.remesh_voxel_size = float(voxel_size)
    bpy.ops.object.voxel_remesh()


def _decimate_to(obj, target):
    target = int(target)
    current = vrlib.triangle_count([obj])
    while current > target:
        before = current
        ratio = max(target / max(current, 1), .0005) * .70
        mod = obj.modifiers.new("collapse", "DECIMATE")
        mod.ratio = ratio
        mod.use_collapse_triangulate = True
        _select([obj], obj)
        try:
            bpy.ops.object.modifier_apply(modifier=mod.name)
        except RuntimeError:
            obj.modifiers.remove(mod)
            break
        current = vrlib.triangle_count([obj])
        if current >= before or len(obj.modifiers) == 0 and current > target and ratio <= .001:
            break
        if len(obj.modifiers) == 0 and current > target and before == current:
            break
        if current > target and len(obj.modifiers) == 0 and before - current < 2:
            break
        if current > target and before == current:
            break
        if current <= target or len(obj.modifiers) > 8:
            break
    if vrlib.triangle_count([obj]) > target:
        print("VR_MESHY_TREE wood decimate stopped at " + str(vrlib.triangle_count([obj])), flush=True)


def _load_image(path, name, noncolor=False):
    img = bpy.data.images.load(path, check_existing=True)
    img.name = name
    if noncolor:
        img.colorspace_settings.name = "Non-Color"
    return img


def _meshy_material(name, textures, detail_style=None, ground_z=-.65):
    mat = bpy.data.materials.new(name)
    mat.use_nodes = True
    mat.use_backface_culling = False
    nt = mat.node_tree
    bsdf = nt.nodes["Principled BSDF"]
    base = _load_image(textures[0], name + "_meshy_basecolor")
    base_node = nt.nodes.new("ShaderNodeTexImage")
    base_node.image = base
    color_out = base_node.outputs["Color"]
    rough_out = None
    if len(textures) > 1:
        orm = _load_image(textures[1], name + "_meshy_metrough", noncolor=True)
        tex = nt.nodes.new("ShaderNodeTexImage")
        tex.image = orm
        sep = nt.nodes.new("ShaderNodeSeparateColor")
        nt.links.new(tex.outputs["Color"], sep.inputs["Color"])
        rough_out = sep.outputs["Green"]
    bsdf.inputs["Metallic"].default_value = 0.0
    normal_out = None
    if len(textures) > 2:
        normal_img = _load_image(textures[2], name + "_meshy_normal", noncolor=True)
        tex = nt.nodes.new("ShaderNodeTexImage")
        tex.image = normal_img
        nmap = nt.nodes.new("ShaderNodeNormalMap")
        nt.links.new(tex.outputs["Color"], nmap.inputs["Color"])
        normal_out = nmap.outputs["Normal"]

    if detail_style == "beech":
        # Layer seamless 3D object-space European beech (Fagus sylvatica) bark detail onto
        # the high-res source before Cycles baking: horizontal elephant-skin lenticels &
        # bark wrinkles, subtle pale-sage lichen patches, and mossy damp root-flare contact.
        tcoord = nt.nodes.new("ShaderNodeTexCoord")
        # 1. Fine horizontal lenticel bands
        map_lent = nt.nodes.new("ShaderNodeMapping")
        map_lent.inputs["Scale"].default_value = (1.8, 1.8, 20.0)
        nt.links.new(tcoord.outputs["Object"], map_lent.inputs["Vector"])
        n_lent = nt.nodes.new("ShaderNodeTexNoise")
        n_lent.inputs["Scale"].default_value = 2.4
        n_lent.inputs["Detail"].default_value = 8.0
        n_lent.inputs["Roughness"].default_value = 0.65
        nt.links.new(map_lent.outputs["Vector"], n_lent.inputs["Vector"])
        # 2. Medium elephant-skin bark creases + subtle vertical rain streaks
        map_fold = nt.nodes.new("ShaderNodeMapping")
        map_fold.inputs["Scale"].default_value = (2.2, 2.2, 6.5)
        nt.links.new(tcoord.outputs["Object"], map_fold.inputs["Vector"])
        n_fold = nt.nodes.new("ShaderNodeTexNoise")
        n_fold.inputs["Scale"].default_value = 2.6
        n_fold.inputs["Detail"].default_value = 6.0
        n_fold.inputs["Roughness"].default_value = 0.58
        nt.links.new(map_fold.outputs["Vector"], n_fold.inputs["Vector"])
        # Combine bump height
        m_height = nt.nodes.new("ShaderNodeMath")
        m_height.operation = "MULTIPLY_ADD"
        m_height.inputs[1].default_value = 0.55
        nt.links.new(n_lent.outputs["Fac"], m_height.inputs[0])
        nt.links.new(n_fold.outputs["Fac"], m_height.inputs[2])
        # Darken crevices & lenticel bands into albedo
        ramp_bark = nt.nodes.new("ShaderNodeValToRGB")
        ramp_bark.color_ramp.elements[0].position = 0.42
        ramp_bark.color_ramp.elements[0].color = (0.38, 0.36, 0.33, 1.0)
        ramp_bark.color_ramp.elements[1].position = 1.08
        ramp_bark.color_ramp.elements[1].color = (0.94, 0.92, 0.87, 1.0)
        nt.links.new(m_height.outputs["Value"], ramp_bark.inputs["Fac"])
        mix_grain = nt.nodes.new("ShaderNodeMix")
        mix_grain.data_type = "RGBA"
        mix_grain.blend_type = "MULTIPLY"
        mix_grain.inputs["Factor"].default_value = 0.72
        nt.links.new(color_out, mix_grain.inputs["A"])
        nt.links.new(ramp_bark.outputs["Color"], mix_grain.inputs["B"])
        color_out = mix_grain.outputs["Result"]
        # 3. Subtle pale-sage lichen mottling
        n_lich = nt.nodes.new("ShaderNodeTexNoise")
        n_lich.inputs["Scale"].default_value = 4.6
        n_lich.inputs["Detail"].default_value = 8.0
        n_lich.inputs["Roughness"].default_value = 0.62
        nt.links.new(tcoord.outputs["Object"], n_lich.inputs["Vector"])
        ramp_lich = nt.nodes.new("ShaderNodeValToRGB")
        ramp_lich.color_ramp.elements[0].position = 0.58
        ramp_lich.color_ramp.elements[0].color = (0.0, 0.0, 0.0, 1.0)
        ramp_lich.color_ramp.elements[1].position = 0.74
        ramp_lich.color_ramp.elements[1].color = (0.26, 0.26, 0.26, 1.0)
        nt.links.new(n_lich.outputs["Fac"], ramp_lich.inputs["Fac"])
        mix_lich = nt.nodes.new("ShaderNodeMix")
        mix_lich.data_type = "RGBA"
        mix_lich.inputs["B"].default_value = (0.34, 0.37, 0.29, 1.0)
        nt.links.new(ramp_lich.outputs["Color"], mix_lich.inputs["Factor"])
        nt.links.new(color_out, mix_lich.inputs["A"])
        color_out = mix_lich.outputs["Result"]
        # 4. Mossy damp root flare base near ground_z
        sep_z = nt.nodes.new("ShaderNodeSeparateXYZ")
        nt.links.new(tcoord.outputs["Object"], sep_z.inputs["Vector"])
        map_z = nt.nodes.new("ShaderNodeMapRange")
        map_z.clamp = True
        map_z.inputs["From Min"].default_value = float(ground_z) + 0.15
        map_z.inputs["From Max"].default_value = float(ground_z) + 1.55
        map_z.inputs["To Min"].default_value = 0.78
        map_z.inputs["To Max"].default_value = 0.0
        nt.links.new(sep_z.outputs["Z"], map_z.inputs["Value"])
        moss_mul = nt.nodes.new("ShaderNodeMath")
        moss_mul.operation = "MULTIPLY"
        nt.links.new(map_z.outputs["Result"], moss_mul.inputs[0])
        nt.links.new(n_lich.outputs["Fac"], moss_mul.inputs[1])
        mix_moss = nt.nodes.new("ShaderNodeMix")
        mix_moss.data_type = "RGBA"
        mix_moss.inputs["B"].default_value = (0.09, 0.12, 0.05, 1.0)
        nt.links.new(moss_mul.outputs["Value"], mix_moss.inputs["Factor"])
        nt.links.new(color_out, mix_moss.inputs["A"])
        color_out = mix_moss.outputs["Result"]
        # 5. Bump normal relief for horizontal lenticels + folds
        bump = nt.nodes.new("ShaderNodeBump")
        bump.inputs["Strength"].default_value = 0.72
        bump.inputs["Distance"].default_value = 0.025
        nt.links.new(m_height.outputs["Value"], bump.inputs["Height"])
        if normal_out is not None:
            nt.links.new(normal_out, bump.inputs["Normal"])
        normal_out = bump.outputs["Normal"]
        # Matte weathered bark roughness (0.82..0.96)
        r_map = nt.nodes.new("ShaderNodeMapRange")
        r_map.clamp = True
        r_map.inputs["From Min"].default_value = 0.35
        r_map.inputs["From Max"].default_value = 1.15
        r_map.inputs["To Min"].default_value = 0.96
        r_map.inputs["To Max"].default_value = 0.80
        nt.links.new(m_height.outputs["Value"], r_map.inputs["Value"])
        rough_out = r_map.outputs["Result"]

    nt.links.new(color_out, bsdf.inputs["Base Color"])
    if rough_out is not None:
        nt.links.new(rough_out, bsdf.inputs["Roughness"])
    if normal_out is not None:
        nt.links.new(normal_out, bsdf.inputs["Normal"])
    return mat


def _image_pixels(img):
    px = np.empty(len(img.pixels), dtype=np.float32)
    img.pixels.foreach_get(px)
    return px.reshape(img.size[1], img.size[0], 4)


def _set_image_pixels(img, px):
    img.pixels.foreach_set(px.astype(np.float32).ravel())
    img.pack()


def _grade_pixels(img, target_hex, strength):
    px = _image_pixels(img)
    h = target_hex.lstrip("#")
    srgb_target = np.array([int(h[i:i + 2], 16) / 255 for i in (0, 2, 4)], dtype=np.float32)
    target = np.where(srgb_target <= .04045, srgb_target / 12.92, ((srgb_target + .055) / 1.055) ** 2.4)
    tgt = vrmeshy._rgb_to_hsv(target.reshape(1, 1, 3))[0, 0]
    rgb = px[..., :3]
    mask = px[..., 3] > .5
    if not mask.any():
        mask[...] = True
    hsv = vrmeshy._rgb_to_hsv(rgb)
    sample = hsv[mask]
    mean_hue = math.atan2(np.sin(sample[:, 0] * 2 * math.pi).mean(),
                          np.cos(sample[:, 0] * 2 * math.pi).mean()) / (2 * math.pi) % 1.0
    med_s, med_v = np.median(sample[:, 1]), np.median(sample[:, 2])
    dh = ((tgt[0] - mean_hue + .5) % 1.0) - .5
    hsv[..., 0] = (hsv[..., 0] + dh * strength) % 1.0
    hsv[..., 1] = np.clip(hsv[..., 1] + (tgt[1] - med_s) * strength, 0, 1)
    hsv[..., 2] = np.clip(hsv[..., 2] + (tgt[2] - med_v) * strength, 0, 1)
    px[..., :3] = vrmeshy._hsv_to_rgb(hsv)
    _set_image_pixels(img, px)


def _linear_rgb_to_hex(rgb):
    rgb = np.clip(np.asarray(rgb, dtype=np.float32), 0.0, 1.0)
    srgb = np.where(rgb <= .0031308, rgb * 12.92, 1.055 * np.power(rgb, 1 / 2.4) - .055)
    return "#" + "".join(f"{int(round(c * 255)):02X}" for c in srgb[:3])


def _occlusion_group():
    group = bpy.data.node_groups.get("glTF Material Output")
    if group is None:
        group = bpy.data.node_groups.new("glTF Material Output", "ShaderNodeTree")
    if not any(socket.name == "Occlusion" for socket in group.interface.items_tree):
        group.interface.new_socket("Occlusion", in_out="INPUT", socket_type="NodeSocketFloat")
    return group


def _inpaint_image_rgb(rgb, valid, passes=24, fallback=None):
    """Fill missed/black bake texels from valid local neighbors instead of flat mean patches."""
    out = rgb.copy()
    known = valid.copy()
    if not known.any():
        if fallback is not None:
            out[...] = fallback
        return out
    for _ in range(passes):
        if known.all():
            break
        acc = np.zeros_like(out)
        cnt = np.zeros(known.shape, dtype=np.float32)
        for dy, dx in ((1, 0), (-1, 0), (0, 1), (0, -1), (1, 1), (1, -1), (-1, 1), (-1, -1)):
            sh_rgb = np.roll(np.roll(out, dy, 0), dx, 1)
            sh_known = np.roll(np.roll(known, dy, 0), dx, 1)
            acc += sh_rgb * sh_known[..., None]
            cnt += sh_known
        fill = (~known) & (cnt > 0)
        if not fill.any():
            break
        out[fill] = acc[fill] / cnt[fill, None]
        known |= fill
    if not known.all():
        fill_val = fallback if fallback is not None else out[known].mean(axis=0)
        out[~known] = fill_val
    return out


def _bake_wood(asset_id, high, low, texture_size, bark_target, bark_strength, bark_translucency, fill_black=False, fill_threshold=.02, extrusion=.09):
    scene = bpy.context.scene
    scene.cycles.samples = 32
    for poly in low.data.polygons:
        poly.use_smooth = True
    _select([low], low)
    bpy.ops.object.mode_set(mode="EDIT")
    bpy.ops.mesh.select_all(action="SELECT")
    bpy.ops.uv.smart_project(angle_limit=math.radians(66), island_margin=.003)
    bpy.ops.object.mode_set(mode="OBJECT")
    images = {}
    bake_mat = bpy.data.materials.new(asset_id + "_wood_bake")
    bake_mat.use_nodes = True
    low.data.materials.clear()
    low.data.materials.append(bake_mat)
    for poly in low.data.polygons:
        poly.material_index = 0
    extrusion = float(extrusion)
    base_valid_mask = [None]

    def bake(name, bake_type, colorspace, **kw):
        img = bpy.data.images.new(f"{asset_id}_bark_{name}", texture_size, texture_size, alpha=False)
        img.colorspace_settings.name = colorspace
        node = bake_mat.node_tree.nodes.new("ShaderNodeTexImage")
        node.image = img
        bake_mat.node_tree.nodes.active = node
        _select([high, low], low)
        bpy.ops.object.bake(type=bake_type, use_selected_to_active=True, cage_extrusion=extrusion,
                            max_ray_distance=extrusion * 3.2, margin=12, **kw)
        bake_mat.node_tree.nodes.remove(node)
        if name == "basecolor":
            px = _image_pixels(img)
            lum = px[..., :3].max(axis=-1)
            valid = lum > float(fill_threshold if fill_black else .005)
            base_valid_mask[0] = valid
            if fill_black and valid.any() and not valid.all():
                px[..., :3] = _inpaint_image_rgb(px[..., :3], valid, passes=28)
                _set_image_pixels(img, px)
            else:
                img.pack()
        elif name == "normal":
            px = _image_pixels(img)
            # Tangent-space normal misses/backface hits produce dark/inverted normals (z <= 0.52)
            # that shade polygons pitch-black at forks. Inpaint them from valid local normals.
            n_valid = (px[..., 2] > .55) & (np.abs(px[..., 0] - .5) + np.abs(px[..., 1] - .5) + np.abs(px[..., 2] - .5) > .02)
            if base_valid_mask[0] is not None and fill_black:
                n_valid &= base_valid_mask[0]
            if n_valid.any() and not n_valid.all():
                fixed = _inpaint_image_rgb(px[..., :3], n_valid, passes=20, fallback=np.array([.5, .5, 1.0], dtype=np.float32))
                # Renormalize tangent normal vector
                v = fixed * 2.0 - 1.0
                v[..., 2] = np.maximum(v[..., 2], .15)
                v /= np.maximum(np.linalg.norm(v, axis=-1, keepdims=True), 1e-6)
                px[..., :3] = v * .5 + .5
                _set_image_pixels(img, px)
            else:
                img.pack()
        elif name == "roughness":
            px = _image_pixels(img)
            if base_valid_mask[0] is not None and fill_black and base_valid_mask[0].any() and not base_valid_mask[0].all():
                px[..., :3] = _inpaint_image_rgb(px[..., :3], base_valid_mask[0], passes=20, fallback=np.array([.85, .85, .85], dtype=np.float32))
            px[..., :3] = np.maximum(px[..., :3], .72)
            _set_image_pixels(img, px)
        elif name == "occlusion":
            px = _image_pixels(img)
            if base_valid_mask[0] is not None and fill_black and base_valid_mask[0].any() and not base_valid_mask[0].all():
                px[..., :3] = _inpaint_image_rgb(px[..., :3], base_valid_mask[0], passes=20, fallback=np.array([.85, .85, .85], dtype=np.float32))
            # Deep-contact darkening is useful, but exported glTF multiplies it into an
            # already dark bark albedo.  Keep occlusion moderate instead of blackening crevices.
            px[..., :3] = .62 + px[..., :3] * .38
            _set_image_pixels(img, px)
        else:
            img.pack()
        images[name] = img

    bake("basecolor", "DIFFUSE", "sRGB", pass_filter={"COLOR"})
    bake("normal", "NORMAL", "Non-Color")
    bake("roughness", "ROUGHNESS", "Non-Color")
    scene.cycles.samples = 64
    bake("occlusion", "AO", "Non-Color")
    _grade_pixels(images["basecolor"], bark_target, bark_strength)

    mat = bpy.data.materials.new(asset_id + "_bark")
    mat.use_nodes = True
    mat.use_backface_culling = False
    nt = mat.node_tree
    bsdf = nt.nodes["Principled BSDF"]
    bsdf.inputs["Metallic"].default_value = 0.0

    def tex(name):
        node = nt.nodes.new("ShaderNodeTexImage")
        node.image = images[name]
        return node

    base_node = tex("basecolor")
    nt.links.new(base_node.outputs["Color"], bsdf.inputs["Base Color"])
    nt.links.new(tex("roughness").outputs["Color"], bsdf.inputs["Roughness"])
    nmap = nt.nodes.new("ShaderNodeNormalMap")
    nt.links.new(tex("normal").outputs["Color"], nmap.inputs["Color"])
    nt.links.new(nmap.outputs["Normal"], bsdf.inputs["Normal"])
    nt.links.new(base_node.outputs["Color"], bsdf.inputs["Emission Color"])
    bsdf.inputs["Emission Strength"].default_value = float(bark_translucency)
    occ = nt.nodes.new("ShaderNodeGroup")
    occ.node_tree = _occlusion_group()
    nt.links.new(tex("occlusion").outputs["Color"], occ.inputs["Occlusion"])
    low.data.materials.clear()
    low.data.materials.append(mat)
    return low, images


def _apply_wood_finish_overrides(obj, cfg):
    if bool(cfg.get("wood_radial_normals", False)):
        mesh = obj.data
        normals = []
        for vertex in mesh.vertices:
            radial = np.array([vertex.co.x, vertex.co.y, 0.0], dtype=np.float32)
            length = float(np.linalg.norm(radial))
            if length < 1e-6:
                normal = np.array([0.0, 0.0, 1.0 if vertex.co.z >= 0 else -1.0], dtype=np.float32)
            else:
                normal = radial / length
            normals.append(tuple(map(float, normal)))
        mesh.normals_split_custom_set_from_vertices(normals)
    strength = cfg.get("bark_normal_strength")
    translucency = cfg.get("bark_translucency")
    for material in obj.data.materials:
        if not material or not material.node_tree:
            continue
        for node in material.node_tree.nodes:
            if strength is not None and node.type == "NORMAL_MAP":
                node.inputs["Strength"].default_value = float(strength)
            if translucency is not None and node.type == "BSDF_PRINCIPLED":
                node.inputs["Emission Strength"].default_value = float(translucency)


def _card_corners(card):
    c, u, v, half = card["centre"], card["u"], card["v"], card["half"]
    return [c - u * half[0] - v * half[1], c + u * half[0] - v * half[1],
            c + u * half[0] + v * half[1], c - u * half[0] + v * half[1]]


def _foliage_material(asset_id, atlas, normal, alpha_cutoff, translucency):
    mat = bpy.data.materials.new(asset_id + "_foliage")
    mat.use_nodes = True
    mat.use_backface_culling = False
    mat["vrmat_name"] = "foliage_leaf"
    if hasattr(mat, "blend_method"):
        mat.blend_method = "HASHED"
    if hasattr(mat, "alpha_threshold"):
        mat.alpha_threshold = alpha_cutoff
    nt = mat.node_tree
    bsdf = nt.nodes["Principled BSDF"]
    bsdf.inputs["Metallic"].default_value = 0.0
    # Natural satin leaf cuticle rather than chalky 0.94 cardboard.
    bsdf.inputs["Roughness"].default_value = .68
    if "Specular IOR Level" in bsdf.inputs:
        bsdf.inputs["Specular IOR Level"].default_value = .22
    elif "Specular" in bsdf.inputs:
        bsdf.inputs["Specular"].default_value = .22
    tex = nt.nodes.new("ShaderNodeTexImage")
    tex.image = atlas
    # Multiply base colour by vertex colour ("Col": RGB crown-depth AO, A=1.0) so Blender
    # glTF exports COLOR_0 cleanly alongside baseColorTexture for runtime AO/SSS/wind.
    vc = nt.nodes.new("ShaderNodeVertexColor")
    vc.layer_name = "Col"
    mix_ao = nt.nodes.new("ShaderNodeMix")
    mix_ao.data_type = "RGBA"
    mix_ao.blend_type = "MULTIPLY"
    mix_ao.inputs["Factor"].default_value = 1.0
    nt.links.new(tex.outputs["Color"], mix_ao.inputs["A"])
    nt.links.new(vc.outputs["Color"], mix_ao.inputs["B"])
    nt.links.new(mix_ao.outputs["Result"], bsdf.inputs["Base Color"])
    nt.links.new(tex.outputs["Color"], bsdf.inputs["Emission Color"])
    bsdf.inputs["Emission Strength"].default_value = float(translucency)
    clip = nt.nodes.new("ShaderNodeMath")
    clip.operation = "GREATER_THAN"
    clip.inputs[1].default_value = float(alpha_cutoff)
    nt.links.new(tex.outputs["Alpha"], clip.inputs[0])
    nt.links.new(clip.outputs[0], bsdf.inputs["Alpha"])
    ntex = nt.nodes.new("ShaderNodeTexImage")
    ntex.image = normal
    nmap = nt.nodes.new("ShaderNodeNormalMap")
    nmap.inputs["Strength"].default_value = 0.85
    nt.links.new(ntex.outputs["Color"], nmap.inputs["Color"])
    nt.links.new(nmap.outputs["Normal"], bsdf.inputs["Normal"])
    return mat


def _append_cached_objects(path, names):
    with bpy.data.libraries.load(path, link=False) as (data_from, data_to):
        data_to.objects = [name for name in names if name in data_from.objects]
    objs = []
    for obj in data_to.objects:
        if obj is not None:
            bpy.context.scene.collection.objects.link(obj)
            objs.append(obj)
    return objs


def build_tree(cfg):
    started = time.time()
    vrlib.use_cycles_cpu(bpy.context.scene, 24)
    asset_dir = cfg.get("asset_dir") or os.path.dirname(os.path.abspath(__file__))
    asset_id = cfg["asset_id"]
    prepacked = _sync_prepacked_atlas(asset_dir, cfg)
    atlas_meta = prepacked[2] if prepacked is not None else None
    if prepacked is None:
        _sync_leaf_sprites(asset_dir, cfg)
    data, stats, cache_dir = _prepare(asset_dir, cfg, started, atlas_meta=atlas_meta)
    meshy_meta_path = os.path.join(asset_dir, "meshy.json")
    with open(meshy_meta_path, encoding="utf-8") as f:
        lineage = json.load(f)
    export_meta = dict(lineage.get("export") or {})
    if "lod_colour_shade" in cfg:
        export_meta["lod_colour_shade"] = cfg.get("lod_colour_shade")
    if "lod_planes" in cfg:
        export_meta["lod_planes"] = int(cfg["lod_planes"])
    if "lod_vertical_planes" in cfg:
        export_meta["lod_vertical_planes"] = bool(cfg["lod_vertical_planes"])
    if export_meta and lineage.get("export") != export_meta:
        lineage["export"] = export_meta
        with open(meshy_meta_path, "w", encoding="utf-8", newline="\n") as f:
            json.dump(lineage, f, indent=2)
            f.write("\n")
    textures = stats["textures"]
    atlas_size = int(cfg.get("atlas_size", 2048))
    cache_blend = os.path.join(cache_dir, "wood_leaf_cache.blend")
    cache_stamp = os.path.join(cache_dir, "wood_leaf_cache.json")
    wood_target = int(cfg.get("wood_triangles", 3400))
    bark_target = cfg.get("bark_target", "meshy")
    if bark_target in (None, "", "meshy", "raw"):
        bark_target = _linear_rgb_to_hex(stats.get("wood_albedo_mean", [.12, .09, .06]))
    # Wood baking only depends on the wood-affecting prep fields, not leaf card layout.
    wood_prep_key = {k: v for k, v in stats["cache_key"].items()
                     if k not in ("cards", "card_version", "leaf_cell", "leaf_component_min_tris", "sprig_aspects")}
    # Keep wood cache compatible with v13 wood bakes since wood geometry is unchanged.
    wood_prep_key["version"] = 13
    cache_wanted = {"wood_target": wood_target, "texture_size": int(cfg.get("texture_size", 2048)),
                    "bark_target": bark_target,
                    "bark_strength": float(cfg.get("bark_strength", .18)),
                    "bark_detail_style": cfg.get("bark_detail_style"),
                    "fill_holes": bool(cfg.get("wood_fill_holes", True)),
                    "fill_hole_sides": int(cfg.get("wood_fill_hole_max_sides", 12)),
                    "voxel_m": float(cfg.get("wood_voxel_m", 0.0) or 0.0),
                    "wood_cleanup_version": 9,
                    "weld_tolerance": float(cfg.get("wood_weld_tolerance", .008) or 0.0),
                    "fill_black": bool(cfg.get("bark_fill_black", False)),
                    "fill_threshold": float(cfg.get("bark_fill_threshold", .02)),
                    "bark_bake_extrusion": float(cfg.get("bark_bake_extrusion", .09)),
                    "prep": wood_prep_key, "version": 13}
    if not cache_wanted.get("bark_detail_style"):
        cache_wanted.pop("bark_detail_style", None)

    if not cache_wanted.get("fill_black"):
        cache_wanted.pop("fill_black", None)
        cache_wanted.pop("fill_threshold", None)
    elif abs(float(cache_wanted.get("fill_threshold", .02)) - .02) < 1e-9:
        cache_wanted.pop("fill_threshold", None)

    wood_low = None
    if os.path.isfile(cache_blend) and os.path.isfile(cache_stamp):
        try:
            with open(cache_stamp, encoding="utf-8") as f:
                cached = json.load(f)
            if cached == cache_wanted:
                objs = _append_cached_objects(cache_blend, [asset_id + "_wood_low"])
                for obj in objs:
                    if obj.name.endswith("_wood_low"):
                        wood_low = obj
        except (OSError, ValueError, RuntimeError) as exc:
            print("VR_MESHY_TREE cache append failed; rebuilding: " + str(exc), flush=True)

    if wood_low is None:
        wood_high = _mesh_object(asset_id + "_wood_high", data["wood_pos"], data["wood_faces"], data["wood_uv"])
        wood_high.data.materials.append(_meshy_material(
            asset_id + "_meshy_wood_source", textures,
            detail_style=cfg.get("bark_detail_style"),
            ground_z=float(cfg.get("expected_z_min", -.65))))
        wood_low = _mesh_object(asset_id + "_wood_low", data["wood_weld_pos"], data["wood_weld_faces"])
        welded_close = _weld_mesh_tolerance(wood_low, float(cfg.get("wood_weld_tolerance", .008) or 0.0))
        components_before = _keep_largest_mesh_component(wood_low)
        _log("wood meshes", started, high=vrlib.triangle_count([wood_high]), components=components_before,
             connected=vrlib.triangle_count([wood_low]), close_welded=welded_close)
        # OpenVDB voxel remeshing destroys the thin interwoven Meshy bark surface;
        # simplify the welded original directly instead. Fill what holes Blender can
        # close first, then let QEM preserve the trunk/limb silhouette.
        _select([wood_low], wood_low)
        bpy.ops.object.mode_set(mode="EDIT")
        bpy.ops.mesh.select_all(action="SELECT")
        voxel_m = float(cfg.get("wood_voxel_m", 0.0) or 0.0)
        if bool(cfg.get("wood_fill_holes", True)):
            # Voxel union needs closed input shells; cap even large open backs in that
            # disposable path.  Without voxel union, keep the conservative small-hole cap
            # because large fan fills themselves read as shards.
            sides = 0 if voxel_m > 0.0 else int(cfg.get("wood_fill_hole_max_sides", 12))
            bpy.ops.mesh.fill_holes(sides=sides)
        bpy.ops.mesh.normals_make_consistent(inside=False)
        bpy.ops.object.mode_set(mode="OBJECT")
        _log("wood repair", started, repaired=vrlib.triangle_count([wood_low]))
        voxel_m = float(cfg.get("wood_voxel_m", 0.0) or 0.0)
        if voxel_m > 0.0:
            # Meshy wood is a set of interpenetrating/open bark shells.  A fine narrow-band
            # voxel union is deliberately used here (unlike the old coarse 8 cm remesh):
            # it merges touching fork/limb shells into one manifold scaffold and drops
            # sub-voxel flakes rather than carrying them into QEM as floating shards.
            _voxel_remesh(wood_low, voxel_m)
            components = _keep_largest_mesh_component(wood_low)
            _log("wood voxel union", started, triangles=vrlib.triangle_count([wood_low]), components=components)
        _fast_simplify(wood_low, wood_target)
        slivers = _cleanup_low_wood(wood_low, int(cfg.get("wood_fill_hole_max_sides", 12)))
        if slivers:
            _log("wood sliver cleanup", started, deleted=slivers)
        orient_flipped = _orient_wood_components_outward(wood_low)
        wood_low.name = asset_id + "_wood_low"
        wood_low, wood_images = _bake_wood(asset_id, wood_high, wood_low, int(cfg.get("texture_size", 2048)),
                                           bark_target, float(cfg.get("bark_strength", .18)),
                                           float(cfg.get("bark_translucency", .088)), bool(cfg.get("bark_fill_black", False)),
                                           float(cfg.get("bark_fill_threshold", .02)),
                                           float(cfg.get("bark_bake_extrusion", .09)))
        bpy.data.objects.remove(wood_high, do_unlink=True)
        bpy.ops.wm.save_as_mainfile(filepath=cache_blend, compress=True)
        with open(cache_stamp, "w", encoding="utf-8", newline="\n") as f:
            json.dump(cache_wanted, f, indent=2)
            f.write("\n")
        _log("wood bake", started, low=vrlib.triangle_count([wood_low]))
    else:
        _log("cache hit", started, low=vrlib.triangle_count([wood_low]))

    cached_orient_flipped = _orient_wood_components_outward(wood_low)
    if cached_orient_flipped:
        _log("wood orient", started, flipped=cached_orient_flipped)

    debug_atlas_path = cfg.get("debug_atlas_path")
    if not debug_atlas_path and os.environ.get("VR_MESHY_DEBUG_ATLAS_DIR"):
        debug_atlas_path = os.path.join(os.environ["VR_MESHY_DEBUG_ATLAS_DIR"], asset_id, "atlas.png")
    cards = _cards_from_arrays(data)
    if prepacked is not None:
        albedo_path, normal_path, atlas_meta = prepacked
        atlas, normal = _load_prepacked_atlas(asset_id, albedo_path, normal_path, cfg)
        alpha_cutoff = float(cfg.get("alpha_cutoff", atlas_meta.get("alpha_cutoff", .36)))
    else:
        atlas, normal = _sprite_atlas(asset_id, lineage, stats.get("leaf_albedo_mean", [.2, .4, .1]), atlas_size,
                                      debug_atlas_path, cfg.get("foliage_target", "#696F44"), float(cfg.get("foliage_strength", .16)),
                                      float(cfg.get("sprite_ratio_max", 1.28)))
        alpha_cutoff = float(cfg.get("alpha_cutoff", .34))
    foliage = _foliage_material(asset_id, atlas, normal, alpha_cutoff,
                                float(cfg.get("foliage_translucency", .14)))
    card_obj = _final_card_mesh(asset_id, cards, None, foliage, atlas_meta=atlas_meta,
                                orientation=cfg.get("orientation", "outward"))
    _apply_wood_finish_overrides(wood_low, cfg)

    vrlib.link_to_source(wood_low)
    vrlib.link_to_source(card_obj)
    result = {
        "wood_triangles": vrlib.triangle_count([wood_low]),
        "card_triangles": vrlib.triangle_count([card_obj]), "cards": len(cards),
        "layout": stats["card_stats"], "prepare": stats,
        "bark_target": bark_target,
        "seconds": round(time.time() - started, 2),
    }
    print("VR_MESHY_TREE_RESULT " + json.dumps(result, sort_keys=True), flush=True)
    return result


# Round-2 crown: curved botanical sprig cards with bough dome normals and COLOR_0 crown AO.
def _make_cards(leaf_pos, leaf_faces, leaf_uv, texture_path, target_cards, seed, orientation="outward", ground_z=-.65,
                wood_pos=None, sprig_aspects=None):
    rng = np.random.default_rng(seed)
    centroids = leaf_pos[leaf_faces].mean(axis=1).astype(np.float64)
    pa = leaf_pos[leaf_faces[:, 0]].astype(np.float64)
    pb = leaf_pos[leaf_faces[:, 1]].astype(np.float64)
    pc = leaf_pos[leaf_faces[:, 2]].astype(np.float64)
    areas = np.linalg.norm(np.cross(pb - pa, pc - pa), axis=1) * .5 + 1e-8

    img = bpy.data.images.load(texture_path, check_existing=True)
    small = img.copy(); small.name = img.name + "_cardtone1024"; small.scale(1024, 1024)
    px = np.empty(len(small.pixels), dtype=np.float32); small.pixels.foreach_get(px)
    tex = px.reshape(1024, 1024, 4)[..., :3]
    bpy.data.images.remove(small)
    cuv = leaf_uv[leaf_faces].mean(axis=1)
    x = np.clip((cuv[:, 0] * 1023).astype(np.int32), 0, 1023)
    y = np.clip(((1.0 - cuv[:, 1]) * 1023).astype(np.int32), 0, 1023)
    rgb = tex[y, x]
    luminance = (rgb * np.array([.2126, .7152, .0722])).sum(axis=1)

    crown_centre = np.array([0.0, 0.0, float(np.median(centroids[:, 2]))])
    half_ext = np.maximum((centroids.max(axis=0) - centroids.min(axis=0)) * .5, 1e-3)
    radial = np.linalg.norm((centroids - crown_centre) / half_ext, axis=1)
    outer = np.clip((radial - .44) / .56, 0.0, 1.0)
    depth = 1.0 - outer
    cell = .55
    keys = np.floor(centroids / cell).astype(np.int32)
    _, inv = np.unique(keys, axis=0, return_inverse=True)
    density = np.zeros(int(inv.max()) + 1, dtype=np.float64)
    np.add.at(density, inv, areas)
    face_density = density[inv] / max(float(density.max()), 1e-8)
    dense = face_density >= float(np.quantile(face_density, .32))

    # Build a support occupancy set from dense interior foliage + wood branch scaffold so
    # isolated floating outlier wisps can never spawn detached sky pom-poms.
    support_cell = .58
    support_cells = set()
    dense_pts = centroids[face_density >= float(np.quantile(face_density, .28))]
    if len(dense_pts):
        for k in np.unique(np.floor(dense_pts / support_cell).astype(np.int32), axis=0):
            support_cells.add((int(k[0]), int(k[1]), int(k[2])))
    if wood_pos is not None and len(wood_pos):
        wp = np.asarray(wood_pos, dtype=np.float64)
        for k in np.unique(np.floor(wp / support_cell).astype(np.int32), axis=0):
            support_cells.add((int(k[0]), int(k[1]), int(k[2])))

    def has_support(pt):
        if not support_cells:
            return True
        kx, ky, kz = (int(v) for v in np.floor(pt / support_cell).astype(np.int32))
        for dx in (-1, 0, 1):
            for dy in (-1, 0, 1):
                for dz in (-1, 0, 1):
                    if (kx + dx, ky + dy, kz + dz) in support_cells:
                        return True
        return False

    xy_cell = .72
    xy_keys = np.floor(centroids[:, :2] / xy_cell).astype(np.int32)
    _, xy_inv = np.unique(xy_keys, axis=0, return_inverse=True)
    xy_density = np.zeros(int(xy_inv.max()) + 1, dtype=np.float64)
    np.add.at(xy_density, xy_inv, areas)
    face_xy_density = xy_density[xy_inv] / max(float(xy_density.max()), 1e-8)
    cascade_xy_min = float(np.quantile(face_xy_density, .20))
    xy_max_z = np.full_like(xy_density, -1e9, dtype=np.float64)
    np.maximum.at(xy_max_z, xy_inv, centroids[:, 2])
    face_dome_gap = np.maximum(xy_max_z[xy_inv] - centroids[:, 2], 0.0)

    def weighted_order(weights, count):
        weights = np.maximum(weights.astype(np.float64), 0.0)
        total_w = float(weights.sum())
        if total_w <= 1e-12:
            weights = np.ones(len(weights), dtype=np.float64) / max(len(weights), 1)
        else:
            weights /= total_w
        return rng.choice(len(weights), size=count, replace=True, p=weights)

    total = int(target_cards)
    if orientation == "cascade":
        cap_count = int(round(total * .15))
        filler_count = int(round(total * .05))
        outer_count = total - cap_count - filler_count
    else:
        cap_count = 0
        filler_count = int(round(total * .14))
        outer_count = total - filler_count

    candidates = []
    outer_weights = areas * (.01 + outer ** (3.8 if orientation == "cascade" else 2.9)) * (.22 + face_density ** 1.15)
    if orientation == "cascade":
        outer_weights *= .08 + face_density ** 1.8
        outer_weights *= .18 + np.exp(-face_dome_gap / 1.15)
        cap_z_cut = float(np.quantile(centroids[:, 2], .68))
        cap_weights = areas * np.exp(-face_dome_gap / .45) * (centroids[:, 2] >= cap_z_cut).astype(np.float64) * (.20 + face_density)
        candidates.extend(("cap", int(i)) for i in weighted_order(cap_weights, max(cap_count * 8, 64)))
    candidates.extend(("outer", int(i)) for i in weighted_order(outer_weights, outer_count * 8))
    candidates.extend(("fill", int(i)) for i in weighted_order(areas * (.20 + depth) * dense, max(filler_count * 8, 64)))
    grid = {}; chosen = []; cellsize = .42

    def near(c, spacing):
        key = tuple(np.floor(c / cellsize).astype(int))
        for dx in (-1, 0, 1):
            for dy in (-1, 0, 1):
                for dz in (-1, 0, 1):
                    for j in grid.get((key[0] + dx, key[1] + dy, key[2] + dz), ()):
                        if np.sum((c - chosen[j][0]) ** 2) < spacing * spacing:
                            return True
        return False

    occ_cell = .28
    occ_origin = centroids.min(axis=0)
    occ_key = np.floor((centroids - occ_origin) / occ_cell).astype(np.int32)
    occ_dims = occ_key.max(axis=0) + 2
    occ = np.zeros(tuple(occ_dims), dtype=np.float32)
    np.add.at(occ, (occ_key[:, 0], occ_key[:, 1], occ_key[:, 2]), areas)
    occ_thresh = max(float(np.quantile(occ[occ > 0], .35)) * .35, 1e-6) if (occ > 0).any() else 1e-6
    clearance_cache = {}

    def shell_clearance(fi):
        fi = int(fi)
        if fi in clearance_cache:
            return clearance_cache[fi]
        c = centroids[fi]
        direction = c - crown_centre
        horizontal = np.array([direction[0], direction[1], 0.0])
        if np.linalg.norm(horizontal) > 1e-6:
            direction = .55 * direction / max(np.linalg.norm(direction), 1e-6) + .45 * horizontal / np.linalg.norm(horizontal)
        if np.linalg.norm(direction) < 1e-6:
            direction = np.array([1.0, 0.0, 0.0])
        direction /= np.linalg.norm(direction)
        clearance = 1.2
        for step in range(2, 7):
            pnt = c + direction * (step * occ_cell)
            key = np.floor((pnt - occ_origin) / occ_cell).astype(np.int32)
            if np.any(key < 0) or np.any(key >= occ_dims):
                break
            if occ[tuple(key)] > occ_thresh:
                clearance = step * occ_cell
                break
        clearance_cache[fi] = clearance
        return clearance

    def put(kind, fi, enforce=True, require_shell=True):
        if orientation == "cascade" and kind != "cap" and centroids[fi][2] < float(ground_z) + 1.55:
            return False
        if orientation == "cascade" and centroids[fi][2] < 4.3 and np.linalg.norm(centroids[fi][:2]) < .55:
            return False
        if kind == "outer" and face_density[fi] < (.14 if orientation == "cascade" else .16):
            return False
        if orientation == "cascade" and kind == "outer" and face_xy_density[fi] < cascade_xy_min:
            return False
        if kind == "outer" and require_shell and orientation != "cascade" and shell_clearance(fi) < .30:
            return False
        c = centroids[fi].copy()
        if enforce and kind == "outer" and not has_support(c):
            return False
        if kind == "fill":
            size = float(rng.uniform(.95, 1.25))
            spacing = .48 if orientation == "cascade" else .42
        elif kind == "cap":
            size = float(rng.uniform(.78, 1.12))
            spacing = .44
        else:
            if orientation == "cascade":
                size = float(rng.uniform(.52, .76))
                spacing = .46 + size * .20
            else:
                # Calibrated to airy botanical sprig coverage (~38%): 10-14 cm oak / 8-10 cm beech leaves.
                tip_t = float(np.clip((outer[fi] - .78) / .22, 0.0, 1.0))
                lo_s = .62 - tip_t * .10
                hi_s = .92 - tip_t * .18
                size = float(rng.uniform(lo_s, hi_s))
                spacing = .24 + size * .16
        if enforce and near(c, spacing):
            return False
        key = tuple(np.floor(c / cellsize).astype(int))
        chosen.append((c, fi, size, kind)); grid.setdefault(key, []).append(len(chosen) - 1)
        return True

    cap_left, outer_left, fill_left = cap_count, outer_count, filler_count
    for kind, fi in candidates:
        if kind == "cap" and cap_left and put(kind, fi): cap_left -= 1
        elif kind == "outer" and outer_left and put(kind, fi): outer_left -= 1
        elif kind == "fill" and fill_left and put(kind, fi): fill_left -= 1
        if not cap_left and not outer_left and not fill_left: break
    for kind, fi in candidates:
        if cap_left and kind == "cap" and put(kind, fi, False, False):
            cap_left -= 1
        elif outer_left and kind == "outer":
            if (orientation == "cascade" or shell_clearance(fi) >= .24) and put(kind, fi, False, False):
                outer_left -= 1
        elif fill_left and kind == "fill" and put(kind, fi, False): fill_left -= 1
        if not cap_left and not outer_left and not fill_left: break

    aspects_arr = [float(a) for a in sprig_aspects[:4]] if sprig_aspects and len(sprig_aspects) >= 4 else None
    cards = []
    for idx, (c, fi, size, kind) in enumerate(chosen):
        outward = c - crown_centre
        horizontal = np.array([outward[0], outward[1], 0.0])
        h_len = float(np.linalg.norm(horizontal))
        if h_len > 1e-6:
            outward = .58 * outward / max(np.linalg.norm(outward), 1e-6) + .42 * horizontal / h_len
        if np.linalg.norm(outward) < 1e-6:
            outward = np.array([1.0, 0.0, 0.0])
        outward /= np.linalg.norm(outward)
        sprite = int((idx * 1103515245 + seed + fi * 97) % 4)
        crop = (0.0, 1.0, 0.0, 1.0)

        if orientation == "cascade":
            radial = horizontal / max(h_len, 1e-6) if h_len > 1e-6 else np.array([1.0, 0.0, 0.0])
            tangent = np.cross(np.array([0.0, 0.0, 1.0]), radial)
            tangent /= max(np.linalg.norm(tangent), 1e-6)
            twist = float(rng.normal(0.0, .28))
            normal = radial * math.cos(twist) + tangent * math.sin(twist)
            normal /= max(np.linalg.norm(normal), 1e-8)

            if kind == "cap":
                # Arched upper-crown cap drape: curves smoothly over the rounded dome top.
                lean = float(rng.uniform(.35, .62))
                v = np.array([0.0, 0.0, 1.0]) * (1.0 - lean * .55) - radial * lean + tangent * float(rng.uniform(-.18, .18))
                v /= max(np.linalg.norm(v), 1e-8)
                length = float(rng.uniform(1.05, 1.55))
                sp_asp = float(np.clip(aspects_arr[sprite], .34, .72)) if aspects_arr else float(rng.uniform(.42, .56))
                width = float(np.clip(length * sp_asp * rng.uniform(.92, 1.08), .48, .88))
            else:
                v = np.array([0.0, 0.0, 1.0]) + radial * float(rng.uniform(-.16, -.04)) + tangent * float(rng.uniform(-.09, .09))
                v /= max(np.linalg.norm(v), 1e-8)
                desired_tip_z = float(ground_z) + float(rng.uniform(.45, 1.48))
                vertical = max(float(v[2]), .68)
                max_length = float(rng.uniform(1.75, 2.35))
                length = float(np.clip((c[2] - desired_tip_z) / vertical, 1.25, max_length))
                if c[2] - length * vertical < float(ground_z) + .42:
                    length = max(.85, (c[2] - float(ground_z) - .46) / vertical)
                if length < .88:
                    continue
                sp_asp = float(np.clip(aspects_arr[sprite], .26, .68)) if aspects_arr else float(rng.uniform(.40, .54))
                width = float(np.clip(length * sp_asp * rng.uniform(.92, 1.08), .52, 1.05))

            u = np.cross(v, normal)
            if np.linalg.norm(u) < 1e-6:
                u = tangent.copy()
            u /= max(np.linalg.norm(u), 1e-8)
            normal = np.cross(u, v)
            normal /= max(np.linalg.norm(normal), 1e-8)
            if np.dot(normal, radial) < 0:
                u = -u
                normal = -normal
            roll = math.radians(float(rng.uniform(-10.0, 10.0)))
            u, v = u * math.cos(roll) + v * math.sin(roll), -u * math.sin(roll) + v * math.cos(roll)
            half = np.array([width * .5, length * .5])
            centre = c - v * (length * .46) + normal * .02
        else:
            # Spread curved broadleaf sprig normals across a wide organic cone (22°-62°) around
            # local outward direction; orient +V along outward branch growth + gentle upward lift.
            seed_axis = np.array([1.0, 0.0, 0.0]) if abs(outward[0]) < .8 else np.array([0.0, 1.0, 0.0])
            tangent, bitangent = _orthonormal(seed_axis, outward)
            cone_angle = math.radians(float(rng.uniform(22.0, 62.0)))
            cone_phase = float(rng.uniform(0.0, 2 * math.pi))
            normal = outward * math.cos(cone_angle) + (tangent * math.cos(cone_phase) + bitangent * math.sin(cone_phase)) * math.sin(cone_angle)
            normal /= max(np.linalg.norm(normal), 1e-8)

            # +V = twig base -> leafy tip: grows outward along bough with natural upward lift.
            grow_hint = outward * .62 + np.array([0.0, 0.0, .38])
            grow_hint -= normal * float(np.dot(grow_hint, normal))
            if np.linalg.norm(grow_hint) < 1e-5:
                grow_hint = tangent
            v = grow_hint / max(np.linalg.norm(grow_hint), 1e-8)
            u = np.cross(v, normal)
            u /= max(np.linalg.norm(u), 1e-8)
            roll = math.radians(float(rng.uniform(-36.0, 36.0)))
            u, v = u * math.cos(roll) + v * math.sin(roll), -u * math.sin(roll) + v * math.cos(roll)

            sp_asp = float(np.clip(aspects_arr[sprite], .72, 1.38)) if aspects_arr else 1.0
            aspect = sp_asp * float(rng.uniform(.92, 1.08))
            half = np.array([size * math.sqrt(aspect) * .5, size / max(math.sqrt(aspect), .70) * .5])
            centre = c - outward * .06
        cards.append({"cluster": int(fi), "centre": centre, "u": u, "v": v,
                      "normal": normal, "half": half, "crop": crop,
                      "sprite": sprite,
                      "tone_score": float(luminance[fi] - depth[fi] * .12 + outer[fi] * .24),
                      "outer_score": float(outer[fi]), "size": size, "kind": kind})
    cards.sort(key=lambda c: (float(c["centre"][2]), float(c["centre"][0]), float(c["centre"][1]), int(c["cluster"])))
    scores = np.array([c["tone_score"] for c in cards])
    qs = np.quantile(scores, [.22, .5, .78]) if len(scores) else np.array([])
    for c in cards:
        tone = int(np.searchsorted(qs, c["tone_score"]))
        if c.get("outer_score", 0.0) > .65:
            tone = max(tone, 2)
        c["tone"] = tone
    widths = np.array([c["half"][0] * 2 for c in cards]); heights = np.array([c["half"][1] * 2 for c in cards])
    return cards, np.zeros(len(leaf_faces), dtype=np.int32), {
        "target_cards": int(target_cards), "cards": len(cards),
        "median_width": float(np.median(widths)), "median_height": float(np.median(heights)),
        "median_card": float(np.median(np.maximum(widths, heights))),
        "p90_card": float(np.quantile(np.maximum(widths, heights), .9)),
        "outer_cards": int(sum(c["kind"] == "outer" for c in cards)),
        "filler_cards": int(sum(c["kind"] == "fill" for c in cards)),
        "cap_cards": int(sum(c["kind"] == "cap" for c in cards)),
    }


def _srgb_linear_to_srgb(px):
    return np.where(px <= .0031308, px * 12.92, 1.055 * np.power(np.maximum(px, 0), 1 / 2.4) - .055)


def _read_image_array(path):
    img = bpy.data.images.load(path, check_existing=False)
    px = np.empty(len(img.pixels), dtype=np.float32); img.pixels.foreach_get(px)
    arr = px.reshape(img.size[1], img.size[0], 4).copy()
    bpy.data.images.remove(img)
    return arr


def _key_sprite(arr):
    rgb = arr[..., :3]
    srgb = _srgb_linear_to_srgb(rgb)
    # Key by distance from the local magenta background colour estimated at the corners.
    corners = np.concatenate([srgb[:24, :24].reshape(-1, 3), srgb[:24, -24:].reshape(-1, 3),
                              srgb[-24:, :24].reshape(-1, 3), srgb[-24:, -24:].reshape(-1, 3)], axis=0)
    bg = np.median(corners, axis=0)
    dist = np.linalg.norm(srgb - bg, axis=2)
    alpha = np.clip((dist - .20) / .14, 0.0, 1.0)
    # Despill magenta dominance before compositing/grading: pull excess red+blue back toward green.
    r, g, b = rgb[..., 0], rgb[..., 1], rgb[..., 2]
    excess = np.maximum(0.0, (r + b) * .5 - g)
    rgb[..., 0] = r - excess * .72
    rgb[..., 2] = b - excess * .72
    # Leaf stems are naturally reddish, but at alpha-tested mip levels they dominate the
    # averaged crown colour.  Pull only the distinctly red/brown texels part-way back
    # toward their green channel so closeups keep twig detail while distant mips stay olive.
    hsv = vrmeshy._rgb_to_hsv(rgb)
    hue = hsv[..., 0]
    redside = np.where(hue < .5, hue, 1.0 - hue)
    stemness = np.clip((.165 - redside) / .085, 0.0, 1.0)
    stemness *= np.clip((hsv[..., 1] - .10) / .18, 0.0, 1.0) * alpha
    target_hue = np.where(hue < .5, .195, .735)
    hsv[..., 0] = (hue + (target_hue - hue) * stemness * .90) % 1.0
    hsv[..., 1] = np.clip(hsv[..., 1] * (1.0 - stemness * .28), 0.0, 1.0)
    rgb[..., :] = vrmeshy._hsv_to_rgb(hsv)
    # One-pixel erode, then a small feathered box blur.
    er = alpha.copy()
    for dy, dx in ((1, 0), (-1, 0), (0, 1), (0, -1)):
        er = np.minimum(er, np.roll(np.roll(alpha, dy, 0), dx, 1))
    feather = er.copy()
    for dy in (-1, 0, 1):
        for dx in (-1, 0, 1):
            if dy or dx:
                feather += np.roll(np.roll(er, dy, 0), dx, 1)
    alpha = feather / 9.0
    arr[..., :3] = rgb
    arr[..., 3] = alpha
    return arr


def _downsample2(arr):
    h, w = arr.shape[:2]
    return arr.reshape(h // 2, 2, w // 2, 2, 4).mean(axis=(1, 3))


def _resize_bilinear(arr, out_h, out_w):
    """Small dependency-free RGBA resize for sprite tiles (Blender Python has no Pillow)."""
    in_h, in_w = arr.shape[:2]
    if (in_h, in_w) == (out_h, out_w):
        return arr.copy()
    y = (np.arange(out_h, dtype=np.float32) + .5) * in_h / out_h - .5
    x = (np.arange(out_w, dtype=np.float32) + .5) * in_w / out_w - .5
    y0 = np.clip(np.floor(y).astype(np.int32), 0, in_h - 1)
    x0 = np.clip(np.floor(x).astype(np.int32), 0, in_w - 1)
    y1 = np.clip(y0 + 1, 0, in_h - 1); x1 = np.clip(x0 + 1, 0, in_w - 1)
    wy = np.clip(y - np.floor(y), 0, 1)[:, None, None]
    wx = np.clip(x - np.floor(x), 0, 1)[None, :, None]
    a = arr[y0][:, x0].astype(np.float32); b = arr[y0][:, x1].astype(np.float32)
    c = arr[y1][:, x0].astype(np.float32); d = arr[y1][:, x1].astype(np.float32)
    return (a * (1 - wy) * (1 - wx) + b * (1 - wy) * wx + c * wy * (1 - wx) + d * wy * wx)


def _crop_sprite_to_alpha(arr, pad=8):
    """Crop a keyed sprite to its alpha bbox plus a small pad; resize to a square tile.

    The card geometry restores the physical aspect ratio, so fitting the cropped bbox to
    the square UV tile does not stretch the final leaves.
    """
    mask = arr[..., 3] > .12
    if not mask.any():
        return arr, 1.0
    ys, xs = np.where(mask)
    h, w = arr.shape[:2]
    x0 = max(0, int(xs.min()) - pad); x1 = min(w, int(xs.max()) + pad + 1)
    y0 = max(0, int(ys.min()) - pad); y1 = min(h, int(ys.max()) + pad + 1)
    cropped = arr[y0:y1, x0:x1]
    aspect = float((x1 - x0) / max(y1 - y0, 1))
    return cropped, aspect


def _dilate_rgb_alpha(px, tile, passes=16):
    """Bleed covered colour a few pixels into transparent texels, independently per atlas tile."""
    out = px.copy()
    for ty in range(4):
        for tx in range(4):
            y0, x0 = ty * tile, tx * tile
            arr = out[y0:y0 + tile, x0:x0 + tile]
            originally_covered = arr[..., 3] > .25
            leaf_pixels = originally_covered & (arr[..., 1] >= arr[..., 0] * .95)
            leaf_mean = arr[..., :3][leaf_pixels].mean(axis=0) if leaf_pixels.any() else None
            known = arr[..., 3] > 0
            rgb = arr[..., :3].copy()
            for _ in range(passes):
                acc = np.zeros_like(rgb); cnt = np.zeros(known.shape, dtype=np.float32)
                for dy, dx in ((1, 0), (-1, 0), (0, 1), (0, -1), (1, 1), (1, -1), (-1, 1), (-1, -1)):
                    sh_rgb = np.roll(np.roll(rgb, dy, 0), dx, 1)
                    sh_known = np.roll(np.roll(known, dy, 0), dx, 1)
                    acc += sh_rgb * sh_known[..., None]
                    cnt += sh_known
                fill = (~known) & (cnt > 0)
                rgb[fill] = acc[fill] / cnt[fill, None]
                known |= fill
            if leaf_mean is not None:
                transparent_red = (~originally_covered) & (rgb[..., 0] > rgb[..., 1] * .98)
                rgb[transparent_red] = leaf_mean
            arr[..., :3] = rgb
            out[y0:y0 + tile, x0:x0 + tile] = arr
    return out


def _sprite_atlas(asset_id, lineage, leaf_mean, atlas_size, debug_path=None, target_hex="#696F44", grade_strength=.16, ratio_max=1.28):
    sprite_entries = lineage.get("leaf_sprites") or []
    if len(sprite_entries) != 4:
        raise SystemExit("meshy.json needs exactly four leaf_sprites")
    tiles = []
    means = []
    root = vrmeshy.meshy_dir()
    for entry in sprite_entries:
        path = os.path.join(root, entry["file"].replace("/", os.sep))
        arr = _key_sprite(_read_image_array(path))
        arr, sprite_aspect = _crop_sprite_to_alpha(arr)
        arr = _resize_bilinear(arr, atlas_size // 4, atlas_size // 4)
        print(f"VR_MESHY_TREE sprite {os.path.basename(path)} alpha-crop aspect {sprite_aspect:.3f}", flush=True)
        tiles.append(arr)
        covered = arr[..., 3] > .25
        means.append(arr[..., :3][covered].mean(axis=0))
    sprite_mean = np.mean(np.array(means), axis=0)
    leaf_mean = np.array(leaf_mean, dtype=np.float32)
    ratio = leaf_mean / np.maximum(sprite_mean, 1e-4)
    ratio = np.clip(ratio / np.mean(ratio), .72, float(ratio_max))  # preserve leaf detail; only species-level colour shifts
    # Four subtle rows rather than a black-to-yellow ramp: about ±12% around the
    # species base outside the innermost row, with interior depth darkening capped well
    # below the old near-black end.  Row 0 is deepest, row 3 the sunlit outer shell.
    factors = [.72, .86, .98, 1.10]
    atlas_px = np.zeros((atlas_size, atlas_size, 4), dtype=np.float32)
    tile = atlas_size // 4
    for tone in range(4):
        for sprite in range(4):
            arr = tiles[sprite].copy()
            arr[..., :3] = np.clip(arr[..., :3] * ratio * factors[tone], 0, 1)
            # Desaturated blue-black foliage reads as a lighting artifact in olive crowns.
            # Keep blue subordinate to green while retaining natural yellow/olive variation.
            arr[..., 2] = np.minimum(arr[..., 2], arr[..., 1] * .88 + arr[..., 0] * .06)
            y0, x0 = tone * tile, sprite * tile
            atlas_px[y0:y0 + tile, x0:x0 + tile] = arr
    atlas_px = _dilate_rgb_alpha(atlas_px, tile, passes=16)
    atlas = bpy.data.images.new(asset_id + "_foliage_atlas", atlas_size, atlas_size, alpha=True)
    atlas.colorspace_settings.name = "sRGB"
    _set_image_pixels(atlas, atlas_px)
    _grade_pixels(atlas, target_hex, grade_strength)
    graded = _image_pixels(atlas); graded[..., 3] = atlas_px[..., 3]
    _set_image_pixels(atlas, graded)

    lum = (atlas_px[..., :3] * np.array([.2126, .7152, .0722], dtype=np.float32)).sum(axis=2) * atlas_px[..., 3]
    # Slight blur keeps the height derivative leaf-shaped rather than noisy.
    height = lum.copy()
    for dy, dx in ((1, 0), (-1, 0), (0, 1), (0, -1)):
        height += np.roll(np.roll(lum, dy, 0), dx, 1)
    height /= 5.0
    gx = (np.roll(height, -1, 1) - np.roll(height, 1, 1)) * 2.2
    gy = (np.roll(height, -1, 0) - np.roll(height, 1, 0)) * 2.2
    nz = np.ones_like(height)
    length = np.sqrt(gx * gx + gy * gy + nz * nz)
    npx = np.zeros_like(atlas_px)
    npx[..., 0] = -gx / length * .5 + .5
    npx[..., 1] = -gy / length * .5 + .5
    npx[..., 2] = nz / length * .5 + .5
    npx[..., 3] = 1.0
    normal = bpy.data.images.new(asset_id + "_foliage_normal", atlas_size, atlas_size, alpha=False)
    normal.colorspace_settings.name = "Non-Color"
    _set_image_pixels(normal, npx)
    if debug_path:
        os.makedirs(os.path.dirname(debug_path), exist_ok=True)
        atlas.filepath_raw = debug_path
        atlas.file_format = "PNG"
        atlas.save()
    return atlas, normal


def _cards_from_arrays(data):
    cards = []
    centres_raw = np.asarray(data["card_centre"], dtype=np.float32)
    kind_names = {0: "outer", 1: "fill", 2: "cap"}
    if len(centres_raw):
        centre_z = np.array([0.0, 0.0, float(np.median(centres_raw[:, 2]))], dtype=np.float32)
        half_ext = np.maximum((centres_raw.max(axis=0) - centres_raw.min(axis=0)) * .5, 1e-3)
        shell_score = np.linalg.norm((centres_raw - centre_z) / half_ext, axis=1)
        # Outer ~25% silhouette sites get a curved companion oblique sprig (8 tris total vs 4).
        fold_threshold = float(np.quantile(shell_score, .75))
    else:
        shell_score = np.array([])
        fold_threshold = 1.0
    has_outer = "card_outer" in data
    has_kind = "card_kind" in data
    for i in range(len(data["card_centre"])):
        kind = kind_names.get(int(data["card_kind"][i]), "outer") if has_kind else "outer"
        outer_val = float(data["card_outer"][i]) if has_outer else float(np.clip((shell_score[i] - .42) / .58, 0.0, 1.0))
        cards.append({
            "cluster": int(data["card_cluster"][i]), "centre": data["card_centre"][i].astype(float),
            "u": data["card_u"][i].astype(float), "v": data["card_v"][i].astype(float),
            "normal": data["card_normal"][i].astype(float), "half": data["card_half"][i].astype(float),
            "crop": data["card_crop"][i].astype(float) if "card_crop" in data else np.array([0.0, 1.0, 0.0, 1.0]),
            "sprite": int(data["card_sprite"][i]), "tone": int(data["card_tone"][i]),
            "outer_score": outer_val, "kind": kind,
            "fold": bool(kind == "outer" and len(shell_score) and shell_score[i] >= fold_threshold),
        })
    return cards


def _leaf_tile_bounds(sprite, tone, atlas_meta=None, flip=False, crop=(0.0, 1.0, 0.0, 1.0)):
    """Return (u0, u1, v_bot, v_top) in Blender UV space (v=0 bottom, v=1 top)."""
    atlas_size = int((atlas_meta or {}).get("atlas_size", 2048))
    tile = int((atlas_meta or {}).get("tile_px", atlas_size // 4))
    margin = float((atlas_meta or {}).get("margin_px", max(2.0, tile * .012)))
    tone_rows = (atlas_meta or {}).get("tone_rows", "bottom_to_top")
    row_blender = (3 - int(tone)) if tone_rows == "top_to_bottom" else int(tone)
    x0 = int(sprite) * tile + margin
    x1 = (int(sprite) + 1) * tile - margin
    y0 = row_blender * tile + margin
    y1 = (row_blender + 1) * tile - margin
    cx0, cx1, cy0, cy1 = [float(v) for v in crop]
    x0, x1 = x0 + (x1 - x0) * cx0, x0 + (x1 - x0) * cx1
    y0, y1 = y0 + (y1 - y0) * cy0, y0 + (y1 - y0) * cy1
    if flip:
        x0, x1 = x1, x0
    return x0 / atlas_size, x1 / atlas_size, y0 / atlas_size, y1 / atlas_size


def _leaf_tile_uv(sprite, tone, atlas_size, flip=False, crop=(0.0, 1.0, 0.0, 1.0), flip_v=False, atlas_meta=None):
    meta = dict(atlas_meta) if atlas_meta else {"atlas_size": atlas_size, "tile_px": atlas_size // 4}
    u0, u1, v0, v1 = _leaf_tile_bounds(sprite, tone, meta, flip=flip, crop=crop)
    if flip_v:
        v0, v1 = v1, v0
    return [(u0, v0), (u1, v0), (u1, v1), (u0, v1)]


def _compute_bough_centres(points, k):
    """Deterministic farthest-point + Lloyd k-means for smooth per-bough dome normals."""
    pts = np.asarray(points, dtype=np.float64)
    n = len(pts)
    if n == 0:
        return np.zeros((1, 3), dtype=np.float64), np.zeros(0, dtype=np.int32)
    k = max(1, min(int(k), n))
    mean_pt = pts.mean(axis=0)
    first = int(np.argmax(np.sum((pts - mean_pt) ** 2, axis=1)))
    chosen = [first]
    min_d2 = np.sum((pts - pts[first]) ** 2, axis=1)
    for _ in range(1, k):
        nxt = int(np.argmax(min_d2))
        chosen.append(nxt)
        d2 = np.sum((pts - pts[nxt]) ** 2, axis=1)
        min_d2 = np.minimum(min_d2, d2)
    centres = pts[chosen].copy()
    labels = np.zeros(n, dtype=np.int32)
    for _ in range(10):
        # Compute (n, k) squared distances cleanly.
        d2 = np.sum((pts[:, None, :] - centres[None, :, :]) ** 2, axis=2)
        new_labels = np.argmin(d2, axis=1).astype(np.int32)
        if np.array_equal(new_labels, labels):
            break
        labels = new_labels
        for j in range(k):
            mask = labels == j
            if mask.any():
                centres[j] = pts[mask].mean(axis=0)
    return centres, labels


def _final_card_mesh(asset_id, cards, assignments, material, atlas_meta=None, orientation="outward"):
    # Builds naturally curved, cupped/arched 3D sprig meshes (never flat rigid quads!),
    # smooth sub-cluster bough dome normals, and COLOR_0 RGB crown-depth AO (A=1.0).
    vertices, faces, uvcoords = [], [], []
    loop_normals = []
    loop_colors = []
    centres = np.array([c["centre"] for c in cards], dtype=np.float64)
    crown_centre = np.array([0.0, 0.0, float(np.median(centres[:, 2]))], dtype=np.float64) if len(centres) else np.zeros(3)
    crown_min = centres.min(axis=0) if len(centres) else np.zeros(3)
    crown_max = centres.max(axis=0) if len(centres) else np.ones(3)
    crown_half = np.maximum((crown_max - crown_min) * .5, 1e-3)
    crown_z_span = max(float(crown_max[2] - crown_min[2]), 1e-3)

    bough_k = max(4, min(14, len(cards) // 85)) if len(cards) else 1
    bough_centres, card_boughs = _compute_bough_centres(centres, bough_k)

    def vertex_ao(point, tip_boost=0.0):
        shell = float(np.linalg.norm((point - crown_centre) / crown_half))
        shell_t = float(np.clip((shell - .28) / .78, 0.0, 1.0))
        height_t = float(np.clip((point[2] - crown_min[2]) / crown_z_span, 0.0, 1.0))
        # Continuous crown-depth AO [0.58..1.00] in RGB, A=1.0 always (renderer contract #7).
        ao = float(np.clip(.58 + .30 * (shell_t ** .85) + .12 * height_t + tip_boost, .58, 1.0))
        return (ao, ao, ao, 1.0)

    def sculptural_normal(point, bough_centre, geom_normal):
        n_crown = point - crown_centre
        n_crown /= max(float(np.linalg.norm(n_crown)), 1e-8)
        n_bough = point - bough_centre
        lb = float(np.linalg.norm(n_bough))
        n_bough = (n_bough / lb) if lb > 1e-5 else n_crown
        n_g = np.asarray(geom_normal, dtype=np.float64)
        lg = float(np.linalg.norm(n_g))
        n_g = (n_g / lg) if lg > 1e-6 else n_crown
        if float(np.dot(n_g, n_crown)) < 0.0:
            n_g = -n_g
        n = n_crown * .48 + n_bough * .34 + n_g * .18 + np.array([0.0, 0.0, .18])
        n[2] = max(float(n[2]), -.06)
        n /= max(float(np.linalg.norm(n)), 1e-8)
        return tuple(map(float, n))

    def emit_cupped_sprig(c, u, v, normal, half, sprite, tone, crop, flip, bough_centre, seed_key):
        """Emit a 5-vertex (4-tri) organically cupped, saddle-twisted, gravity-drooped sprig."""
        h1 = ((seed_key * 1103515245 + 12345) & 1023) / 1023.0
        h2 = ((seed_key * 2246822519 + 3266489917) & 1023) / 1023.0
        h3 = ((seed_key * 668265263 + 374761393) & 1023) / 1023.0
        size = max(float(half[0]), float(half[1])) * 2.0
        dome = size * (.13 + h1 * .09)
        corner_pull = dome * (.45 + h2 * .20)
        twist = size * ((h3 - .5) * .08)
        droop = size * (.06 + h2 * .10)
        base_tuck = size * (.03 + h1 * .03)
        down = np.array([0.0, 0.0, -1.0], dtype=np.float64)

        p0 = c - u * half[0] - v * half[1] - normal * (corner_pull - twist) - normal * base_tuck
        p1 = c + u * half[0] - v * half[1] - normal * (corner_pull + twist) - normal * base_tuck
        p2 = c + u * half[0] + v * half[1] - normal * (corner_pull - twist) + down * droop
        p3 = c - u * half[0] + v * half[1] - normal * (corner_pull + twist) + down * droop
        p4 = c + normal * dome + down * (droop * .22)
        pts = [p0, p1, p2, p3, p4]

        u0, u1, v_bot, v_top = _leaf_tile_bounds(sprite, tone, atlas_meta, flip=flip, crop=crop)
        uc, vc = (u0 + u1) * .5, (v_bot + v_top) * .5
        uvs = [(u0, v_bot), (u1, v_bot), (u1, v_top), (u0, v_top), (uc, vc)]

        base = len(vertices)
        vertices.extend([tuple(map(float, p)) for p in pts])
        tris = ((0, 1, 4), (1, 2, 4), (2, 3, 4), (3, 0, 4))
        # Per-vertex curved geometric normals from the 4 dome triangles.
        v_gn = [np.zeros(3, dtype=np.float64) for _ in range(5)]
        for ia, ib, ic in tris:
            fn = np.cross(pts[ib] - pts[ia], pts[ic] - pts[ia])
            v_gn[ia] += fn; v_gn[ib] += fn; v_gn[ic] += fn
        v_norms = [sculptural_normal(pts[k], bough_centre, v_gn[k]) for k in range(5)]
        # Slight AO brightening on sunlit tips (v2, v3) and dome center (v4) vs tucked twig base (v0, v1).
        tip_boosts = (-0.03, -0.03, +0.03, +0.03, +0.015)
        v_cols = [vertex_ao(pts[k], tip_boosts[k]) for k in range(5)]

        for ia, ib, ic in tris:
            faces.append((base + ia, base + ib, base + ic))
            uvcoords.append((uvs[ia], uvs[ib], uvs[ic]))
            loop_normals.extend((v_norms[ia], v_norms[ib], v_norms[ic]))
            loop_colors.extend((v_cols[ia], v_cols[ib], v_cols[ic]))

    def emit_willow_curtain(card, bough_centre, seed_key):
        """Emit an 8-vertex (6-tri) 3-segment arched, S-waved, helically twisted willow curtain."""
        c, u0_ax, v_ax, n0_ax, half = card["centre"], card["u"], card["v"], card["normal"], card["half"]
        length = float(half[1]) * 2.0
        h1 = ((seed_key * 1103515245 + 12345) & 1023) / 1023.0
        h2 = ((seed_key * 2246822519 + 3266489917) & 1023) / 1023.0
        h3 = ((seed_key * 668265263 + 374761393) & 1023) / 1023.0
        is_cap = card.get("kind") == "cap"

        # 4 vertical rows from t=0.0 (top branch attachment) to t=1.0 (bottom hanging tips).
        arch = length * (.18 + h1 * .10 if is_cap else .14 + h1 * .10)
        arch_profile = (-0.28, +0.20, +0.10, +0.04) if is_cap else (-0.22, +0.16, +0.08, +0.14)
        width_profile = (0.78, 1.08, 1.00, 0.82) if is_cap else (0.76, 1.06, 1.00, 0.84)
        sway_amp = length * (.04 + h2 * .05)
        sway_phase = h3 * math.tau
        helix_total = math.radians((h2 - .5) * 44.0)  # ±22° gentle helical twist eliminates flat edge slivers

        flip = bool((seed_key * 2654435761) & 1)
        u_l, u_r, v_bot, v_top = _leaf_tile_bounds(card["sprite"], card["tone"], atlas_meta,
                                                   flip=flip, crop=card.get("crop", (0.0, 1.0, 0.0, 1.0)))

        pts = []
        uvs = []
        t_vals = []
        for row in range(4):
            t = row / 3.0
            # Spine position from top (+v * half[1]) down to bottom (-v * half[1]).
            spine = c + v_ax * ((0.5 - t) * length)
            spine = spine + n0_ax * (arch * arch_profile[row])
            spine = spine + u0_ax * (math.sin(t * math.pi * 1.15 + sway_phase) * sway_amp * t)
            # Helically rotate u around v so curtain always presents rich 3D leaf depth.
            ang = helix_total * (t - 0.35)
            ca, sa = math.cos(ang), math.sin(ang)
            u_row = u0_ax * ca + n0_ax * sa
            n_row = -u0_ax * sa + n0_ax * ca
            hw = float(half[0]) * width_profile[row]
            # Slight concave cupping along row width too.
            cup = hw * .14
            pl = spine - u_row * hw - n_row * cup
            pr = spine + u_row * hw - n_row * cup
            v_coord = v_top * (1.0 - t) + v_bot * t
            pts.extend((pl, pr))
            uvs.extend(((u_l, v_coord), (u_r, v_coord)))
            t_vals.extend((t, t))

        base = len(vertices)
        vertices.extend([tuple(map(float, p)) for p in pts])
        tris = []
        for row in range(3):
            r0 = row * 2
            r1 = (row + 1) * 2
            # Winding oriented outward along +n0_ax (r0=top, r1=below -> edge_down = -v, edge_right = +u, cross(right, up) = +n).
            if row & 1:
                tris.append((r1, r1 + 1, r0 + 1))
                tris.append((r1, r0 + 1, r0))
            else:
                tris.append((r1, r1 + 1, r0))
                tris.append((r1 + 1, r0 + 1, r0))

        v_gn = [np.zeros(3, dtype=np.float64) for _ in range(8)]
        for ia, ib, ic in tris:
            fn = np.cross(pts[ib] - pts[ia], pts[ic] - pts[ia])
            v_gn[ia] += fn; v_gn[ib] += fn; v_gn[ic] += fn
        v_norms = [sculptural_normal(pts[k], bough_centre, v_gn[k]) for k in range(8)]
        # Top branch-tucked row slightly shaded (-0.05), lower outer drape bright (+0.03).
        v_cols = [vertex_ao(pts[k], -0.05 + 0.08 * t_vals[k]) for k in range(8)]

        for ia, ib, ic in tris:
            faces.append((base + ia, base + ib, base + ic))
            uvcoords.append((uvs[ia], uvs[ib], uvs[ic]))
            loop_normals.extend((v_norms[ia], v_norms[ib], v_norms[ic]))
            loop_colors.extend((v_cols[ia], v_cols[ib], v_cols[ic]))

    for idx, card in enumerate(cards):
        bough_centre = bough_centres[card_boughs[idx]] if len(card_boughs) else crown_centre
        seed_key = int(card["cluster"]) * 7919 + idx * 131 + 17
        long_strip = (orientation == "cascade") or (card.get("kind") == "cap")
        if long_strip:
            emit_willow_curtain(card, bough_centre, seed_key)
        else:
            flip = bool((seed_key * 2654435761) & 1)
            crop = card.get("crop", (0.0, 1.0, 0.0, 1.0))
            emit_cupped_sprig(card["centre"], card["u"], card["v"], card["normal"], card["half"],
                              card["sprite"], card["tone"], crop, flip, bough_centre, seed_key)
            if card.get("fold"):
                # Curved oblique companion sprig for volumetric outer silhouette clusters
                # with zero flat X-crease artifacts.
                c, u, v, half, normal = card["centre"], card["u"], card["v"], card["half"], card["normal"]
                h1 = ((seed_key * 1103515245 + 679) & 255) / 255.0
                h2 = ((seed_key * 2246822519 + 3266489917) & 255) / 255.0
                cross_angle = math.radians(56.0 + h1 * 18.0) * (1.0 if h2 >= .5 else -1.0)
                tilt = math.radians(38.0 + h2 * 24.0) * (1.0 if (seed_key & 2) else -1.0)
                axis_u = u * math.cos(tilt) + v * math.sin(tilt)
                axis_v = v * math.cos(tilt) - u * math.sin(tilt)
                u2 = axis_u
                v2 = axis_v * math.cos(cross_angle) + normal * math.sin(cross_angle)
                n2 = np.cross(u2, v2)
                n2 /= max(float(np.linalg.norm(n2)), 1e-8)
                half2 = half * .88
                c2 = c + normal * ((h1 - .5) * float(half[0]) * .18)
                sprite2 = (card["sprite"] + 1 + (seed_key & 1)) % 4
                emit_cupped_sprig(c2, u2, v2, n2, half2, sprite2, card["tone"], crop,
                                  not flip, bough_centre, seed_key + 4099)

    mesh = bpy.data.meshes.new(asset_id + "_leaf_cards")
    mesh.from_pydata(vertices, [], faces)
    mesh.update()
    mesh.materials.append(material)
    uv = mesh.uv_layers.new(name="UVMap")
    col_attr = mesh.color_attributes.new(name="Col", type="BYTE_COLOR", domain="CORNER")
    mesh.color_attributes.active_color = col_attr
    lp_idx = 0
    for face, coords in zip(mesh.polygons, uvcoords):
        face.use_smooth = True
        for loop, coord in zip(face.loop_indices, coords):
            uv.data[loop].uv = coord
            col_attr.data[loop].color = loop_colors[lp_idx]
            lp_idx += 1
    mesh.normals_split_custom_set(loop_normals)
    obj = bpy.data.objects.new(asset_id + "_leaf_cards", mesh)
    bpy.context.scene.collection.objects.link(obj)
    return obj
