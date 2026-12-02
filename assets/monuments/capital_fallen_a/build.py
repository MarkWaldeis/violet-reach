"""Kleines geschnitztes Kapitellfragment (capital_fallen_a) — Trellis-2-Aufbereitung.

Generische Trellis-Aufbereitung über tools/blender/vrtrellis.py: Roh-Hash und Katalog
prüfen, KTX2/Quantisierung temporär umwandeln, nur LOD0 importieren und die duplizierten
LOD1/2-Material-/Textursets verwerfen, auf die Katalogmaße 2,21 × 2,40 × 2,19 m
normalisieren und dabei die vorhandene Einbettung min_z = -0,20 m bewahren. Die
gebrochene/erodierte Silhouette und die beabsichtigten Bruchkanten bleiben meshseitig
unverändert; es wird keine Bruchkante geschlossen oder rekonstruiert. Die BaseColor wird
nur konservativ Richtung monument_white #E8DABE gegradet (Stärke 0,20), ohne Delighting,
damit Schnitzerei, Poren und eingebaute Schattierung erhalten bleiben. Materialfinish:
Rauheit ≥ 0,58, Metall 0,0, keine Emission, einseitige Flächen, UVs und Texturen erhalten.
"""
import os

import bpy

import vrtrellis

ASSET_DIR = os.path.dirname(os.path.abspath(__file__))


def _assert_material_invariants(objs):
    problems = []
    for obj in objs:
        if obj.type != "MESH":
            continue
        if not obj.data.uv_layers:
            problems.append(obj.name + ": missing UV layer")
        for mat in obj.data.materials:
            if not mat or not mat.node_tree:
                continue
            bsdf = mat.node_tree.nodes.get("Principled BSDF")
            if bsdf is None:
                problems.append(mat.name + ": missing Principled BSDF")
                continue
            base = bsdf.inputs.get("Base Color")
            base_textured = base is not None and any(
                link.from_node.type == "TEX_IMAGE" and link.from_node.image
                for link in base.links)
            if not base_textured:
                problems.append(mat.name + ": base color is not texture-backed")
            emission = bsdf.inputs.get("Emission Color") or bsdf.inputs.get("Emission")
            if emission is not None and emission.is_linked:
                problems.append(mat.name + ": emission input is still linked")
            strength = bsdf.inputs.get("Emission Strength")
            if strength is not None and abs(float(strength.default_value)) > 1e-7:
                problems.append(mat.name + ": emission strength is not zero")
            metallic = bsdf.inputs.get("Metallic")
            if metallic is not None and abs(float(metallic.default_value)) > 1e-7:
                problems.append(mat.name + ": metallic is not zero")
            if not mat.use_backface_culling:
                problems.append(mat.name + ": material is not single-sided")
    if problems:
        raise RuntimeError("capital_fallen_a material audit failed: " + "; ".join(problems))


def build():
    objs = vrtrellis.prepare(
        ASSET_DIR,
        size_m=(2.21, 2.40, 2.19),
        min_z=-0.20,
        yaw_deg=0.0,
        loose_fraction=0.002,
        roughness_min=0.58,
        metallic=0.0,
        target_hex="#E8DABE",
        grade_strength=0.20,
        delight=False,
        single_sided=True,
    )
    _assert_material_invariants(objs)
    # The generic close-up camera looks into the plain cylindrical attachment/backing on
    # this nearly cubic fragment.  Aim both detail views at the carved capital face and
    # step slightly back so the review sheet shows the volutes instead of a featureless
    # foreground surface.
    scene = bpy.context.scene
    scene["vr_closeup_upper"] = (-0.48, -0.34, 1.20, 205.0, 12.0, 3.20)
    scene["vr_closeup_base"] = (-0.42, -0.28, 0.62, 215.0, 16.0, 3.00)
