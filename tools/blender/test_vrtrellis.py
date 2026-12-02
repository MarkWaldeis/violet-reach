"""blender -b --factory-startup --python tools/blender/test_vrtrellis.py

Synthetic end-to-end test for the Trellis ingestion helpers.  It builds a tiny two-LOD
GLB in a temporary external library, validates provenance/hash enforcement, runs the two
gltf-transform conversion steps, checks LOD0 filtering/orphan cleanup, negative-embed
normalisation, material finishing and SOURCE linking.  No real Trellis or Meshy asset is
needed and nothing is written to the repository.
"""
import hashlib
import json
import os
from pathlib import Path
import sys
import tempfile

import bpy
from mathutils import Vector

sys.path.insert(0, str(Path(__file__).parent))
import vrlib
import vrreview
import vrtrellis

ASSET_ID = "trellis_cube_test"


def clear_blend_data():
    for obj in list(bpy.data.objects):
        bpy.data.objects.remove(obj, do_unlink=True)
    for collection in (bpy.data.meshes, bpy.data.materials, bpy.data.images):
        for datablock in list(collection):
            if datablock.name in {"Render Result", "Viewer Node"}:
                continue
            try:
                collection.remove(datablock)
            except RuntimeError:
                pass


def textured_material(name, rgba):
    mat = bpy.data.materials.new(name)
    mat.use_nodes = True
    bsdf = mat.node_tree.nodes["Principled BSDF"]
    bsdf.inputs["Metallic"].default_value = 0.8
    bsdf.inputs["Roughness"].default_value = 0.2
    img = bpy.data.images.new(name + "_basecolor", 4, 4, alpha=False)
    img.pixels = list(rgba) * 16
    img.pack()
    tex = mat.node_tree.nodes.new("ShaderNodeTexImage")
    tex.image = img
    mat.node_tree.links.new(tex.outputs["Color"], bsdf.inputs["Base Color"])
    return mat


def write_trellis_json(asset_dir, glb_sha, png_sha, override_glb_sha=None, target_lods=(12, 8, 4)):
    meta = {
        "asset": ASSET_ID,
        "source_type": "trellis2",
        "source_glb_sha256": override_glb_sha or glb_sha,
        "source_png_sha256": png_sha,
        "catalog_version": "test",
        "catalog_file": "trellis_asset_catalog.csv",
        "raw_glb_path": "Violet Reach 3D Assets/" + ASSET_ID + ".glb",
        "reference_png_path": "Violet Reach 3D Assets/" + ASSET_ID + ".png",
        "trellis_priority": "A",
        "trellis_batch": "T0",
        "meshy_credits_avoided": 24,
        "meshy_exception": False,
        "source_catalog": {
            "size_m": [2.0, 2.0, 2.0],
            "min_height_m": -0.2,
            "lod_triangles": [12, 12, 12],
        },
        "conversion": {
            "tool": "node web/node_modules/@gltf-transform/cli/bin/cli.js",
            "steps": [
                {"command": "ktxdecompress", "input": "raw_glb", "output": "temp_png.glb"},
                {"command": "dequantize", "input": "temp_png.glb", "output": "temp_blender.glb"},
            ],
        },
        "lod_rebudget": {
            "source_lod_triangles": [12, 12, 12],
            "target_lod_triangles": list(target_lods),
        },
    }
    (asset_dir / "trellis.json").write_text(json.dumps(meta, indent=2) + "\n", encoding="utf-8")


with tempfile.TemporaryDirectory() as work:
    root = Path(work)
    raw_dir = root / "Violet Reach 3D Assets"
    asset_dir = root / ASSET_ID
    raw_dir.mkdir(parents=True)
    asset_dir.mkdir()

    clear_blend_data()
    bpy.ops.mesh.primitive_cube_add(size=2.0, location=(3.0, 2.0, 1.0))
    lod0 = bpy.context.object
    lod0.name = ASSET_ID + "_LOD0"
    lod0.scale = (0.6, 0.4, 0.8)
    lod0.data.materials.append(textured_material(ASSET_ID, (0.7, 0.4, 0.2, 1.0)))
    bpy.ops.mesh.primitive_cube_add(size=1.0, location=(3.0, 2.0, 1.0))
    lod1 = bpy.context.object
    lod1.name = ASSET_ID + "_LOD1"
    lod1.data.materials.append(textured_material(ASSET_ID + "_lod1", (0.1, 0.8, 0.2, 1.0)))
    bpy.ops.object.select_all(action="SELECT")
    raw_glb = raw_dir / (ASSET_ID + ".glb")
    bpy.ops.export_scene.gltf(filepath=str(raw_glb), use_selection=True, export_yup=True)
    raw_png = raw_dir / (ASSET_ID + ".png")
    raw_png.write_bytes(b"synthetic reference png")

    glb_sha = hashlib.sha256(raw_glb.read_bytes()).hexdigest()
    png_sha = hashlib.sha256(raw_png.read_bytes()).hexdigest()
    (root / "trellis_asset_catalog.csv").write_text(
        "asset,sha256,size_x_m,size_y_m,size_z_m,min_height_m,lod_tris\n"
        f"{ASSET_ID},{glb_sha},2.0,2.0,2.0,-0.2,12/12/12\n",
        encoding="utf-8",
    )
    write_trellis_json(asset_dir, glb_sha, png_sha)
    os.environ["VR_TRELLIS_DIR"] = str(root)

    # A tampered hash must stop before conversion/import.
    write_trellis_json(asset_dir, glb_sha, png_sha, override_glb_sha="f" * 64)
    try:
        vrtrellis.validate_source(str(asset_dir))
        raise AssertionError("tampered Trellis sha256 was accepted")
    except SystemExit as exc:
        assert "sha256" in str(exc), exc
    write_trellis_json(asset_dir, glb_sha, png_sha)
    vrtrellis.validate_source(str(asset_dir))
    write_trellis_json(asset_dir, glb_sha, png_sha, target_lods=(12, 8, 4, 2))
    vrtrellis.validate_source(str(asset_dir))
    write_trellis_json(asset_dir, glb_sha, png_sha)

    clear_blend_data()
    objs = vrtrellis.load_lod0(str(asset_dir))
    assert len(objs) == 1
    obj = objs[0]
    assert obj.name == ASSET_ID + "_SOURCE"
    assert not any(o.name.endswith("_LOD1") for o in bpy.data.objects)
    material_names = sorted(m.name for m in bpy.data.materials)
    assert material_names == [ASSET_ID], material_names
    image_names = sorted(i.name for i in bpy.data.images if i.name not in {"Render Result", "Viewer Node"})
    assert image_names == [ASSET_ID + "_basecolor"], image_names

    vrtrellis.normalize(objs, size_m=(1.0, 1.0, 1.0), min_z=-0.25, yaw_deg=30.0)
    lo, hi = vrlib.world_bounds(objs)
    assert abs((lo.x + hi.x) / 2) < 1e-5, (tuple(lo), tuple(hi))
    assert abs((lo.y + hi.y) / 2) < 1e-5, (tuple(lo), tuple(hi))
    assert abs(lo.z + 0.25) < 1e-5, (tuple(lo), tuple(hi))
    assert max(hi.x - lo.x, hi.y - lo.y, hi.z - lo.z) <= 1.0 + 1e-4, (tuple(lo), tuple(hi))
    assert tuple(round(v, 6) for v in obj.location) == (0.0, 0.0, 0.0)
    assert tuple(round(v, 6) for v in obj.scale) == (1.0, 1.0, 1.0)

    result = vrtrellis.finish_materials(objs, roughness_min=0.65, metallic=0.0)
    mat = bpy.data.materials[ASSET_ID]
    bsdf = mat.node_tree.nodes["Principled BSDF"]
    assert bsdf.inputs["Metallic"].default_value == 0.0
    assert bsdf.inputs["Roughness"].default_value >= 0.65 - 1e-5
    assert bsdf.inputs["Emission Strength"].default_value == 0.0
    assert mat.use_backface_culling
    assert result["single_sided_materials"] == 1

    vrtrellis.link_source(objs)
    assert obj in vrlib.source_objects()

    # Regression: target sizing must account for the rotated footprint, not only the
    # unrotated input bounds.  A unit cube yawed by 45° must still fit the unit box.
    bpy.ops.mesh.primitive_cube_add(size=1.0)
    rotated = bpy.context.object
    vrtrellis.normalize([rotated], size_m=(1.0, 1.0, 1.0), min_z=0.0, yaw_deg=45.0)
    rlo, rhi = vrlib.world_bounds([rotated])
    assert max(rhi.x - rlo.x, rhi.y - rlo.y, rhi.z - rlo.z) <= 1.0 + 1e-4, (tuple(rlo), tuple(rhi))

    # Floating/sky assets use a full bounds-centre pivot instead of ground burial: after
    # transform-apply the origin is the centre of the exact XYZ bounds, so z is symmetric.
    bpy.ops.mesh.primitive_cube_add(size=2.0, location=(4.0, -2.0, 7.0))
    floating = bpy.context.object
    vrtrellis.normalize([floating], size_m=(2.0, 2.0, 2.0), pivot="center")
    flo, fhi = vrlib.world_bounds([floating])
    assert abs((flo.x + fhi.x) / 2) < 1e-5, (tuple(flo), tuple(fhi))
    assert abs((flo.y + fhi.y) / 2) < 1e-5, (tuple(flo), tuple(fhi))
    assert abs((flo.z + fhi.z) / 2) < 1e-5, (tuple(flo), tuple(fhi))
    assert abs(flo.z + 1.0) < 1e-5 and abs(fhi.z - 1.0) < 1e-5, (tuple(flo), tuple(fhi))
    try:
        vrtrellis.normalize([floating], pivot="sideways")
        raise AssertionError("invalid pivot mode was accepted")
    except ValueError as exc:
        assert "pivot" in str(exc), exc

    # The review-sheet ground override is explicit and finite; without it the historical
    # z=0/context behaviour is unchanged.
    assert vrreview.ground_z({}, Vector((0, 0, 0)), False) == 0.0
    assert vrreview.ground_z({}, Vector((0, 0, -3.0)), True) == -3.02
    assert vrreview.ground_z({"vr_review_ground_z": -7.5}, Vector((0, 0, -3.0)), False) == -7.5
    try:
        vrreview.ground_z({"vr_review_ground_z": float("nan")}, Vector((0, 0, 0)), False)
        raise AssertionError("non-finite review ground override was accepted")
    except ValueError as exc:
        assert "finite" in str(exc), exc

print("PASS: Trellis validation, conversion, LOD0 filtering, negative-embed/centre-pivot "
      "normalisation, material finishing, review overrides and SOURCE linking")
