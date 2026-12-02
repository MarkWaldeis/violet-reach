"""Violetter Riesenkristall B (crystal_giant_b) — Trellis-2-Kandidat.

Generische Trellis-Aufbereitung über tools/blender/vrtrellis.py: Roh-Hash und Katalog
prüfen, KTX2/Quantisierung temporär umwandeln, nur LOD0 importieren und die duplizierten
LOD1/2-Material-/Textursets verwerfen, auf die Katalogmaße 5,23 × 4,63 × 9,04 m
normalisieren und dabei die vorhandene Einbettung min_z = -0,15 m bewahren.  Die Rohdatei
enthält eine komplett schwarze Emissionstextur; vrtrellis entfernt deren Emissionseingang
und setzt die Stärke auf 0, was hier zusätzlich als Build-Invariante geprüft wird.  Es wird
bewusst nicht gegradet und nicht delightet: Dieselbe Textur/dasselbe Material trägt sowohl
die violetten Kristallfacetten als auch den hellen Steinsockel, und die texturgesteuerte
Roughness erhält diesen beabsichtigten Kontrast.  Nur eine konservative Untergrenze von
0,25 verhindert spiegelnde Nullwerte; Metall bleibt 0,0.  Der erste Draft zeigte im
unteren Kristall-Kontaktbereich helle Rückseiten und kleine schwarze Scanlöcher.  Der
asset-spezifische Eingriff ist daher zweistufig konservativ: Zuerst schließt Blender nur
einfache Scan-Loops entlang ihrer vorhandenen Ränder; verzweigte Spalten bleiben unverändert.
Danach liegt eine sehr dünne, nach innen versetzte Non-Manifold-Solidify-Schale (8 mm)
hinter der Außenfläche und versiegelt die verbleibenden Scanränder als Volumen.  Als kleine
Ergänzung werden nur winzige Flächen mit eindeutig schwarzen Atlas-UVs in sichere Kristall-
oder Steininseln desselben vorhandenen 2048²-BaseColor-Atlas verschoben; Schwarz ist dort
ausschließlich ungenutzter Atlas-Hintergrund, nie eine legitime Oberflächenfarbe.  Es gibt
bewusst keine Convex-Hull- oder Backing-Plugs und keine Retexturierung nicht-schwarzer
äußerer Scan-UVs.
"""
import json
import math
import os

import bmesh
import bpy
import numpy as np
from mathutils import Vector
import vrtrellis

ASSET_DIR = os.path.dirname(os.path.abspath(__file__))
MIN_Z = -0.15
SCAN_SHELL_THICKNESS = 0.008
# Safe texel centres inside large uninterrupted islands of the pinned 2048²
# crystal_giant_b basecolour atlas (measured in Blender UV coordinates).  The atlas
# background is black, so scan-edge/rim faces must not interpolate across island borders.
# Only the tiny faces already sampling that black background ever use these patch centres.
CRYSTAL_UV = (0.6086, 0.5325)
STONE_UV = (0.6956, 0.2332)
SHELL_UV_PATCH_RADIUS = 0.0085


def _topology_stats(obj):
    bm = bmesh.new()
    bm.from_mesh(obj.data)
    stats = {
        "vertices": len(bm.verts),
        "edges": len(bm.edges),
        "faces": len(bm.faces),
        "triangles": sum(len(f.verts) - 2 for f in bm.faces),
        "boundary_edges": sum(1 for e in bm.edges if e.is_boundary),
        "nonmanifold_edges": sum(1 for e in bm.edges if not e.is_manifold),
        "nonmanifold_vertices": sum(1 for v in bm.verts if not v.is_manifold),
    }
    bm.free()
    return stats


def _fill_simple_scan_loops(obj):
    """Fill only the scan holes Blender can close from their own boundary loops.

    Trellis perforations are often branched networks, so this deliberately does not try
    to convex-hull or plug every opening.  Blender's conservative hole fill closes the
    simple loops (small rim-following patches) and leaves complex crevices untouched for
    the thin backing shell.  New black-atlas UVs are retargeted after the shell pass.
    """
    bm = bmesh.new()
    bm.from_mesh(obj.data)
    before = {
        "boundary_edges": sum(1 for e in bm.edges if e.is_boundary),
        "faces": len(bm.faces),
        "triangles": sum(len(f.verts) - 2 for f in bm.faces),
    }
    boundary = [e for e in bm.edges if e.is_boundary]
    result = bmesh.ops.holes_fill(bm, edges=boundary) if boundary else {"faces": []}
    filled_faces = len(result.get("faces", ()))
    bm.to_mesh(obj.data)
    bm.free()
    obj.data.update()

    check = bmesh.new()
    check.from_mesh(obj.data)
    after = {
        "boundary_edges": sum(1 for e in check.edges if e.is_boundary),
        "faces": len(check.faces),
        "triangles": sum(len(f.verts) - 2 for f in check.faces),
    }
    check.free()
    return {"filled_faces": filled_faces, "before": before, "after": after}


def _basecolor_pixels(obj):
    """Return the first base-colour image as a float numpy array for UV classification."""
    for mat in obj.data.materials:
        bsdf = mat.node_tree.nodes.get("Principled BSDF") if mat and mat.node_tree else None
        socket = bsdf.inputs.get("Base Color") if bsdf is not None else None
        if socket is None or not socket.is_linked:
            continue
        for link in socket.links:
            node = link.from_node
            if node.type == "TEX_IMAGE" and node.image:
                image = node.image
                w, h = image.size
                pixels = np.empty(w * h * 4, dtype=np.float32)
                image.pixels.foreach_get(pixels)
                return pixels.reshape((h, w, 4))
    return None


def _texture_class(pixels, uv):
    if pixels is None:
        return "stone"
    h, w = pixels.shape[:2]
    x = min(w - 1, max(0, int(uv.x * w)))
    y = min(h - 1, max(0, int(uv.y * h)))
    r, g, b = (float(v) for v in pixels[y, x, :3])
    if max(r, g, b) < 0.002:
        return "black"
    # Linear-space purple has a much stronger blue channel than the warm grey rock.
    if b > r * 1.22 and b > g * 1.15:
        return "crystal"
    return "stone"


def _apply_scan_shell(obj):
    bpy.ops.object.select_all(action="DESELECT")
    obj.select_set(True)
    bpy.context.view_layer.objects.active = obj
    mod = obj.modifiers.new("trellis_scan_shell", "SOLIDIFY")
    mod.solidify_mode = "NON_MANIFOLD"
    mod.nonmanifold_thickness_mode = "FIXED"
    mod.nonmanifold_boundary_mode = "FLAT"
    mod.nonmanifold_merge_threshold = 0.0002
    mod.thickness = SCAN_SHELL_THICKNESS
    mod.offset = -1.0
    mod.use_rim = True
    bpy.ops.object.modifier_apply(modifier=mod.name)


def _retexture_black_shell_uvs(obj):
    """Move tiny black-atlas UV faces into safe crystal/stone patches.

    The Trellis atlas background is pure black and is never a legitimate surface colour.
    A small number of scan-edge triangles (mostly Solidify rim/interior triangles, plus a
    few equally tiny original rim triangles) interpolate into those black island gaps and
    read as rectangular holes.  Only faces with black UV samples are retargeted; every
    non-black exterior UV is left byte-for-byte untouched.  This is a texture-only scan
    repair and does not flatten or fill the crisp outer scan surface.
    """
    uv_layer = obj.data.uv_layers.active
    if uv_layer is None:
        return {"retargeted_faces": 0, "crystal": 0, "stone": 0}
    pixels = _basecolor_pixels(obj)

    stats = {"retargeted_faces": 0, "crystal": 0, "stone": 0}
    for poly in obj.data.polygons:
        loops = list(poly.loop_indices)
        if not loops:
            continue
        uvs = [uv_layer.data[loop_index].uv.copy() for loop_index in loops]
        centroid = Vector((0.0, 0.0))
        for uv in uvs:
            centroid += uv
        centroid /= len(loops)
        crystal_votes = 0
        stone_votes = 0
        black_votes = 0
        for uv in uvs:
            kind = _texture_class(pixels, uv)
            if kind == "crystal":
                crystal_votes += 1
            elif kind == "stone":
                stone_votes += 1
            else:
                black_votes += 1
        if black_votes == 0 and _texture_class(pixels, centroid) != "black":
            continue
        if crystal_votes > stone_votes:
            kind = "crystal"
        elif stone_votes > crystal_votes:
            kind = "stone"
        else:
            kind = "stone" if poly.center.z < 1.35 else "crystal"
        reference = CRYSTAL_UV if kind == "crystal" else STONE_UV

        max_offset = 0.0
        for uv in uvs:
            max_offset = max(max_offset, math.hypot(uv.x - centroid.x, uv.y - centroid.y))
        scale = min(1.0, SHELL_UV_PATCH_RADIUS / max_offset) if max_offset > 1e-9 else 1.0
        for loop_index, uv in zip(loops, uvs):
            ox = (uv.x - centroid.x) * scale
            oy = (uv.y - centroid.y) * scale
            length = math.hypot(ox, oy)
            if length > SHELL_UV_PATCH_RADIUS:
                shrink = SHELL_UV_PATCH_RADIUS / length
                ox *= shrink
                oy *= shrink
            uv_layer.data[loop_index].uv = (
                min(0.998, max(0.002, reference[0] + ox)),
                min(0.998, max(0.002, reference[1] + oy)),
            )
        stats["retargeted_faces"] += 1
        stats[kind] += 1
    obj.data.update()
    return stats


def _restore_grounding(objs):
    # The inward shell can protrude a few millimetres below the deliberate ground embed
    # around the already buried base.  Clamp only that shell undershoot; the original
    # exterior scan remains unchanged and the ground pivot stays exactly reproducible.
    for obj in objs:
        for vert in obj.data.vertices:
            if vert.co.z < MIN_Z:
                vert.co.z = MIN_Z
        obj.data.update()
    lo_x = lo_y = float("inf")
    hi_x = hi_y = float("-inf")
    for obj in objs:
        for vert in obj.data.vertices:
            co = obj.matrix_world @ vert.co
            lo_x = min(lo_x, co.x)
            hi_x = max(hi_x, co.x)
            lo_y = min(lo_y, co.y)
            hi_y = max(hi_y, co.y)
    centre_x = (lo_x + hi_x) * 0.5
    centre_y = (lo_y + hi_y) * 0.5
    if abs(centre_x) > 1e-8 or abs(centre_y) > 1e-8:
        for obj in objs:
            for vert in obj.data.vertices:
                vert.co.x -= centre_x
                vert.co.y -= centre_y
            obj.data.update()


def _repair_scan_perforations_conservatively(objs):
    before = [_topology_stats(obj) for obj in objs]
    loop_fills = [_fill_simple_scan_loops(obj) for obj in objs]
    for obj in objs:
        _apply_scan_shell(obj)
    shell_uv_repairs = [_retexture_black_shell_uvs(obj) for obj in objs]
    _restore_grounding(objs)
    after = [_topology_stats(obj) for obj in objs]
    print("CRYSTAL_REPAIR", json.dumps({
        "method": "simple_loop_fill+thin_nonmanifold_solidify+black_shell_uv_retarget",
        "thickness_m": SCAN_SHELL_THICKNESS,
        "loop_fills": loop_fills,
        "shell_uv_repairs": shell_uv_repairs,
        "before": before,
        "after": after,
    }, sort_keys=True), flush=True)


def _assert_emission_neutral(objs):
    problems = []
    for obj in objs:
        for mat in obj.data.materials:
            bsdf = mat.node_tree.nodes.get("Principled BSDF") if mat and mat.node_tree else None
            if bsdf is None:
                continue
            socket = bsdf.inputs.get("Emission Color") or bsdf.inputs.get("Emission")
            if socket is not None and socket.is_linked:
                problems.append(mat.name + ": emission input is still linked")
            strength = bsdf.inputs.get("Emission Strength")
            if strength is not None and abs(float(strength.default_value)) > 1e-7:
                problems.append(mat.name + ": emission strength is not zero")
    if problems:
        raise RuntimeError("crystal emission audit failed: " + "; ".join(problems))


def build():
    objs = vrtrellis.prepare(
        ASSET_DIR,
        size_m=(5.23, 4.63, 9.04),
        min_z=-0.15,
        yaw_deg=0.0,
        loose_fraction=0.002,
        roughness_min=0.25,
        metallic=0.0,
        target_hex=None,
        grade_strength=0.0,
        delight=False,
        single_sided=True,
    )
    _repair_scan_perforations_conservatively(objs)
    _assert_emission_neutral(objs)
