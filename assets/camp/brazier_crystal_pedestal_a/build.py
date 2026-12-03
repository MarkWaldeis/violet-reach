"""Kristall-Feuerschale Säule A (brazier_crystal_pedestal_a) — Meshy Klasse B (Statuen-Tal / Dornengang)."""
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

def _grade_stone_and_emit_crystal(objs, stone_hex="#E8DABE", stone_strength=0.40, em_strength=2.4):
    """Shift only low-saturation stone texels toward palette ivory; wire violet crystal emission."""
    h = stone_hex.lstrip("#")
    target = np.array([int(h[i:i + 2], 16) / 255 for i in (0, 2, 4)], dtype=np.float32)
    tgt_hsv = vrmeshy._rgb_to_hsv(target.reshape(1, 1, 3))[0, 0]
    made_base = {}
    for node in vrmeshy._basecolor_image_nodes(objs):
        img = node.image
        if img in made_base:
            continue
        px = vrmeshy._image_pixels(img)
        rgb = px[..., :3]
        hsv = vrmeshy._rgb_to_hsv(rgb)
        stone_mask = np.clip((0.26 - hsv[..., 1]) / 0.12, 0.0, 1.0)
        opaque_stone = (px[..., 3] > 0.5) & (hsv[..., 1] < 0.22)
        if stone_strength > 0.0 and opaque_stone.any():
            sample = hsv[opaque_stone]
            mean_h = math.atan2(np.sin(sample[:, 0] * 2 * math.pi).mean(),
                                np.cos(sample[:, 0] * 2 * math.pi).mean()) / (2 * math.pi) % 1.0
            med_s, med_v = float(np.median(sample[:, 1])), float(np.median(sample[:, 2]))
            dh = ((tgt_hsv[0] - mean_h + 0.5) % 1.0) - 0.5
            w = stone_mask * float(stone_strength)
            hsv[..., 0] = (hsv[..., 0] + dh * w) % 1.0
            hsv[..., 1] = np.clip(hsv[..., 1] + (tgt_hsv[1] - med_s) * w, 0.0, 1.0)
            hsv[..., 2] = np.clip(hsv[..., 2] + (tgt_hsv[2] - med_v) * w, 0.0, 1.0)
            graded_rgb = np.clip(vrmeshy._hsv_to_rgb(hsv), 0.0, 1.0)
            made_base[img] = vrmeshy._replace_image(img, np.concatenate([graded_rgb, px[..., 3:]], -1), "_ivory")
        # Build emissive map isolating bright violet crystal texels
        r, g, b = rgb[..., 0], rgb[..., 1], rgb[..., 2]
        violet_score = np.clip((b - g * 1.12) * 3.0, 0.0, 1.0) * np.clip((r + b - 2.0 * g) * 2.2, 0.0, 1.0) * np.clip((b - 0.26) * 3.5, 0.0, 1.0)
        em = np.zeros_like(px)
        em[..., 0] = np.clip(r * 0.92 + 0.20, 0.0, 1.0) * violet_score
        em[..., 1] = np.clip(g * 0.55 + 0.05, 0.0, 1.0) * violet_score
        em[..., 2] = np.clip(b * 1.10 + 0.22, 0.0, 1.0) * violet_score
        em[..., 3] = 1.0
        em_img = vrmeshy._replace_image(img, em, "_crystal_emit")
        for mat in vrmeshy._materials(objs):
            bsdf = vrmeshy._bsdf(mat)
            if bsdf is None:
                continue
            bc_links = [l.from_node for l in bsdf.inputs["Base Color"].links if l.from_node.type == "TEX_IMAGE" and l.from_node.image is img]
            if not bc_links:
                continue
            if not bsdf.inputs["Emission Color"].is_linked:
                em_node = mat.node_tree.nodes.new("ShaderNodeTexImage")
                em_node.image = em_img
                mat.node_tree.links.new(em_node.outputs["Color"], bsdf.inputs["Emission Color"])
                bsdf.inputs["Emission Strength"].default_value = float(em_strength)
    vrmeshy._swap_images(objs, made_base)


def build():
    objs = vrmeshy.load_raw(ASSET_DIR)
    vrmeshy.drop_loose(objs, min_fraction=0.0005)
    vrmeshy.normalize(objs, height=1.4, yaw_deg=0.0)
    _fill_small_holes(objs, max_edges=24, max_radius=0.14)
    _grade_stone_and_emit_crystal(objs, '#E8DABE', stone_strength=0.0, em_strength=2.8)
    vrmeshy.clamp_material(objs, roughness_min=0.45, metallic=0.0)
    vrmeshy.burial_skirt(objs, depth=0.22)
    vrmeshfix.bury_skirt_below_ground(objs, depth=0.22)
    vrmeshy.fix_normals(objs)
    vrmeshy.link_source(objs)
