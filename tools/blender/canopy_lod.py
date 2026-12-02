"""Spatial foliage proxies sharing the baked leaf atlas; wood has its own budget."""
import math

import bmesh
import bpy
import numpy as np
from mathutils import Vector
from mathutils.bvhtree import BVHTree
from foliage_atlas import FoliageAtlas


CANOPY_ATTRIBUTE = "vr_canopy"


def socket_image(socket, depth=0):
    if socket is None or depth > 8:
        return None
    for link in socket.links:
        node = link.from_node
        if node.type == "TEX_IMAGE" and node.image:
            return node.image
        for input_socket in node.inputs:
            image = socket_image(input_socket, depth + 1)
            if image:
                return image
    return None


def foliage_material(material):
    if not material:
        return False
    if material.get("vrmat_name") == "foliage_leaf":
        return True
    bsdf = material.node_tree.nodes.get("Principled BSDF") if material.node_tree else None
    return bool(bsdf and bsdf.inputs["Alpha"].is_linked and socket_image(bsdf.inputs["Base Color"]))


def foliage_indices(materials):
    return {i for i, material in enumerate(materials) if foliage_material(material)}


def canopy_textures(materials):
    albedo = {}
    occlusion = {}
    for index in foliage_indices(materials):
        material = materials[index]
        bsdf = material.node_tree.nodes.get("Principled BSDF") if material.node_tree else None
        image = socket_image(bsdf.inputs["Base Color"]) if bsdf else None
        if image:
            albedo[image.name] = image
        for node in material.node_tree.nodes if material.node_tree else []:
            if node.type == "GROUP" and node.node_tree and "glTF" in node.node_tree.name:
                image = socket_image(node.inputs.get("Occlusion"))
                if image:
                    occlusion[image.name] = image
    pick = lambda images: next(iter(images.values())) if len(images) == 1 else None
    return pick(albedo), pick(occlusion)


def canopy_emission_strength(materials):
    """Return the shared foliage emission strength, if unambiguous."""
    values = set()
    for index in foliage_indices(materials):
        material = materials[index]
        bsdf = material.node_tree.nodes.get("Principled BSDF") if material.node_tree else None
        if bsdf and bsdf.inputs["Emission Color"].is_linked:
            values.add(round(float(bsdf.inputs["Emission Strength"].default_value), 6))
    return next(iter(values)) if len(values) == 1 else 0.0


def canopy_alpha_cutoff(materials):
    """Return the shared alpha-cutout threshold of foliage materials, if unambiguous."""
    values = set()
    for index in foliage_indices(materials):
        material = materials[index]
        bsdf = material.node_tree.nodes.get("Principled BSDF") if material.node_tree else None
        alpha = bsdf.inputs["Alpha"] if bsdf else None
        for link in alpha.links if alpha and alpha.is_linked else []:
            node = link.from_node
            if node.type == "MATH" and node.operation == "GREATER_THAN":
                values.add(round(float(node.inputs[1].default_value), 6))
    return next(iter(values)) if len(values) == 1 else None


def mark_canopy(obj, materials, min_z_ratio=.2):
    leaves = foliage_indices(materials)
    if not leaves:
        return False
    attribute = obj.data.attributes.new(CANOPY_ATTRIBUTE, "INT", "FACE")
    height = max(v.co.z for v in obj.data.vertices)
    for face, value in zip(obj.data.polygons, attribute.data):
        above = True if min_z_ratio is None else (face.center.z > height * min_z_ratio)
        value.value = int(face.material_index in leaves and above)
    return any(value.value for value in attribute.data)


def restore_vertical_extent(mesh, low, high):
    """Map a simplified trunk back to its pre-simplification vertical extent.

    Edge collapse and clustering both erode thin lower trunks first: a mesh can fit the
    triangle budget while its lowest remaining vertex floats well above the ground.  The
    vertical span is a silhouette/ground-contact constraint, so restore exactly that span
    after simplification.  Only face-referenced vertices define the current span: stray
    vertices are invisible in the exported proxy and must not compress its silhouette.
    This intentionally does not invent detail; it only stops the coarse proxy from losing
    the trunk endpoint that was present in its input.
    """
    if not mesh.vertices or high - low <= 1e-9:
        return
    referenced = {index for face in mesh.polygons for index in face.vertices}
    if not referenced:
        return
    current_low = min(mesh.vertices[index].co.z for index in referenced)
    current_high = max(mesh.vertices[index].co.z for index in referenced)
    current_span = current_high - current_low
    if current_span <= 1e-9:
        return
    scale = (high - low) / current_span
    for vertex in mesh.vertices:
        vertex.co.z = low + (vertex.co.z - current_low) * scale
    mesh.update()


def _orthonormal_basis(rows):
    """Complete PCA/SVD rows to a deterministic orthonormal 3D basis."""
    basis = []

    def add(vector):
        vector = np.array(vector, dtype=float)
        for existing in basis:
            vector -= np.dot(vector, existing) * existing
        length = np.linalg.norm(vector)
        if length <= 1e-9:
            return False
        basis.append(vector / length)
        return len(basis) == 3

    for row in rows:
        if add(row):
            break
    for axis in np.eye(3):
        if len(basis) == 3:
            break
        add(axis)
    basis = np.array(basis)
    for index in range(3):
        pivot = np.argmax(np.abs(basis[index]))
        if basis[index, pivot] < 0:
            basis[index] *= -1
    if np.linalg.det(basis) < 0:
        basis[2] *= -1
    return basis


def _principal_basis(points):
    points = np.asarray(points, dtype=float)
    centred = points - points.mean(axis=0)
    try:
        _, _, rows = np.linalg.svd(centred, full_matrices=False)
    except np.linalg.LinAlgError:
        rows = []
    return _orthonormal_basis(rows)


def _plane_axes(points, cards, seed_angle=0.0, vertical_only=False):
    """Return projection axes for one, two, or three impostor cards.

    The two-card mode uses the PCA main plane and a second plane perpendicular to it,
    or two perpendicular strictly-vertical planes when ``vertical_only`` is set (for
    weeping willow curtains so coarse LOD3 patches never tilt diagonally).
    The three-card mode uses a mutually orthogonal 35.3°-tilted triad rotated per-patch
    by ``seed_angle`` around Z so no card is dead-horizontal and adjacent grid patches
    never align into a parallel waffle/cross-hatch grid from aerial views.
    """
    if cards == 2 and vertical_only:
        c, s = math.cos(seed_angle), math.sin(seed_angle)
        z = np.array([0.0, 0.0, 1.0], dtype=float)
        h1 = np.array([c, s, 0.0], dtype=float)
        h2 = np.array([-s, c, 0.0], dtype=float)
        return [np.vstack([z, h1]), np.vstack([z, h2])]
    if cards in (1, 2):
        basis = _principal_basis(points)
        if cards == 1:
            return [basis[[0, 1]]]
        return [basis[[0, 1]], basis[[0, 2]]]
    # Mutually orthogonal cube-diagonal basis rotated around Z by seed_angle.
    s2 = 1.0 / math.sqrt(2.0)
    s3 = 1.0 / math.sqrt(3.0)
    s6 = 1.0 / math.sqrt(6.0)
    triad = np.array([
        [math.sqrt(2.0 / 3.0), 0.0, s3],
        [-s6, s2, s3],
        [-s6, -s2, s3],
    ], dtype=float)
    if seed_angle:
        c, s = math.cos(seed_angle), math.sin(seed_angle)
        rot = np.array([[c, -s, 0.0], [s, c, 0.0], [0.0, 0.0, 1.0]], dtype=float)
        triad = triad @ rot.T
    return [triad[[0, 1]], triad[[0, 2]], triad[[1, 2]]]


def _simple_trunk_replacement(mesh, name):
    """Replace noisy wood with a clean flared tapered trunk for far LODs.

    Meshy bark is deeply non-manifold; collapsing it to a few dozen triangles produces
    diagonal wedges/flags.  The far-LOD silhouette only needs a grounded, flared trunk
    volume, so measure four height bands from the source wood mesh and transfer UVs via
    BVH projection onto the LOD0 wood surface so baked bark textures match seamlessly.
    """
    source_vertices = np.array([vertex.co[:] for vertex in mesh.vertices], dtype=float)
    if not len(source_vertices):
        return None
    z_low = float(source_vertices[:, 2].min())
    z_high = float(source_vertices[:, 2].max())
    span = max(z_high - z_low, 1e-6)
    lower = source_vertices[source_vertices[:, 2] <= z_low + span * .24]
    if not len(lower):
        lower = source_vertices
    centre_xy = np.median(lower[:, :2], axis=0)

    def band_radius(lo_frac, hi_frac, fallback, q=.82):
        band = source_vertices[(source_vertices[:, 2] >= z_low + span * lo_frac)
                               & (source_vertices[:, 2] <= z_low + span * hi_frac)]
        if len(band) < 6:
            return fallback
        r = np.linalg.norm(band[:, :2] - centre_xy, axis=1)
        return float(np.clip(np.quantile(r, q), .12, 2.2))

    base_r = band_radius(0.0, .10, .45, q=.88)
    r1 = min(base_r, band_radius(.10, .24, base_r * .72, q=.80))
    r2 = min(r1 * 1.05, band_radius(.24, .42, r1 * .76, q=.75))
    r3 = max(.12, min(r2 * .95, r1 * .52))
    z_top = z_low + span * .66
    sides = 6
    ring_z = [z_low, z_low + span * .15, z_low + span * .38, z_top]
    ring_r = [base_r, r1, r2, r3]
    vertices = []
    for z, r in zip(ring_z, ring_r):
        for side in range(sides):
            angle = side / sides * math.tau
            vertices.append((float(centre_xy[0] + math.cos(angle) * r),
                             float(centre_xy[1] + math.sin(angle) * r), float(z)))
    faces = []
    for ring in range(len(ring_z) - 1):
        for side in range(sides):
            a = ring * sides + side
            b = ring * sides + (side + 1) % sides
            c = (ring + 1) * sides + (side + 1) % sides
            d = (ring + 1) * sides + side
            faces.append((a, b, c, d))
    bottom_centre = len(vertices)
    vertices.append((float(centre_xy[0]), float(centre_xy[1]), float(z_low)))
    top_centre = len(vertices)
    vertices.append((float(centre_xy[0]), float(centre_xy[1]), float(z_top)))
    for side in range(sides):
        faces.append((bottom_centre, (side + 1) % sides, side))
        a = (len(ring_z) - 1) * sides + side
        b = (len(ring_z) - 1) * sides + (side + 1) % sides
        faces.append((top_centre, a, b))
    result = bpy.data.meshes.new(name + "_simple_trunk")
    result.from_pydata(vertices, [], faces)
    result.update()
    for material in mesh.materials:
        result.materials.append(material)
    uv = result.uv_layers.new(name="UVMap")
    source_uv = mesh.uv_layers.active
    if source_uv is not None and len(mesh.polygons):
        polygons = [tuple(face.vertices) for face in mesh.polygons]
        bvh = BVHTree.FromPolygons([tuple(map(float, p)) for p in source_vertices], polygons, all_triangles=False, epsilon=0.0)
        # Sample per-face so adjacent vertices never span across disconnected UV atlas islands
        # (which caused dark vertical UV-seam slits on LOD3 simple trunks).
        for face in result.polygons:
            face.use_smooth = len(face.vertices) == 4
            center = tuple(float(v) for v in face.center)
            nearest, _, face_index, _ = bvh.find_nearest(center)
            if nearest is None or face_index is None or face_index >= len(mesh.polygons):
                base_uv = (0.5, 0.5)
            else:
                base_uv = _closest_face_uv(nearest, mesh, int(face_index), source_uv)
            for loop_index in face.loop_indices:
                vpos = tuple(float(v) for v in result.vertices[result.loops[loop_index].vertex_index].co)
                # Project vertex onto the SAME source polygon as the face center for seam-free local UVs
                if face_index is not None and face_index < len(mesh.polygons):
                    uv_pt = _closest_face_uv(vpos, mesh, int(face_index), source_uv)
                    # Clamp tightly around base_uv to stay inside the bark UV island
                    du = max(-.018, min(.018, uv_pt[0] - base_uv[0]))
                    dv = max(-.018, min(.018, uv_pt[1] - base_uv[1]))
                    uv.data[loop_index].uv = (max(0.0, min(1.0, base_uv[0] + du)),
                                              max(0.0, min(1.0, base_uv[1] + dv)))
                else:
                    uv.data[loop_index].uv = base_uv
    else:
        positions = np.array(vertices)
        for face in result.polygons:
            face.use_smooth = len(face.vertices) == 4
            for loop_index in face.loop_indices:
                vertex = positions[result.loops[loop_index].vertex_index]
                theta = math.atan2(vertex[1] - centre_xy[1], vertex[0] - centre_xy[0])
                u = (theta + math.pi) / math.tau
                v = float(np.clip((vertex[2] - z_low) / max(z_top - z_low, 1e-6), 0.0, 1.0))
                uv.data[loop_index].uv = (u, .04 + v * .34)
    return result


def _triangle_barycentric(point, a, b, c):
    a = Vector(a); b = Vector(b); c = Vector(c); point = Vector(point)
    v0 = b - a; v1 = c - a; v2 = point - a
    d00 = v0.dot(v0); d01 = v0.dot(v1); d11 = v1.dot(v1)
    d20 = v2.dot(v0); d21 = v2.dot(v1)
    denom = d00 * d11 - d01 * d01
    if abs(denom) < 1e-12:
        return (1.0, 0.0, 0.0)
    v = (d11 * d20 - d01 * d21) / denom
    w = (d00 * d21 - d01 * d20) / denom
    u = 1.0 - v - w
    return (float(u), float(v), float(w))


def _closest_face_uv(point, mesh, face_index, uv_layer):
    """Interpolate the active UV at the closest point of a source mesh polygon."""
    face = mesh.polygons[face_index]
    indices = list(face.vertices)
    if len(indices) < 3:
        loop = mesh.loops[face.loop_indices[0]]
        return tuple(uv_layer.data[loop.index].uv)
    best = None
    verts = [mesh.vertices[index].co for index in indices]
    for tri in range(1, len(indices) - 1):
        local = (0, tri, tri + 1)
        abc = [verts[i] for i in local]
        # Project to the triangle plane; clamping is not critical because QEM vertices
        # remain very close to the input surface, and fan triangles cover the polygon.
        weights = _triangle_barycentric(point, abc[0], abc[1], abc[2])
        projected = abc[0] * weights[0] + abc[1] * weights[1] + abc[2] * weights[2]
        dist = (Vector(point) - projected).length
        inside = min(weights) >= -1e-5
        score = dist + (0.0 if inside else 10.0)
        if best is None or score < best[0]:
            best = (score, weights, local)
    if best is None:
        return (0.0, 0.0)
    _, weights, local = best
    uvs = []
    for li in local:
        loop_index = next((lp for lp in face.loop_indices if mesh.loops[lp].vertex_index == indices[li]), face.loop_indices[0])
        uvs.append(Vector(uv_layer.data[loop_index].uv))
    uv = uvs[0] * weights[0] + uvs[1] * weights[1] + uvs[2] * weights[2]
    return (float(uv.x), float(uv.y))


def _qem_simplify_wood_preserve_uv(obj, target):
    """QEM wood reduction for Meshy LODs, with UVs transferred from the LOD0 surface.

    fast_simplification preserves the trunk flare and major limbs far better than
    Blender collapse at very low budgets.  It does not carry attributes, so each output
    vertex is projected back onto the input wood surface and inherits interpolated UVs.
    """
    try:
        import fast_simplification
    except ImportError as exc:
        raise RuntimeError("fast_simplification is required for Meshy LOD wood reduction") from exc
    # QEM cannot collapse across the many open boundary loops inherited from Meshy's
    # interwoven bark shells; it stalls around 480 triangles even at high aggression.
    # Close those loops in this disposable LOD copy only (LOD0 keeps small-hole filling
    # and avoids the large fan artifacts), then simplify the closed scaffold.
    bpy.ops.object.select_all(action="DESELECT")
    obj.select_set(True)
    bpy.context.view_layer.objects.active = obj
    bpy.ops.object.mode_set(mode="EDIT")
    bpy.ops.mesh.select_all(action="SELECT")
    bpy.ops.mesh.fill_holes(sides=0)
    bpy.ops.mesh.normals_make_consistent(inside=False)
    bpy.ops.object.mode_set(mode="OBJECT")
    mesh = obj.data
    positions = np.array([vertex.co[:] for vertex in mesh.vertices], dtype=np.float64)
    polygons = [tuple(face.vertices) for face in mesh.polygons]
    triangles = []
    for face in polygons:
        for i in range(1, len(face) - 1):
            triangles.append((face[0], face[i], face[i + 1]))
    if len(triangles) <= target or not triangles:
        return False
    source_mesh = mesh
    source_uv = source_mesh.uv_layers.active
    bvh = BVHTree.FromPolygons([tuple(map(float, p)) for p in positions], polygons, all_triangles=False, epsilon=0.0)
    work_pos = positions
    work_faces = np.array(triangles, dtype=np.int32)
    out_pos = out_faces = None
    for attempt in range(4):
        agg = 7.0 if len(work_faces) / max(int(target), 1) < 8 else 9.0
        out_pos, out_faces = fast_simplification.simplify(
            work_pos, work_faces, target_count=int(target), agg=agg)
        if len(out_faces) <= int(target) * 1.05:
            break
        work_pos = out_pos
        work_faces = np.asarray(out_faces, dtype=np.int32)
    print(f"CANOPY_QEM wood {len(triangles)} → {len(out_faces)} triangles (target {target})", flush=True)
    result = bpy.data.meshes.new(mesh.name + "_wood_qem")
    result.from_pydata([tuple(map(float, p)) for p in out_pos], [], [tuple(map(int, f)) for f in out_faces])
    result.update()
    for material in mesh.materials:
        result.materials.append(material)
    if source_uv is not None:
        uv = result.uv_layers.new(name="UVMap")
        transferred = []
        for point in out_pos:
            nearest, _, face_index, _ = bvh.find_nearest(tuple(map(float, point)))
            if nearest is None or face_index is None or face_index >= len(source_mesh.polygons):
                transferred.append((0.0, 0.0))
            else:
                transferred.append(_closest_face_uv(nearest, source_mesh, int(face_index), source_uv))
        for face in result.polygons:
            face.use_smooth = True
            for loop_index in face.loop_indices:
                uv.data[loop_index].uv = transferred[result.loops[loop_index].vertex_index]
    obj.data = result
    if mesh.users == 0:
        bpy.data.meshes.remove(mesh)
    return True


def _pad_degenerate_span(low, high, points):
    """Keep mathematically valid card quads when a projection axis has zero thickness."""
    extent = float(np.ptp(points, axis=0).max()) if len(points) else 0.0
    minimum = max(extent * 1e-4, 1e-6)
    for axis in range(2):
        if high[axis] - low[axis] < minimum:
            middle = (high[axis] + low[axis]) / 2
            low[axis] = middle - minimum / 2
            high[axis] = middle + minimum / 2
    return low, high


def _kmeans_groups(leaves, limit):
    """Organic deterministic farthest-point + k-means clustering for far-LOD canopy boughs."""
    n = len(leaves)
    if n <= limit:
        return [[leaf] for leaf in leaves]
    pts = np.array([leaf[0] for leaf in leaves], dtype=np.float64)
    k = max(1, int(limit))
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
        d2 = np.sum((pts[:, None, :] - centres[None, :, :]) ** 2, axis=2)
        new_labels = np.argmin(d2, axis=1).astype(np.int32)
        if np.array_equal(new_labels, labels):
            break
        labels = new_labels
        for j in range(k):
            mask = labels == j
            if mask.any():
                centres[j] = pts[mask].mean(axis=0)
    buckets = {}
    for leaf, lab in zip(leaves, labels):
        buckets.setdefault(int(lab), []).append(leaf)
    return list(buckets.values())


def _select_curved_sprigs(leaves, tri_budget):
    """Silhouette-weighted farthest-point spatial subsetting of curved LOD0 sprigs."""
    if not leaves or tri_budget <= 0:
        return []
    centres = np.array([leaf[0] for leaf in leaves], dtype=np.float64)
    crown_centre = np.array([float(np.median(centres[:, 0])),
                             float(np.median(centres[:, 1])),
                             float(np.median(centres[:, 2]))], dtype=np.float64)
    half_ext = np.maximum((centres.max(axis=0) - centres.min(axis=0)) * .5, 1e-3)
    shell = np.linalg.norm((centres - crown_centre) / half_ext, axis=1)
    # Weight each sprig by outer silhouette prominence + area so outer crown stays lush.
    weights = np.array([max(leaf[3], 1e-5) * (0.45 + 1.15 * float(np.clip(s, 0.0, 1.5)))
                        for leaf, s in zip(leaves, shell)], dtype=np.float64)
    tri_counts = [len(leaf[4]) for leaf in leaves]
    total_tris = sum(tri_counts)
    if total_tris <= tri_budget:
        return list(range(len(leaves)))

    selected = []
    used = np.zeros(len(leaves), dtype=bool)
    used_tris = 0
    # Seed with the highest-weight outermost sprig.
    first = int(np.argmax(weights))
    if tri_counts[first] <= tri_budget:
        selected.append(first)
        used[first] = True
        used_tris += tri_counts[first]
        min_d2 = np.sum((centres - centres[first]) ** 2, axis=1)
    else:
        min_d2 = np.ones(len(leaves), dtype=np.float64)

    while True:
        # Score = distance-to-nearest-selected * sqrt(silhouette weight) for blue-noise coverage.
        scores = np.where(used, -1.0, min_d2 * np.sqrt(weights))
        cand = int(np.argmax(scores))
        if scores[cand] < 0.0:
            break
        tc = tri_counts[cand]
        if used_tris + tc <= tri_budget:
            selected.append(cand)
            used[cand] = True
            used_tris += tc
            d2 = np.sum((centres - centres[cand]) ** 2, axis=1)
            min_d2 = np.minimum(min_d2, d2)
            if used_tris + 2 > tri_budget:
                break
        else:
            used[cand] = True
    return selected


def simplify_canopy(obj, target, simplify_wood, source_image, texture_size, planes=3, occlusion=None,
                    alpha_cutoff=.35, supersample=4, emission_strength=0.0, simple_wood=False, qem_wood=False, colour_shade=None, binary_source=False, vertical_only=False):
    if target < 32:
        raise ValueError("Canopy LOD needs at least 32 triangles")
    planes = int(planes)
    if planes not in (1, 2, 3):
        raise ValueError("Canopy LOD planes must be 1, 2 or 3")
    mesh = obj.data
    attribute = mesh.attributes.get(CANOPY_ATTRIBUTE)
    if attribute is None or not any(value.value for value in attribute.data):
        return False
    if mesh.uv_layers.active is None:
        raise ValueError("Canopy LOD needs a baked UV atlas")
    foliage = [face for face in mesh.polygons if attribute.data[face.index].value]
    foliage_mat_index = foliage[0].material_index if foliage else 0
    col_layer = mesh.color_attributes.active_color if mesh.color_attributes else None
    parent = {}

    def root(index):
        parent.setdefault(index, index)
        while parent[index] != index:
            parent[index] = parent[parent[index]]
            index = parent[index]
        return index

    for face in foliage:
        anchor = root(face.vertices[0])
        for index in face.vertices[1:]:
            parent[root(index)] = anchor
    components = {}
    for face in foliage:
        components.setdefault(root(face.vertices[0]), []).append(face)
    leaves = []
    leaf_colors = []
    leaf_normals = []
    uv = mesh.uv_layers.active.data
    mesh.update()
    corner_normals = mesh.corner_normals if hasattr(mesh, "corner_normals") else None
    for faces in components.values():
        indices = sorted({index for face in faces for index in face.vertices})
        coordinates = np.array([mesh.vertices[index].co[:] for index in indices])
        representative = max(faces, key=lambda face: face.area)
        texture = np.array([uv[index].uv[:] for index in list(representative.loop_indices)[:3]])
        triangles = []
        tri_cols = []
        tri_norms = []
        for face in faces:
            for i in range(1, len(face.vertices) - 1):
                corners = [0, i, i + 1]
                triangles.append((np.array([mesh.vertices[face.vertices[j]].co[:] for j in corners]),
                                  np.array([uv[face.loop_indices[j]].uv[:] for j in corners])))
                if col_layer is not None:
                    tri_cols.append([tuple(float(x) for x in col_layer.data[face.loop_indices[j]].color) for j in corners])
                else:
                    tri_cols.append([(1.0, 1.0, 1.0, 1.0)] * 3)
                if corner_normals is not None:
                    tri_norms.append([tuple(float(x) for x in corner_normals[face.loop_indices[j]].vector) for j in corners])
                else:
                    tri_norms.append([tuple(float(x) for x in face.normal) for _ in corners])
        leaves.append((coordinates.mean(axis=0), coordinates, texture,
                       sum(face.area for face in faces), triangles))
        leaf_colors.append(tri_cols)
        leaf_normals.append(tri_norms)
    order = sorted(range(len(leaves)), key=lambda idx: tuple(leaves[idx][0]))
    leaves = [leaves[idx] for idx in order]
    leaf_colors = [leaf_colors[idx] for idx in order]
    leaf_normals = [leaf_normals[idx] for idx in order]
    centres = np.array([leaf[0] for leaf in leaves])
    origin = centres.min(axis=0)
    wood_target = max(18, int(target * (.24 if qem_wood else .2)))
    cards = planes

    def partition(size):
        if size == 0:
            return [[leaf] for leaf in leaves]
        cells = {}
        for leaf in leaves:
            key = tuple(np.floor((leaf[0] - origin) / size).astype(int))
            cells.setdefault(key, []).append(leaf)
        return list(cells.values())

    bm = bmesh.new()
    bm.from_mesh(mesh)
    layer = bm.faces.layers.int[CANOPY_ATTRIBUTE]
    bmesh.ops.delete(bm, geom=[face for face in bm.faces if face[layer]], context="FACES")
    bmesh.ops.delete(bm, geom=[vertex for vertex in bm.verts if not vertex.link_faces], context="VERTS")
    height = max(vertex.co.z for vertex in bm.verts) if bm.verts else 0
    pending = set(bm.verts)
    remove = []
    while pending:
        todo = [pending.pop()]
        component = []
        while todo:
            vertex = todo.pop()
            component.append(vertex)
            for edge in vertex.link_edges:
                other = edge.other_vert(vertex)
                if other in pending:
                    pending.remove(other)
                    todo.append(other)
        coordinates = np.array([vertex.co[:] for vertex in component])
        extent = coordinates.max(axis=0) - coordinates.min(axis=0)
        area = sum(face.calc_area() for face in {face for vertex in component for face in vertex.link_faces})
        length = np.linalg.norm(extent)
        woody = coordinates[:, 2].max() > height * .15 and area > length * height * .006
        ground = area > height * height * .01 and extent[2] < height * .05
        if not woody and not ground:
            remove.extend(component)
    bmesh.ops.delete(bm, geom=remove, context="VERTS")
    bm.to_mesh(mesh)
    bm.free()
    mesh.update()
    wood_low = min((vertex.co.z for vertex in mesh.vertices), default=0.0)
    wood_high = max((vertex.co.z for vertex in mesh.vertices), default=0.0)
    if simple_wood or (qem_wood and wood_target < 72):
        trunk = _simple_trunk_replacement(mesh, obj.name)
        if trunk is not None:
            obj.data = trunk
            if mesh.users == 0:
                bpy.data.meshes.remove(mesh)
            mesh = trunk
        elif qem_wood:
            _qem_simplify_wood_preserve_uv(obj, wood_target)
            mesh = obj.data
            restore_vertical_extent(mesh, wood_low, wood_high)
        else:
            simplify_wood(obj, wood_target)
            mesh = obj.data
            restore_vertical_extent(mesh, wood_low, wood_high)
    elif qem_wood:
        _qem_simplify_wood_preserve_uv(obj, wood_target)
        mesh = obj.data
        restore_vertical_extent(mesh, wood_low, wood_high)
    else:
        simplify_wood(obj, wood_target)
        mesh = obj.data
        restore_vertical_extent(mesh, wood_low, wood_high)
    wood_triangles = sum(len(face.vertices) - 2 for face in mesh.polygons)
    remaining = target - wood_triangles
    crown_centre = np.array([
        float(np.median(centres[:, 0])),
        float(np.median(centres[:, 1])),
        float(np.median(centres[:, 2])),
    ], dtype=float)

    # For mid-distance Meshy tree LODs (LOD1/LOD2, target >= 600), keep the crisp 2048px
    # LOD0 botanical atlas directly on importance-sampled, gently scaled-up curved sprigs!
    # This eliminates blocky ~51px baked impostor clumps, removes LOD0->LOD1 pop, preserves
    # COLOR_0 crown AO + curved silhouettes, and cuts GPU VRAM / GLB size nearly in half.
    if binary_source and qem_wood and target >= 600 and remaining >= 12 and foliage_mat_index < len(mesh.materials):
        selected_indices = _select_curved_sprigs(leaves, remaining)
        if selected_indices:
            total_area = sum(leaf[3] for leaf in leaves)
            kept_area = sum(leaves[idx][3] for idx in selected_indices)
            scale_boost = float(np.clip((total_area / max(kept_area, 1e-6)) ** .36, 1.06, 1.52))
            vertices = [vertex.co[:] for vertex in mesh.vertices]
            faces = [tuple(face.vertices) for face in mesh.polygons]
            wood_mat_index = next((i for i in range(len(mesh.materials)) if i != foliage_mat_index), 0)
            face_mats = [wood_mat_index if face.material_index == foliage_mat_index else face.material_index
                         for face in mesh.polygons]
            texture = [[mesh.uv_layers.active.data[index].uv[:] for index in face.loop_indices]
                       for face in mesh.polygons]
            smooth = [face.use_smooth for face in mesh.polygons]
            wood_faces = len(faces)
            loop_colors = []
            for face in mesh.polygons:
                for _ in face.loop_indices:
                    loop_colors.append((1.0, 1.0, 1.0, 1.0))
            canopy_loop_normals = []

            for idx in selected_indices:
                leaf = leaves[idx]
                c = leaf[0]
                t_cols = leaf_colors[idx]
                t_norms = leaf_normals[idx]
                for (tri_pos, tri_uv), cols, norms in zip(leaf[4], t_cols, t_norms):
                    base = len(vertices)
                    for k in range(3):
                        p = c + (tri_pos[k] - c) * scale_boost
                        vertices.append(tuple(map(float, p)))
                    faces.append((base, base + 1, base + 2))
                    face_mats.append(foliage_mat_index)
                    texture.append([tuple(map(float, tri_uv[k])) for k in range(3)])
                    smooth.append(True)
                    for k in range(3):
                        col = cols[k]
                        loop_colors.append((col[0], col[1], col[2], 1.0))
                        n = np.asarray(norms[k], dtype=float)
                        ln = float(np.linalg.norm(n))
                        if ln < 1e-6:
                            p = c + (tri_pos[k] - c) * scale_boost
                            n = p - crown_centre
                            ln = max(float(np.linalg.norm(n)), 1e-8)
                        canopy_loop_normals.append(tuple(map(float, n / ln)))

            result = bpy.data.meshes.new(mesh.name + "_canopy")
            result.from_pydata(vertices, [], faces)
            result.update()
            for material in mesh.materials:
                result.materials.append(material)
            uv = result.uv_layers.new(name="UVMap")
            attribute = result.attributes.new(CANOPY_ATTRIBUTE, "INT", "FACE")
            col_attr = result.color_attributes.new(name="Col", type="BYTE_COLOR", domain="CORNER")
            result.color_attributes.active_color = col_attr
            lp_cursor = 0
            for face, fmat, coordinates, shading in zip(result.polygons, face_mats, texture, smooth):
                face.use_smooth = shading
                face.material_index = fmat
                attribute.data[face.index].value = int(face.index >= wood_faces)
                for index, coordinate in zip(face.loop_indices, coordinates):
                    uv.data[index].uv = coordinate
                    col_attr.data[index].color = loop_colors[lp_cursor]
                    lp_cursor += 1
            result.update()
            loop_normals = []
            vert_normals = [Vector(v.normal) for v in result.vertices]
            cn_cursor = 0
            for face in result.polygons:
                is_canopy = face.index >= wood_faces
                for lp in face.loop_indices:
                    if is_canopy:
                        loop_normals.append(canopy_loop_normals[cn_cursor])
                        cn_cursor += 1
                    else:
                        vi = result.loops[lp].vertex_index
                        vn = vert_normals[vi] if face.use_smooth else Vector(face.normal)
                        vn = vn.normalized() if vn.length >= 1e-6 else Vector((0.0, 0.0, 1.0))
                        loop_normals.append((float(vn.x), float(vn.y), float(vn.z)))
            result.normals_split_custom_set(loop_normals)
            obj.data = result
            obj["canopy_albedo"] = source_image.name if source_image else ""
            obj["canopy_occlusion"] = occlusion.name if occlusion else ""
            bpy.data.meshes.remove(mesh)
            print(f"CANOPY_LOD {obj.name}: curved sprite-card LOD {len(leaves)} → {len(selected_indices)} sprigs "
                  f"(scale {scale_boost:.2f}x, crisp LOD0 atlas reused)", flush=True)
            return True

    while cards > 1 and remaining // (2 * cards) < 1 and remaining >= 2:
        cards -= 1
    limit = remaining // (2 * cards)
    if limit < 1:
        limit = 1
    if binary_source and qem_wood:
        # Organic k-means bough clustering avoids rigid cubic voxel box boundaries at far LOD3.
        groups = _kmeans_groups(leaves, limit)
    else:
        groups = partition(0)
        if len(groups) > limit:
            low, high = 0.0, max(float(np.ptp(centres, axis=0).max()) * 2, .001)
            for _ in range(24):
                middle = (low + high) / 2
                if len(partition(middle)) > limit:
                    low = middle
                else:
                    high = middle
            groups = partition(high)
    vertices = [vertex.co[:] for vertex in mesh.vertices]
    faces = [tuple(face.vertices) for face in mesh.polygons]
    texture = [[mesh.uv_layers.active.data[index].uv[:] for index in face.loop_indices]
               for face in mesh.polygons]
    smooth = [face.use_smooth for face in mesh.polygons]
    wood_faces = len(faces)
    atlas = FoliageAtlas(obj.name + "_foliage", source_image, texture_size, len(groups) * cards, occlusion,
                         supersample=supersample, alpha_cutoff=alpha_cutoff, emission_strength=emission_strength, colour_shade=colour_shade, binary_source=binary_source)
    for group_idx, group in enumerate(groups):
        points = np.concatenate([leaf[1] for leaf in group])
        centre = (points.min(axis=0) + points.max(axis=0)) / 2
        # Deterministic per-patch yaw breaks up Cartesian grid alignment so aerial views
        # never see a regular waffle/cross-hatch lattice across mid-LOD crowns.
        patch_hash = ((group_idx * 2654435761 + int(round((centre[0] + 100.0) * 97)) * 374761393
                       + int(round((centre[1] + 100.0) * 131)) * 668265263) & 0xFFFF) / 65536.0
        seed_angle = patch_hash * math.tau
        axes = _plane_axes(points, cards, seed_angle=seed_angle, vertical_only=vertical_only)
        for basis in axes:
            projected = (points - centre) @ basis.T
            low, high = projected.min(axis=0), projected.max(axis=0)
            low, high = _pad_degenerate_span(low, high, points)
            offset = len(vertices)
            for x, y in [(low[0], low[1]), (high[0], low[1]), (high[0], high[1]), (low[0], high[1])]:
                vertices.append(tuple(centre + x * basis[0] + y * basis[1]))
            faces.append(tuple(range(offset, offset + 4)))
            texture.append(atlas.add(group, basis, centre, low, high))
            smooth.append(True)
    result = bpy.data.meshes.new(mesh.name + "_canopy")
    result.from_pydata(vertices, [], faces)
    result.update()
    for material in mesh.materials:
        result.materials.append(material)
    canopy_material = len(result.materials)
    result.materials.append(atlas.material())
    uv = result.uv_layers.new(name="UVMap")
    attribute = result.attributes.new(CANOPY_ATTRIBUTE, "INT", "FACE")
    for face, coordinates, shading in zip(result.polygons, texture, smooth):
        face.use_smooth = shading
        face.material_index = canopy_material if face.index >= wood_faces else 0
        attribute.data[face.index].value = int(face.index >= wood_faces)
        for index, coordinate in zip(face.loop_indices, coordinates):
            uv.data[index].uv = coordinate
    # Apply smooth outward-upward spherical canopy normals to LOD foliage cards (matching LOD0
    # volume normals) while keeping wood's own normals intact. This eliminates dark back-facing
    # planar walls that created black waffle/lattice lines on mid-LOD crowns from aerial views.
    result.update()
    loop_normals = []
    vert_normals = [Vector(v.normal) for v in result.vertices]
    for face in result.polygons:
        is_canopy = face.index >= wood_faces
        for lp in face.loop_indices:
            vi = result.loops[lp].vertex_index
            if is_canopy:
                p = np.array(result.vertices[vi].co[:], dtype=float)
                outward = p - crown_centre
                norm = float(np.linalg.norm(outward))
                outward = outward / norm if norm > 1e-6 else np.array([0.0, 0.0, 1.0])
                n = outward * .68 + np.array([0.0, 0.0, .32])
                n /= max(float(np.linalg.norm(n)), 1e-8)
                loop_normals.append(tuple(map(float, n)))
            else:
                vn = vert_normals[vi] if face.use_smooth else Vector(face.normal)
                if vn.length < 1e-6:
                    vn = Vector((0.0, 0.0, 1.0))
                else:
                    vn = vn.normalized()
                loop_normals.append((float(vn.x), float(vn.y), float(vn.z)))
    result.normals_split_custom_set(loop_normals)
    obj.data = result
    obj["canopy_albedo"] = atlas.image.name
    obj["canopy_occlusion"] = atlas.image.name + "_occlusion" if occlusion else ""
    bpy.data.meshes.remove(mesh)
    print(f"CANOPY_LOD {obj.name}: {len(leaves)} leaf components → {len(groups)} patches, {cards} cards/patch", flush=True)
    return True
