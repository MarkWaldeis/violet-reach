"""Load and prepare Trellis 2 raw models inside Blender.

The raw GLB/PNG pairs live outside the repository in the immutable Trellis library
(VR_TRELLIS_DIR, default ``~/Desktop/Violet Reach Trellis``).  ``trellis.json`` in an
asset folder pins their hashes and provenance.  Raw Trellis GLBs use KTX2/BasisU and
mesh quantization, so they are converted in a temporary directory with the repository's
gltf-transform CLI before Blender imports them.  The converted GLBs are never written
to the repository or back to the raw library.

First pipeline version: only ``<asset>_LOD0`` becomes SOURCE.  LOD1/LOD2 are useful in
the original delivery, but they carry duplicated materials and texture sets; they are
therefore removed here and the established export path later rebuilds the game LOD chain
from the prepared LOD0 with shared textures.
"""
import csv
import hashlib
import json
import math
import os
import re
import shutil
import subprocess
import sys
import tempfile

import bpy
import numpy as np
from mathutils import Matrix, Vector

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import vrlib
import vrmeshy

DEFAULT_TRELLIS_DIR = os.path.join(os.path.expanduser("~"), "Desktop", "Violet Reach Trellis")
GLTF_TRANSFORM_CLI = os.path.join("web", "node_modules", "@gltf-transform", "cli", "bin", "cli.js")
TEMP_PNG_GLB = "temp_png.glb"
TEMP_BLENDER_GLB = "temp_blender.glb"

REQUIRED_PROVENANCE_FIELDS = (
    "asset",
    "source_type",
    "source_glb_sha256",
    "source_png_sha256",
    "catalog_version",
    "raw_glb_path",
    "reference_png_path",
    "trellis_priority",
    "trellis_batch",
    "meshy_credits_avoided",
    "meshy_exception",
    "conversion",
    "lod_rebudget",
)

_LOD_RE = re.compile(r"^(?P<base>.+?)_LOD(?P<level>\d+)(?:\.\d+)?$", re.IGNORECASE)
_SHA_RE = re.compile(r"^[0-9a-f]{64}$")


def trellis_dir():
    return os.environ.get("VR_TRELLIS_DIR", DEFAULT_TRELLIS_DIR)


def _sha256_file(path):
    digest = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _library_path(meta, key):
    value = meta.get(key)
    if not isinstance(value, str) or not value.strip():
        raise SystemExit(f"trellis.json: missing or invalid {key}")
    value = value.replace("/", os.sep)
    return value if os.path.isabs(value) else os.path.join(trellis_dir(), value)


def _validate_hash_fields(meta):
    for key in ("source_glb_sha256", "source_png_sha256"):
        value = meta.get(key)
        if not isinstance(value, str) or not _SHA_RE.fullmatch(value.lower()):
            raise SystemExit(f"trellis.json: {key} must be a lowercase sha256 hex digest")
        meta[key] = value.lower()


def _validate_conversion_meta(meta):
    conversion = meta.get("conversion")
    if not isinstance(conversion, dict):
        raise SystemExit("trellis.json: conversion must be an object")
    steps = conversion.get("steps")
    if not isinstance(steps, list) or len(steps) < 2:
        raise SystemExit("trellis.json: conversion.steps must contain the two gltf-transform steps")
    commands = []
    for step in steps[:2]:
        if isinstance(step, dict):
            commands.append(step.get("command"))
        elif isinstance(step, str):
            commands.append(step.split()[0] if step.split() else None)
    if commands != ["ktxdecompress", "dequantize"]:
        raise SystemExit("trellis.json: conversion must run ktxdecompress, then dequantize")

    rebudget = meta.get("lod_rebudget")
    if not isinstance(rebudget, dict):
        raise SystemExit("trellis.json: lod_rebudget must be an object")
    source_values = rebudget.get("source_lod_triangles")
    if (not isinstance(source_values, list) or len(source_values) != 3
            or any(type(v) is not int or v <= 0 for v in source_values)):
        raise SystemExit("trellis.json: lod_rebudget.source_lod_triangles must be three positive integers")
    target_values = rebudget.get("target_lod_triangles")
    if (not isinstance(target_values, list) or len(target_values) not in (3, 4)
            or any(type(v) is not int or v <= 0 for v in target_values)):
        raise SystemExit("trellis.json: lod_rebudget.target_lod_triangles must be three or four positive integers")

    exception = meta.get("meshy_exception")
    if exception is not False and not (isinstance(exception, str) and exception.strip()):
        raise SystemExit("trellis.json: meshy_exception must be false or a non-empty explanation")


def _catalog_row(meta):
    catalog_rel = meta.get("catalog_file", "trellis_asset_catalog.csv")
    catalog_path = catalog_rel if os.path.isabs(catalog_rel) else os.path.join(trellis_dir(), catalog_rel)
    if not os.path.isfile(catalog_path):
        raise SystemExit(f"Trellis catalog missing: {catalog_path} (check VR_TRELLIS_DIR)")
    with open(catalog_path, encoding="utf-8", newline="") as f:
        for row in csv.DictReader(f):
            if row.get("asset") == meta.get("asset"):
                return row, catalog_path
    raise SystemExit(f"{catalog_path}: no catalog row for {meta.get('asset')}")


def _validate_catalog_values(meta, row, catalog_path):
    asset = meta["asset"]
    if (row.get("sha256") or "").lower() != meta["source_glb_sha256"]:
        raise SystemExit(f"{catalog_path}: catalog sha256 for {asset} does not match trellis.json")

    expected = meta.get("source_catalog") or {}
    if not isinstance(expected, dict):
        raise SystemExit("trellis.json: source_catalog must be an object when present")

    if "size_m" in expected:
        actual = [float(row.get(f"size_{axis}_m") or 0) for axis in "xyz"]
        wanted = expected["size_m"]
        if (not isinstance(wanted, list) or len(wanted) != 3
                or any(abs(float(w) - a) > 0.011 for w, a in zip(wanted, actual))):
            raise SystemExit(f"trellis.json: source_catalog.size_m {wanted} does not match catalog {actual}")

    if "min_height_m" in expected:
        actual = float(row.get("min_height_m") or 0)
        if abs(float(expected["min_height_m"]) - actual) > 0.011:
            raise SystemExit(
                f"trellis.json: source_catalog.min_height_m {expected['min_height_m']} "
                f"does not match catalog {actual}")

    if "lod_triangles" in expected:
        try:
            actual = [int(v) for v in (row.get("lod_tris") or "").split("/")]
        except ValueError:
            actual = []
        if list(expected["lod_triangles"]) != actual:
            raise SystemExit(
                f"trellis.json: source_catalog.lod_triangles {expected['lod_triangles']} "
                f"does not match catalog {actual}")


def validate_source(asset_dir, check_catalog=True):
    """Validate trellis.json and the immutable raw files; return (meta, glb_path, png_path).

    The GLB hash pinned in trellis.json is authoritative.  When the catalog is present
    (the normal library layout), the pinned hash and copied catalog facts are also checked
    against trellis_asset_catalog.csv so provenance cannot silently drift.
    """
    meta_path = os.path.join(asset_dir, "trellis.json")
    if not os.path.isfile(meta_path):
        raise SystemExit(f"missing Trellis provenance: {meta_path}")
    try:
        with open(meta_path, encoding="utf-8") as f:
            meta = json.load(f)
    except (OSError, ValueError) as exc:
        raise SystemExit(f"{meta_path}: unreadable JSON: {exc}") from exc

    asset_id = os.path.basename(os.path.abspath(asset_dir))
    missing = [key for key in REQUIRED_PROVENANCE_FIELDS if key not in meta]
    if missing:
        raise SystemExit(f"{meta_path}: missing required fields: {', '.join(missing)}")
    if meta.get("asset") != asset_id:
        raise SystemExit(f"{meta_path}: asset {meta.get('asset')!r} does not match folder {asset_id!r}")
    if meta.get("source_type") != "trellis2":
        raise SystemExit(f"{meta_path}: source_type must be 'trellis2'")
    _validate_hash_fields(meta)
    _validate_conversion_meta(meta)

    glb_path = _library_path(meta, "raw_glb_path")
    png_path = _library_path(meta, "reference_png_path")
    for path, label in ((glb_path, "raw GLB"), (png_path, "reference PNG")):
        if not os.path.isfile(path):
            raise SystemExit(f"Trellis {label} missing: {path} (check VR_TRELLIS_DIR)")

    glb_sha = _sha256_file(glb_path)
    if glb_sha != meta["source_glb_sha256"]:
        raise SystemExit(
            f"{glb_path}: sha256 {glb_sha} does not match trellis.json "
            f"({meta['source_glb_sha256']}); the raw model changed")
    png_sha = _sha256_file(png_path)
    if png_sha != meta["source_png_sha256"]:
        raise SystemExit(
            f"{png_path}: sha256 {png_sha} does not match trellis.json "
            f"({meta['source_png_sha256']}); the reference image changed")

    if check_catalog:
        row, catalog_path = _catalog_row(meta)
        _validate_catalog_values(meta, row, catalog_path)
    return meta, glb_path, png_path


def _repo_root():
    return os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))


def gltf_transform_cli():
    cli = os.path.join(_repo_root(), GLTF_TRANSFORM_CLI)
    if not os.path.isfile(cli):
        raise SystemExit(f"gltf-transform CLI missing: {cli}")
    return cli


def _run_gltf_transform(args):
    node = shutil.which("node")
    if not node:
        raise SystemExit("node is required for gltf-transform but was not found on PATH")
    cmd = [node, gltf_transform_cli()] + args
    proc = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    if proc.returncode != 0:
        tail = "\n".join((proc.stdout or "").splitlines()[-20:])
        raise SystemExit(f"gltf-transform {' '.join(args[:1])} failed:\n{tail}")
    return proc.stdout


def convert_for_blender(raw_glb, temp_dir):
    """Run the two mandated conversion steps in temp_dir and return temp_blender.glb."""
    before = os.stat(raw_glb)
    png_glb = os.path.join(temp_dir, TEMP_PNG_GLB)
    blender_glb = os.path.join(temp_dir, TEMP_BLENDER_GLB)
    _run_gltf_transform(["ktxdecompress", raw_glb, png_glb])
    _run_gltf_transform(["dequantize", png_glb, blender_glb])
    if not os.path.isfile(blender_glb) or os.path.getsize(blender_glb) <= 20:
        raise SystemExit(f"conversion did not produce a usable Blender GLB: {blender_glb}")
    after = os.stat(raw_glb)
    if (before.st_size, before.st_mtime_ns) != (after.st_size, after.st_mtime_ns):
        raise SystemExit(f"{raw_glb}: raw library file changed during conversion; refusing to continue")
    return blender_glb


def import_converted(path):
    """Import a converted GLB and return the newly created objects in deterministic order."""
    before = set(bpy.data.objects)
    bpy.ops.import_scene.gltf(filepath=path)
    imported = sorted(set(bpy.data.objects) - before, key=lambda obj: obj.name)
    if not imported:
        raise SystemExit(f"{path}: converted Trellis GLB imported no objects")
    return imported


def _flatten_mesh_hierarchy(objects):
    """Unparent imported meshes while preserving their final world transforms."""
    for obj in objects:
        if obj.type != "MESH":
            continue
        world = obj.matrix_world.copy()
        obj.parent = None
        obj.matrix_world = world


def _lod_level(obj):
    match = _LOD_RE.match(obj.name)
    return int(match.group("level")) if match else None


def purge_orphaned_import_data():
    """Remove zero-user meshes/materials/images left by deleted import LODs.

    The passes are deliberate: deleting mesh datablocks can orphan materials, and deleting
    materials can orphan their images.  Only zero-user datablocks without fake users are
    touched, so data legitimately used elsewhere in a scene is preserved.
    """
    removed = {"meshes": 0, "materials": 0, "images": 0}
    for _ in range(3):
        changed = False
        for collection, key in ((bpy.data.meshes, "meshes"),
                                (bpy.data.materials, "materials"),
                                (bpy.data.images, "images")):
            for datablock in sorted(list(collection), key=lambda item: item.name):
                if datablock.users == 0 and not getattr(datablock, "use_fake_user", False):
                    if key == "images" and datablock.name in {"Render Result", "Viewer Node"}:
                        continue
                    collection.remove(datablock)
                    removed[key] += 1
                    changed = True
        if not changed:
            break
    return removed


def filter_lod0(objects, asset_id):
    """Keep only LOD0 mesh objects, remove empties/lower LODs/orphaned data, and rename.

    Blender object names in this delivery follow ``<asset>_LOD0`` .. ``<asset>_LOD2``.
    If a LOD contains multiple mesh nodes, all LOD0 nodes are retained and numbered
    deterministically; the pilot assets currently have one mesh node per LOD.
    """
    meshes = [obj for obj in objects if obj.type == "MESH"]
    if not meshes:
        raise SystemExit("converted Trellis GLB contains no mesh objects")
    _flatten_mesh_hierarchy(meshes)

    keep = [obj for obj in meshes if _lod_level(obj) == 0]
    if not keep:
        names = ", ".join(obj.name for obj in meshes)
        raise SystemExit(f"converted Trellis GLB contains no {asset_id}_LOD0 mesh object (got: {names})")
    keep_ids = {obj.as_pointer() for obj in keep}

    for obj in sorted(objects, key=lambda item: item.name, reverse=True):
        if obj.type != "MESH" or obj.as_pointer() not in keep_ids:
            bpy.data.objects.remove(obj, do_unlink=True)
    purged = purge_orphaned_import_data()

    keep = sorted(keep, key=lambda item: item.name)
    for index, obj in enumerate(keep):
        suffix = "" if len(keep) == 1 else f"_{index + 1:03d}"
        obj.name = asset_id + "_SOURCE" + suffix
        if obj.data:
            obj.data.name = asset_id + "_source_mesh" + suffix
        obj["trellis_source_lod"] = 0
    return keep if len(keep) > 1 else [keep[0]]


def load_lod0(asset_dir):
    """Validate, convert, import and filter the pinned Trellis raw asset.

    Conversion files live only in an automatically deleted temporary directory.  The raw
    library is opened read-only and its size/mtime are checked again after conversion.
    """
    meta, raw_glb, _reference_png = validate_source(asset_dir)
    asset_id = meta["asset"]
    with tempfile.TemporaryDirectory(prefix=asset_id + "_trellis_") as work:
        converted = convert_for_blender(raw_glb, work)
        imported = import_converted(converted)
    return filter_lod0(imported, asset_id)


def _apply_transforms(objs):
    if bpy.context.object and bpy.context.object.mode != "OBJECT":
        bpy.ops.object.mode_set(mode="OBJECT")
    bpy.ops.object.select_all(action="DESELECT")
    for obj in objs:
        obj.select_set(True)
    bpy.context.view_layer.objects.active = objs[0]
    bpy.ops.object.transform_apply(location=True, rotation=True, scale=True)


def _bounds_after_transform(objs, transform):
    """Exact evaluated world-bounds if an additional world transform were applied."""
    deps = bpy.context.evaluated_depsgraph_get()
    mat = np.array(transform, dtype=np.float64)
    lo = np.full(3, math.inf)
    hi = np.full(3, -math.inf)
    for obj in objs:
        ev = obj.evaluated_get(deps)
        mesh = ev.to_mesh()
        if len(mesh.vertices):
            co = np.empty(len(mesh.vertices) * 3, dtype=np.float32)
            mesh.vertices.foreach_get("co", co)
            world_matrix = np.array(ev.matrix_world, dtype=np.float64)
            world = co.reshape(-1, 3) @ world_matrix[:3, :3].T + world_matrix[:3, 3]
            moved = world @ mat[:3, :3].T + mat[:3, 3]
            lo = np.minimum(lo, moved.min(axis=0))
            hi = np.maximum(hi, moved.max(axis=0))
        ev.to_mesh_clear()
    return Vector(lo), Vector(hi)


def normalize(objs, size_m=None, height=None, min_z=0.0, yaw_deg=0.0, scale=1.0,
              pivot="ground"):
    """Trellis-aware normalization preserving deliberate ground embed or a floating pivot.

    Transforms are applied and the footprint is centred on XY.  With the default
    ``pivot="ground"`` the lowest vertex is placed at exactly ``min_z`` (for the T0 pilots
    a negative embed such as -0.30 m).  Unlike vrmeshy.normalize this never forces z_min
    to zero.  With ``pivot="center"`` the full XYZ bounding-box centre is placed at the
    origin instead; this is intended for floating ships/sky assets and ignores ``min_z``.
    ``size_m`` uses the established Violet Reach largest-to-largest uniform fit;
    ``height`` instead pins the total Z extent.  ``scale`` is an additional uniform
    multiplier and ``yaw_deg`` rotates around Z before centring.  After the final transform
    apply every object has identity transforms and the chosen pivot encoded in its mesh
    vertices.
    """
    if not objs:
        raise ValueError("normalize needs at least one object")
    if size_m is not None and height is not None:
        raise ValueError("normalize accepts size_m or height, not both")
    if not math.isfinite(min_z):
        raise ValueError("min_z must be finite")
    if pivot not in {"ground", "center"}:
        raise ValueError("pivot must be 'ground' or 'center'")
    if not math.isfinite(scale) or scale <= 0:
        raise ValueError("scale must be positive and finite")

    # Measure the exact evaluated vertices after yaw before choosing the scale.  A yawed
    # footprint can be wider than the unrotated bounds; scaling first would otherwise
    # overshoot size_m.  The same exact vertex pass then determines the final translation,
    # so min_z is preserved rather than approximated from bounding-box corners.
    rotation = Matrix.Rotation(math.radians(yaw_deg), 4, "Z")
    rlo, rhi = _bounds_after_transform(objs, rotation)
    dims = [rhi.x - rlo.x, rhi.y - rlo.y, rhi.z - rlo.z]
    if any(v <= 1e-9 for v in dims):
        raise ValueError(f"cannot normalize degenerate bounds {dims}")
    factor = float(scale)
    if size_m is not None:
        target = sorted((float(v) for v in size_m), reverse=True)
        source = sorted(dims, reverse=True)
        if len(target) != 3 or any(v <= 0 for v in target):
            raise ValueError("size_m must contain three positive dimensions")
        factor *= min(t / s for t, s in zip(target, source))
    elif height is not None:
        if float(height) <= 0:
            raise ValueError("height must be positive")
        factor *= float(height) / dims[2]

    rs = rotation @ Matrix.Scale(factor, 4)
    lo, hi = _bounds_after_transform(objs, rs)
    z_offset = min_z - lo.z if pivot == "ground" else -(lo.z + hi.z) / 2
    offset = Vector((-(lo.x + hi.x) / 2, -(lo.y + hi.y) / 2, z_offset))
    matrix = Matrix.Translation(offset) @ rs
    for obj in objs:
        obj.matrix_world = matrix @ obj.matrix_world
    _apply_transforms(objs)
    return objs


def _materials(objs):
    mats = []
    for obj in objs:
        for mat in obj.data.materials:
            if mat and mat.node_tree and mat not in mats:
                mats.append(mat)
    return mats


def _remove_upstream_if_orphaned(node, removed):
    if any(output.links for output in node.outputs):
        return
    upstream = {link.from_node for socket in node.inputs for link in socket.links}
    tree = node.id_data
    tree.nodes.remove(node)
    removed[0] += 1
    for parent in sorted(upstream, key=lambda item: item.name):
        _remove_upstream_if_orphaned(parent, removed)


def clear_emission(objs):
    """Disconnect and prune emission inputs, then force emission strength to zero.

    The Trellis pilots carry a black emission texture.  Removing the orphaned texture node
    prevents that unused 1024² texture from entering the .blend and final export.
    """
    removed = [0]
    for mat in _materials(objs):
        bsdf = mat.node_tree.nodes.get("Principled BSDF")
        if bsdf is None:
            continue
        socket = bsdf.inputs.get("Emission Color") or bsdf.inputs.get("Emission")
        if socket is not None:
            for link in list(socket.links):
                upstream = link.from_node
                mat.node_tree.links.remove(link)
                _remove_upstream_if_orphaned(upstream, removed)
        strength = bsdf.inputs.get("Emission Strength")
        if strength is not None:
            strength.default_value = 0.0
    purge_orphaned_import_data()
    return removed[0]


def force_single_sided(objs):
    """Use backface culling so the glTF exporter writes doubleSided=false."""
    changed = 0
    for mat in _materials(objs):
        if not mat.use_backface_culling:
            mat.use_backface_culling = True
            changed += 1
    return changed


def _upstream_has_image(node, seen=None):
    seen = seen or set()
    if node in seen:
        return False
    seen.add(node)
    if node.type == "TEX_IMAGE" and node.image:
        return True
    return any(_upstream_has_image(link.from_node, seen)
               for socket in node.inputs for link in socket.links)


def enforce_scalar_material_bounds(objs, roughness_min=0.5):
    """Floor non-texture roughness even when glTF import represented the factor with nodes.

    vrmeshy.clamp_material already handles plain sockets and texture-driven roughness.
    Blender's glTF importer can instead represent a scalar factor through converter/math
    nodes.  Those node-only chains cannot be image-clamped, so replace them with the floor;
    chains that ultimately sample a texture are left intact.
    """
    changed = 0
    for mat in _materials(objs):
        bsdf = mat.node_tree.nodes.get("Principled BSDF")
        if bsdf is None:
            continue
        socket = bsdf.inputs["Roughness"]
        if socket.is_linked:
            textured = any(_upstream_has_image(link.from_node) for link in socket.links)
            if not textured:
                for link in list(socket.links):
                    mat.node_tree.links.remove(link)
                socket.default_value = max(float(socket.default_value), roughness_min)
                changed += 1
        else:
            value = max(float(socket.default_value), roughness_min)
            if value != socket.default_value:
                socket.default_value = value
                changed += 1
    return changed


def finish_materials(objs, roughness_min=0.5, metallic=0.0, target_hex=None,
                     grade_strength=0.0, delight=False, delight_radius=0.25,
                     single_sided=True, clear_emission_maps=True):
    """Apply deterministic Trellis material finishing with the shared Meshy helpers.

    Returns small counts/mappings useful for diagnostics.  Texture grading/delighting is
    optional per asset, while metallic/roughness clamping is always applied.  The default
    emission policy is off because ordinary rock/wood props must not bloom.
    """
    result = {"delit": {}, "graded": {}, "clamped": {}, "emission_nodes_removed": 0,
              "single_sided_materials": 0, "scalar_roughness_floored": 0}
    if delight:
        result["delit"] = vrmeshy.delight_basecolor(objs, radius_frac=delight_radius)
    if target_hex and grade_strength:
        result["graded"] = vrmeshy.grade_basecolor(objs, target_hex, strength=grade_strength)
    result["clamped"] = vrmeshy.clamp_material(objs, roughness_min=roughness_min, metallic=metallic)
    result["scalar_roughness_floored"] = enforce_scalar_material_bounds(objs, roughness_min=roughness_min)
    if clear_emission_maps:
        result["emission_nodes_removed"] = clear_emission(objs)
    if single_sided:
        result["single_sided_materials"] = force_single_sided(objs)
    purge_orphaned_import_data()
    return result


def link_source(objs):
    """Move prepared Trellis objects into the project SOURCE collection."""
    return vrmeshy.link_source(objs)


def prepare(asset_dir, size_m=None, height=None, min_z=0.0, yaw_deg=0.0, scale=1.0,
            pivot="ground", loose_fraction=0.002, roughness_min=0.5, metallic=0.0,
            target_hex=None, grade_strength=0.0, delight=False, delight_radius=0.25,
            single_sided=True, link=True):
    """Run the generic first-pass Trellis ingestion pipeline and return SOURCE objects."""
    objs = load_lod0(asset_dir)
    if loose_fraction is not None:
        vrmeshy.drop_loose(objs, min_fraction=loose_fraction)
    normalize(objs, size_m=size_m, height=height, min_z=min_z, yaw_deg=yaw_deg, scale=scale,
              pivot=pivot)
    finish_materials(objs, roughness_min=roughness_min, metallic=metallic,
                     target_hex=target_hex, grade_strength=grade_strength,
                     delight=delight, delight_radius=delight_radius,
                     single_sided=single_sided)
    vrmeshy.fix_normals(objs)
    if link:
        link_source(objs)
    return objs
