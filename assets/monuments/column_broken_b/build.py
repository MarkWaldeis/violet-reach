"""Gefallenes, gebrochenes Säulen-Storytelling-Stück (column_broken_b) — Trellis-2-Aufbereitung.

Generische Trellis-Aufbereitung über tools/blender/vrtrellis.py: Roh-Hash und Katalog
prüfen, KTX2/Quantisierung temporär umwandeln, nur LOD0 importieren und die duplizierten
LOD1/2-Material-/Textursets verwerfen, auf die Katalogmaße 4,88 × 5,50 × 1,74 m
normalisieren und dabei die vorhandene Einbettung min_z = -0,20 m bewahren. Die
gebrochene/erodierte Silhouette und die beabsichtigten Bruchkanten bleiben meshseitig
unverändert; es wird keine Bruchkante rekonstruiert oder geglättet.  Nach dem positionsbasierten
Zusammenfassen der glTF-Eckpunkte enthält der Rohscan offene Scanhaut und einzelne Kanten mit
mehr als zwei anhängenden Flächen.  Diese Überlagerungen werden nicht durch Remeshing oder
Retopologie verwischt: zuerst werden nur solche Mehrfachkanten topologisch aufgespalten, dann
macht Blenders nicht-mannigfaltiger Solidify die dünne Scan-Oberfläche zu einer 2 mm dicken,
geschlossenen Schale.  Dadurch werden isolierte Durchsichten zu flachen, steintexturierten
Vertiefungen statt zu schwarzen Löchern; die äussere Scan-Haut, Silhouette, Rillen, Bruchfugen,
Schnitzerei, Poren, UVs, Texturen, Materialklasse und Bodenverankerung bleiben erhalten. Die BaseColor wird
nur konservativ Richtung monument_white #E8DABE gegradet (Stärke 0,20), ohne Delighting,
damit Rillen, Poren und eingebaute Schattierung erhalten bleiben. Materialfinish: Rauheit
≥ 0,58, Metall 0,0, keine Emission, einseitige Flächen, UVs und Texturen erhalten.
"""
import json
import math
import os
from collections import defaultdict

import bmesh
import bpy
from mathutils import Vector
from mathutils.geometry import tessellate_polygon

import vrtrellis
import vrmeshfix

ASSET_DIR = os.path.dirname(os.path.abspath(__file__))
MIN_Z = -0.20
SCAN_SHELL_THICKNESS = 0.002
HOLE_MAX_LEN = 12
HOLE_MAX_DIAG = 0.07
PATCH_FLOAT_OFFSET = 0.00035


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


def _split_multiple_face_edges(obj):
    """Unweld only edges shared by more than two faces, without moving any geometry."""
    bm = bmesh.new()
    bm.from_mesh(obj.data)
    edges = [e for e in bm.edges if len(e.link_faces) > 2]
    if edges:
        bmesh.ops.split_edges(bm, edges=edges)
        bm.to_mesh(obj.data)
        obj.data.update()
    bm.free()
    return len(edges)


def _enum_boundary_cycles(bm, maxlen, maxdiag):
    """Enumerate deduplicated simple cycles in the boundary-edge graph.

    Small scan holes appear as short simple cycles; the tangled overlap network also
    yields a few larger intertwined ones, so length and spatial diagonal are capped.
    """
    adj = defaultdict(set)
    for e in bm.edges:
        if e.is_boundary:
            a, b = e.verts
            adj[a].add(b)
            adj[b].add(a)
    cycles = []
    seen = set()
    for start in sorted(adj, key=lambda v: v.index):
        path = [start]
        inpath = {start}

        def dfs(cur):
            if len(path) >= maxlen + 1:
                return
            for nb in sorted(adj[cur], key=lambda v: v.index):
                if nb == start and len(path) >= 3:
                    key = frozenset(
                        tuple(sorted((path[i].index, path[(i + 1) % len(path)].index)))
                        for i in range(len(path))
                    )
                    if key not in seen:
                        seen.add(key)
                        cycles.append(path[:])
                elif nb not in inpath and nb.index >= start.index and len(path) < maxlen:
                    if (nb.co - start.co).length <= maxdiag * 1.5:
                        path.append(nb)
                        inpath.add(nb)
                        dfs(nb)
                        inpath.remove(nb)
                        path.pop()

        dfs(start)
    out = []
    for cyc in cycles:
        xs = [v.co.x for v in cyc]
        ys = [v.co.y for v in cyc]
        zs = [v.co.z for v in cyc]
        diag = math.sqrt((max(xs) - min(xs)) ** 2 + (max(ys) - min(ys)) ** 2 + (max(zs) - min(zs)) ** 2)
        if diag <= maxdiag:
            out.append(cyc)
    return out


def _ring_normal(cyc):
    """Outward reference normal for a hole ring: area-weighted normals of adjacent faces."""
    ref = Vector()
    wsum = 0.0
    for v in cyc:
        for e in v.link_edges:
            if not e.is_boundary:
                continue
            for f in e.link_faces:
                w = max(f.calc_area(), 1e-9)
                ref += f.normal * w
                wsum += w
    if wsum and ref.length > 1e-8:
        return ref.normalized()
    n = Vector()
    for i, a in enumerate(cyc):
        b = cyc[(i + 1) % len(cyc)]
        n.x += (a.co.y - b.co.y) * (a.co.z + b.co.z)
        n.y += (a.co.z - b.co.z) * (a.co.x + b.co.x)
        n.z += (a.co.x - b.co.x) * (a.co.y + b.co.y)
    if n.length > 1e-9:
        n.normalize()
    return n


def _cycle_diag(cyc):
    xs = [v.co.x for v in cyc]
    ys = [v.co.y for v in cyc]
    zs = [v.co.z for v in cyc]
    return math.sqrt((max(xs) - min(xs)) ** 2 + (max(ys) - min(ys)) ** 2 + (max(zs) - min(zs)) ** 2)


def _patch_small_holes(obj, maxlen, maxdiag, float_offset):
    """Close small scan holes with UV-carrying, outward-oriented tessellation patches.

    Welded filling is preferred where topology allows it.  Many holes in this scan share
    their rim with backing-sheet faces, so welded creation fails with 'face already
    exists'; those cycles receive a floating patch offset a third of a millimetre outward
    instead, which still covers the see-through cavity completely.  Overlapping duplicate
    cycles of the same hole are skipped so patches do not stack.
    """
    bm = bmesh.new()
    bm.from_mesh(obj.data)
    uv_layer = bm.loops.layers.uv.active
    vert_uv = vrmeshfix._vert_uv_map(bm, uv_layer) if uv_layer is not None else {}
    cycles = _enum_boundary_cycles(bm, maxlen=maxlen, maxdiag=maxdiag)
    cycles.sort(key=lambda c: -_cycle_diag(c))
    used = set()
    rep = {"cycles": len(cycles), "welded": 0, "floated": 0, "overlap_skip": 0,
           "failed": 0, "tris": 0}
    for cyc in cycles:
        keyset = frozenset(v.index for v in cyc)
        if len(keyset & used) / len(keyset) > 0.5:
            rep["overlap_skip"] += 1
            continue
        pts = [v.co.copy() for v in cyc]
        rn = _ring_normal(cyc)
        try:
            tris = tessellate_polygon([[tuple(p) for p in pts]])
        except Exception:
            tris = []
        if not tris:
            tris = [(0, i, i + 1) for i in range(1, len(cyc) - 1)]
        tris = [t for t in tris if len(set(t)) == 3]
        if not tris:
            rep["failed"] += 1
            continue
        welded_ok = False  # overlapping Trellis sheets: independent floating caps stay manifold
        made = []
        for tri in tris:
            vv = [cyc[i] for i in tri]
            try:
                made.append(bm.faces.new(vv))
            except ValueError:
                welded_ok = False
                break
        if welded_ok and made:
            for f in made:
                if f.normal.dot(rn) < 0:
                    f.normal_flip()
                f.smooth = True
                if uv_layer is not None:
                    for lp in f.loops:
                        lp[uv_layer].uv = vert_uv.get(lp.vert, Vector((0.5, 0.5)))
                rep["tris"] += 1
            rep["welded"] += 1
            used |= keyset
            continue
        for f in made:
            if f.is_valid:
                bm.faces.remove(f)
        pverts = []
        src_of = {}
        for i, p in enumerate(pts):
            nv = bm.verts.new(p + rn * float_offset)
            pverts.append(nv)
            src_of[nv] = cyc[i]
        made_f = 0
        for tri in tris:
            try:
                f = bm.faces.new([pverts[i] for i in tri])
            except ValueError:
                continue
            if f.normal.dot(rn) < 0:
                f.normal_flip()
            f.smooth = True
            if uv_layer is not None:
                for lp in f.loops:
                    sv = src_of.get(lp.vert)
                    if sv is not None:
                        lp[uv_layer].uv = vert_uv.get(sv, Vector((0.5, 0.5)))
            made_f += 1
            rep["tris"] += 1
        if made_f:
            rep["floated"] += 1
            used |= keyset
        else:
            rep["failed"] += 1
    bm.to_mesh(obj.data)
    obj.data.update()
    bm.free()
    return rep


def _apply_scan_shell(obj, thickness):
    """Close the open scan surface with Blender's non-manifold solidify solver."""
    bpy.ops.object.select_all(action="DESELECT")
    obj.select_set(True)
    bpy.context.view_layer.objects.active = obj
    mod = obj.modifiers.new("trellis_scan_shell", "SOLIDIFY")
    mod.solidify_mode = "NON_MANIFOLD"
    mod.nonmanifold_thickness_mode = "FIXED"
    mod.nonmanifold_boundary_mode = "FLAT"
    mod.nonmanifold_merge_threshold = 0.0002
    mod.thickness = thickness
    mod.offset = -1.0
    mod.use_rim = True
    bpy.ops.object.modifier_apply(modifier=mod.name)


def _clear_scan_custom_normals(objs):
    """Drop the scan's broken custom split normals.

    The Trellis glTF carries corner normals that shade closed, outward-facing bark as
    black triangles in both clay and color.  The scan is dense enough that plain smooth
    shading keeps every furrow, so the custom data is pure liability.
    """
    cleared = 0
    bpy.ops.object.select_all(action="DESELECT")
    for obj in objs:
        obj.select_set(True)
        bpy.context.view_layer.objects.active = obj
        if obj.data.has_custom_normals:
            bpy.ops.mesh.customdata_custom_splitnormals_clear()
            cleared += 1
        obj.data.update()
        obj.select_set(False)
    return cleared


def _recalculate_shell_normals(objs):
    """Make the closed shell winding consistently outward after solidify."""
    recalculated = 0
    for obj in objs:
        bpy.ops.object.select_all(action="DESELECT")
        obj.select_set(True)
        bpy.context.view_layer.objects.active = obj
        bpy.ops.object.mode_set(mode="EDIT")
        bpy.ops.mesh.select_all(action="SELECT")
        bpy.ops.mesh.normals_make_consistent(inside=False)
        bpy.ops.object.mode_set(mode="OBJECT")
        obj.select_set(False)
        recalculated += 1
    return recalculated


def _restore_grounding(objs, min_z):
    """Restore the catalog embedding after shelling without moving the visible scan skin."""
    for obj in objs:
        for vert in obj.data.vertices:
            if vert.co.z < min_z:
                vert.co.z = min_z
        obj.data.update()
    lo = [float("inf")] * 3
    hi = [float("-inf")] * 3
    for obj in objs:
        for vert in obj.data.vertices:
            co = obj.matrix_world @ vert.co
            for axis in range(3):
                lo[axis] = min(lo[axis], co[axis])
                hi[axis] = max(hi[axis], co[axis])
    centre_x = (lo[0] + hi[0]) * 0.5
    centre_y = (lo[1] + hi[1]) * 0.5
    if abs(centre_x) > 1e-8 or abs(centre_y) > 1e-8:
        for obj in objs:
            for vert in obj.data.vertices:
                vert.co.x -= centre_x
                vert.co.y -= centre_y
            obj.data.update()


def _repair_scan_perforations(objs):
    before = [_topology_stats(obj) for obj in objs]
    split_edges = sum(_split_multiple_face_edges(obj) for obj in objs)
    patches = [_patch_small_holes(obj, HOLE_MAX_LEN, HOLE_MAX_DIAG, PATCH_FLOAT_OFFSET) for obj in objs]
    for obj in objs:
        _apply_scan_shell(obj, SCAN_SHELL_THICKNESS)
    _restore_grounding(objs, MIN_Z)
    cleared = _clear_scan_custom_normals(objs)
    recalculated = _recalculate_shell_normals(objs)
    after = [_topology_stats(obj) for obj in objs]
    print("COLUMN_REPAIR", json.dumps({
        "method": "split_multi_face_edges+hole_cycle_patches+nonmanifold_solidify+clear_custom_normals",
        "thickness_m": SCAN_SHELL_THICKNESS,
        "split_edges": split_edges,
        "hole_max_len": HOLE_MAX_LEN,
        "hole_max_diag_m": HOLE_MAX_DIAG,
        "patches": patches,
        "cleared_custom_normals": cleared,
        "recalculated_shell_normals": recalculated,
        "before": before,
        "after": after,
    }, sort_keys=True), flush=True)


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
        raise RuntimeError("column_broken_b material audit failed: " + "; ".join(problems))


def build():
    objs = vrtrellis.prepare(
        ASSET_DIR,
        size_m=(4.88, 5.50, 1.74),
        min_z=MIN_Z,
        yaw_deg=0.0,
        loose_fraction=0.002,
        roughness_min=0.58,
        metallic=0.0,
        target_hex="#E8DABE",
        grade_strength=0.20,
        delight=False,
        single_sided=True,
    )
    _repair_scan_perforations(objs)
    _assert_material_invariants(objs)
