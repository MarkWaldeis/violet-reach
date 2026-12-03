"""Untertassen-Luftschiff B (Klein) (skyship_saucer_small_a) — Meshy Klasse B (Statuen-Tal / Dornengang)."""
import math
import os

import bmesh
import numpy as np
from mathutils import Vector

import vrmeshy
import vrmeshfix

ASSET_DIR = os.path.dirname(os.path.abspath(__file__))

def _fill_small_holes(objs, max_edges=28, max_radius=0.18):
    """Fill small interior pinhole / seam slits without spanning doorways or banner silhouettes."""
    created = 0
    for o in objs:
        if o.type != "MESH":
            continue
        bm = bmesh.new()
        bm.from_mesh(o.data)
        uv_layer = bm.loops.layers.uv.active
        edge_ref_n = {}
        edge_ref_uv = {}
        for e in bm.edges:
            if e.is_boundary and e.link_faces:
                edge_ref_n[e] = e.link_faces[0].normal.copy()
                if uv_layer is not None:
                    lp = next((l for l in e.link_faces[0].loops if l.vert in e.verts), None)
                    if lp is not None:
                        edge_ref_uv[e] = lp[uv_layer].uv.copy()
        new_faces = []
        for loop in vrmeshfix.boundary_loops(bm):
            if len(loop) > max_edges:
                continue
            pts = np.array([v.co[:] for v in loop], dtype=np.float64)
            c = pts.mean(axis=0)
            if float(np.linalg.norm(pts - c, axis=1).max()) > max_radius:
                continue
            edges = []
            for i, a in enumerate(loop):
                e = bm.edges.get((a, loop[(i + 1) % len(loop)]))
                if e is not None and e.is_boundary:
                    edges.append(e)
            if len(edges) < 3:
                continue
            before = set(bm.faces)
            try:
                bmesh.ops.triangle_fill(bm, edges=edges)
            except Exception:
                try:
                    bm.faces.new(loop)
                except ValueError:
                    continue
            new_faces.extend([f for f in bm.faces if f not in before])
        for f in new_faces:
            fc = f.calc_center_median()
            best_e = None
            best_d = 1e99
            ref_uv = Vector((0.5, 0.5))
            ref_n = Vector((0.0, 0.0, 1.0))
            for e, uv0 in edge_ref_uv.items():
                d = ((e.verts[0].co + e.verts[1].co) * 0.5 - fc).length_squared
                if d < best_d:
                    best_d = d
                    best_e = e
                    ref_uv = uv0
            if best_e is not None and best_e in edge_ref_n:
                ref_n = edge_ref_n[best_e]
            if f.normal.dot(ref_n) < 0.0:
                f.normal_flip()
            if uv_layer is not None:
                c = sum((v.co for v in f.verts), Vector()) / len(f.verts)
                for lp in f.loops:
                    lp[uv_layer].uv = ref_uv + (lp.vert.co - c).xy * 0.0015
        created += len(new_faces)
        bm.to_mesh(o.data)
        o.data.update()
        bm.free()
    return created


def _drop_stray_slivers(objs, max_edge_ratio=0.14, min_area_ratio=1.5e-4):
    """Remove thin stray wire edges and long needle triangles beneath the keel."""
    for o in objs:
        if o.type != "MESH":
            continue
        bm = bmesh.new()
        bm.from_mesh(o.data)
        xs = [v.co.x for v in bm.verts]
        ys = [v.co.y for v in bm.verts]
        zs = [v.co.z for v in bm.verts]
        span = max(max(xs) - min(xs), max(ys) - min(ys), max(zs) - min(zs), 1e-6)
        bad_faces = [
            f for f in bm.faces
            if max(e.calc_length() for e in f.edges) > span * max_edge_ratio
            and f.calc_area() < (span * span) * min_area_ratio
        ]
        if bad_faces:
            bmesh.ops.delete(bm, geom=bad_faces, context="FACES")
        wire_verts = [v for v in bm.verts if not v.link_faces]
        if wire_verts:
            bmesh.ops.delete(bm, geom=wire_verts, context="VERTS")
        bm.to_mesh(o.data)
        o.data.update()
        bm.free()


def build():
    objs = vrmeshy.load_raw(ASSET_DIR)
    vrmeshy.drop_loose(objs, min_fraction=0.01)
    _drop_stray_slivers(objs)
    vrmeshy.normalize(objs, size_m=(12.0, 9.0, 5.2), yaw_deg=0.0)
    _fill_small_holes(objs, max_edges=28, max_radius=0.8)
    vrmeshy.grade_basecolor(objs, '#E8DABE', strength=0.3)
    vrmeshy.clamp_material(objs, roughness_min=0.6, metallic=0.0)
    vrmeshy.fix_normals(objs)
    vrmeshy.link_source(objs)
