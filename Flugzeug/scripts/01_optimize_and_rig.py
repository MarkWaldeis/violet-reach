import bpy
import bmesh
import math
import mathutils
import os

PROJECT_DIR = r"C:\Users\Mark Waldeis\.gemini\antigravity\scratch\transporter-game-asset"
SRC_GLB = r"C:\Users\Mark Waldeis\Downloads\Transporter-v2.glb"
OUT_BLEND = os.path.join(PROJECT_DIR, "blend", "Transporter_GameReady.blend")
CHECKS_DIR = os.path.join(PROJECT_DIR, "checks")

# Ground offset so lowest landing pad sits exactly on Z = 0.0
GROUND_Z_OFFSET = 0.462


def get_mat_index(obj, mat_name_substr):
    for i, slot in enumerate(obj.material_slots):
        if slot.material and mat_name_substr in slot.material.name:
            return i
    return -1


def ensure_material_slot(obj, mat):
    for i, slot in enumerate(obj.material_slots):
        if slot.material == mat:
            return i
    obj.data.materials.append(mat)
    return len(obj.data.materials) - 1


def create_cargo_light_mat():
    mat = bpy.data.materials.get("MAT_CargoBay_Light")
    if mat is None:
        mat = bpy.data.materials.new("MAT_CargoBay_Light")
        mat.use_nodes = True
        bsdf = mat.node_tree.nodes.get("Principled BSDF")
        if bsdf:
            bsdf.inputs["Base Color"].default_value = (1.0, 0.72, 0.35, 1.0)
            if "Emission Color" in bsdf.inputs:
                bsdf.inputs["Emission Color"].default_value = (1.0, 0.68, 0.28, 1.0)
            if "Emission Strength" in bsdf.inputs:
                bsdf.inputs["Emission Strength"].default_value = 6.0
    return mat


def separate_rear_hatch(hull_obj):
    """
    Separate the lower folding rear ramp (SM_RearRamp) and TWO solid side-hinged
    upper rear doors (SM_RearDoor_Port & SM_RearDoor_Starboard) BEFORE decimation,
    without any normal.x hole filter so recessed bevel/panel faces remain intact.
    Clears doorway faces behind the doors and builds a recessed dark cargo bay + trim.
    All coordinates here are already ground-aligned (Z >= 0).
    """
    me = hull_obj.data
    bm = bmesh.new()
    bm.from_mesh(me)
    bm.faces.ensure_lookup_table()
    bm.verts.ensure_lookup_table()
    bm.normal_update()

    # 1) Lower rear ramp
    ramp_face_indices = set()
    for f in bm.faces:
        c = f.calc_center_median()
        if c.x > 0.415 and abs(c.y) <= 0.215 and c.z <= 0.165:
            ramp_face_indices.add(f.index)

    # 2) Port & Starboard bi-fold upper doors (NO normal.x hole filter; split at Y=0.0; stop at Z<=0.455 below tailplane)
    door_port_indices = set()
    door_stbd_indices = set()
    for f in bm.faces:
        if f.index in ramp_face_indices:
            continue
        c = f.calc_center_median()
        if c.x > 0.372 and 0.165 < c.z <= 0.455:
            if -0.176 <= c.y <= 0.0:
                door_port_indices.add(f.index)
            elif 0.0 < c.y <= 0.176:
                door_stbd_indices.add(f.index)

    # 3) Clear doorway blocker faces behind the doors so the interior cargo bay is visible when open
    doorway_clear_indices = set()
    used = ramp_face_indices | door_port_indices | door_stbd_indices
    for f in bm.faces:
        if f.index in used:
            continue
        c = f.calc_center_median()
        if 0.26 < c.x <= 0.43 and abs(c.y) <= 0.170 and 0.168 < c.z <= 0.452:
            doorway_clear_indices.add(f.index)

    print(
        f"Rear separation counts: ramp={len(ramp_face_indices)}, "
        f"door_port={len(door_port_indices)}, door_stbd={len(door_stbd_indices)}, "
        f"doorway_clear={len(doorway_clear_indices)}"
    )

    def build_obj_from_face_indices(name, face_idx_set):
        bm_sub = bmesh.new()
        bm_sub.from_mesh(me)
        bm_sub.faces.ensure_lookup_table()
        to_del = [f for f in bm_sub.faces if f.index not in face_idx_set]
        bmesh.ops.delete(bm_sub, geom=to_del, context='FACES')
        stray = [v for v in bm_sub.verts if not v.link_faces]
        if stray:
            bmesh.ops.delete(bm_sub, geom=stray, context='VERTS')
        new_me = bpy.data.meshes.new(name)
        bm_sub.to_mesh(new_me)
        bm_sub.free()
        for slot in hull_obj.material_slots:
            new_me.materials.append(slot.material)
        new_obj = bpy.data.objects.new(name, new_me)
        bpy.context.scene.collection.objects.link(new_obj)
        return new_obj

    ramp_obj = build_obj_from_face_indices("SM_RearRamp", ramp_face_indices)
    door_port_obj = build_obj_from_face_indices("SM_RearDoor_Port", door_port_indices)
    door_stbd_obj = build_obj_from_face_indices("SM_RearDoor_Starboard", door_stbd_indices)

    # Remove separated and doorway blocker faces from hull
    remove_all = ramp_face_indices | door_port_indices | door_stbd_indices | doorway_clear_indices
    to_del_hull = [f for f in bm.faces if f.index in remove_all]
    bmesh.ops.delete(bm, geom=to_del_hull, context='FACES')
    stray_hull = [v for v in bm.verts if not v.link_faces]
    if stray_hull:
        bmesh.ops.delete(bm, geom=stray_hull, context='VERTS')
    bm.to_mesh(me)
    bm.free()
    me.update()

    # Build recessed Cargo Bay interior + frame trim on hull
    mat_frame = bpy.data.materials.get("Graphit – Rahmen")
    mat_bay = bpy.data.materials.get("Dunkelmetall – Frachtfach")
    mat_edge = bpy.data.materials.get("Abgenutzte Kante")
    mat_light = create_cargo_light_mat()

    bm_bay = bmesh.new()
    idx_bay = ensure_material_slot(hull_obj, mat_bay) if mat_bay else 0
    idx_frame = ensure_material_slot(hull_obj, mat_frame) if mat_frame else 0
    idx_edge = ensure_material_slot(hull_obj, mat_edge) if mat_edge else 0
    idx_light = ensure_material_slot(hull_obj, mat_light)

    def add_box(min_xyz, max_xyz, mat_idx):
        x0, y0, z0 = min_xyz
        x1, y1, z1 = max_xyz
        cx, cy, cz = (x0 + x1) * 0.5, (y0 + y1) * 0.5, (z0 + z1) * 0.5
        sx, sy, sz = (x1 - x0), (y1 - y0), (z1 - z0)
        res = bmesh.ops.create_cube(bm_bay, size=1.0)
        for v in res["verts"]:
            v.co.x = cx + v.co.x * sx
            v.co.y = cy + v.co.y * sy
            v.co.z = cz + v.co.z * sz
            for f in v.link_faces:
                f.material_index = mat_idx

    # Recessed interior walls (X=0.12..0.415, Y=-0.18..0.18, Z=0.155..0.462)
    add_box((0.12, -0.185, 0.155), (0.14, 0.185, 0.462), idx_bay)   # front bulkhead
    add_box((0.12, -0.195, 0.155), (0.415, -0.174, 0.462), idx_bay) # port inner wall
    add_box((0.12, 0.174, 0.155), (0.415, 0.195, 0.462), idx_bay)   # starboard inner wall
    add_box((0.12, -0.185, 0.450), (0.415, 0.185, 0.468), idx_bay)  # ceiling
    add_box((0.12, -0.185, 0.148), (0.415, 0.185, 0.168), idx_bay)  # cargo floor

    # Doorframe trim hiding cut seam cleanly under tailplane
    add_box((0.388, -0.196, 0.155), (0.422, -0.174, 0.468), idx_frame) # left pillar
    add_box((0.388, 0.174, 0.155), (0.422, 0.196, 0.468), idx_frame)   # right pillar
    add_box((0.388, -0.196, 0.452), (0.422, 0.196, 0.468), idx_frame)  # top lintel
    add_box((0.388, -0.196, 0.148), (0.422, 0.196, 0.168), idx_frame)  # bottom sill

    # Floor guide ribs
    for ry in (-0.10, 0.0, 0.10):
        add_box((0.15, ry - 0.012, 0.168), (0.405, ry + 0.012, 0.174), idx_edge)

    # Overhead cargo bay LED strip lights
    for ly in (-0.10, 0.10):
        add_box((0.18, ly - 0.012, 0.444), (0.37, ly + 0.012, 0.450), idx_light)

    bay_me = bpy.data.meshes.new("TEMP_Bay")
    bm_bay.to_mesh(bay_me)
    bm_bay.free()
    bm_hull = bmesh.new()
    bm_hull.from_mesh(me)
    bm_hull.from_mesh(bay_me)
    bm_hull.to_mesh(me)
    bm_hull.free()
    bpy.data.meshes.remove(bay_me)
    me.update()

    return ramp_obj, door_port_obj, door_stbd_obj


def decimate_highpoly_part(obj, target_tris):
    """
    Decimate ONLY vertices belonging exclusively to Mat[0] ('Original – lackiertes Metall'),
    preserving all procedural hard-surface frames/joints/interiors intact.
    """
    me = obj.data
    mat0_idx = get_mat_index(obj, "Original")
    if mat0_idx < 0:
        return

    mat0_polys = [p for p in me.polygons if p.material_index == mat0_idx]
    cur_mat0_tris = sum(len(p.vertices) - 2 for p in mat0_polys)
    if cur_mat0_tris <= target_tris or cur_mat0_tris == 0:
        return

    other_verts = set()
    mat0_verts = set()
    for p in me.polygons:
        if p.material_index == mat0_idx:
            mat0_verts.update(p.vertices)
        else:
            other_verts.update(p.vertices)

    safe_verts = list(mat0_verts - other_verts)
    if not safe_verts:
        safe_verts = list(mat0_verts)

    vg = obj.vertex_groups.new(name="VG_HighPoly")
    vg.add(safe_verts, 1.0, 'REPLACE')

    ratio = max(0.005, min(1.0, target_tris / float(cur_mat0_tris)))
    mod = obj.modifiers.new("Decimate_LOD0", 'DECIMATE')
    mod.decimate_type = 'COLLAPSE'
    mod.ratio = ratio
    mod.vertex_group = vg.name
    mod.use_collapse_triangulate = True

    bpy.context.view_layer.objects.active = obj
    obj.select_set(True)
    bpy.ops.object.modifier_apply(modifier=mod.name)
    obj.select_set(False)

    vg_check = obj.vertex_groups.get("VG_HighPoly")
    if vg_check:
        obj.vertex_groups.remove(vg_check)

    for p in obj.data.polygons:
        p.use_smooth = (p.material_index == mat0_idx)


def main():
    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.import_scene.gltf(filepath=SRC_GLB)

    orig_parent = bpy.data.objects.get("Transporter | Gesamtbewegung")

    rename_map = {
        "Rumpf | Tragflächen | festes Heck": "SM_Transporter_Hull",
        "Triebwerksgondel Backbord": "SM_Nacelle_Port",
        "Triebwerksgondel Steuerbord": "SM_Nacelle_Starboard",
        "Landebein Bug": "SM_Gear_Nose",
        "Landebein achtern Backbord": "SM_Gear_Rear_Port",
        "Landebein achtern Steuerbord": "SM_Gear_Rear_Starboard",
        "Frachttür seitlich": "SM_CargoDoor_Side",
    }

    pivots = {}
    for old_name, new_name in rename_map.items():
        obj = bpy.data.objects[old_name]
        wpos = obj.matrix_world.translation.copy()
        wpos.z += GROUND_Z_OFFSET
        pivots[new_name] = wpos

        mat_world = obj.matrix_world.copy()
        mat_shift = mathutils.Matrix.Translation((0.0, 0.0, GROUND_Z_OFFSET)) @ mat_world
        obj.parent = None
        obj.rotation_mode = 'XYZ'
        obj.data.transform(mat_shift)
        obj.matrix_world = mathutils.Matrix.Identity(4)
        obj.name = new_name
        obj.data.name = new_name

    if orig_parent:
        bpy.data.objects.remove(orig_parent, do_unlink=True)

    hull_obj = bpy.data.objects["SM_Transporter_Hull"]

    # Separate Rear Ramp & Bi-Fold Upper Doors BEFORE decimating
    ramp_obj, door_port_obj, door_stbd_obj = separate_rear_hatch(hull_obj)
    pivots["SM_RearRamp"] = mathutils.Vector((0.415, 0.0, 0.158))
    pivots["SM_RearDoor_Port"] = mathutils.Vector((0.405, -0.175, 0.310))
    pivots["SM_RearDoor_Starboard"] = mathutils.Vector((0.405, 0.175, 0.310))

    print("=== PRE-DECIMATION TRIANGLE COUNTS ===")
    all_parts = list(rename_map.values()) + ["SM_RearRamp", "SM_RearDoor_Port", "SM_RearDoor_Starboard"]
    for name in all_parts:
        o = bpy.data.objects[name]
        t = sum(len(p.vertices) - 2 for p in o.data.polygons)
        print(f"  {name}: {t:,} tris")

    # Selective decimation (~40k total tris LOD0 for crisp hull conduits & details)
    targets = {
        "SM_Transporter_Hull": 22000,
        "SM_Nacelle_Port": 3400,
        "SM_Nacelle_Starboard": 3400,
        "SM_Gear_Nose": 1150,
        "SM_Gear_Rear_Port": 1150,
        "SM_Gear_Rear_Starboard": 1150,
        "SM_RearRamp": 750,
        "SM_RearDoor_Port": 850,
        "SM_RearDoor_Starboard": 850,
    }
    for obj_name, target in targets.items():
        decimate_highpoly_part(bpy.data.objects[obj_name], target)

    # Add clean low-poly Solidify backing to rear ramp and bi-fold doors after decimation
    mat_frame = bpy.data.materials.get("Graphit – Rahmen")
    if mat_frame:
        for door_obj, thickness, offset in [
            (door_port_obj, 0.012, 1.0),
            (door_stbd_obj, 0.012, 1.0),
            (ramp_obj, 0.010, 0.0),
        ]:
            idx_frame = ensure_material_slot(door_obj, mat_frame)
            sol = door_obj.modifiers.new("Solidify", 'SOLIDIFY')
            sol.thickness = thickness
            sol.offset = offset
            sol.material_offset = idx_frame
            sol.material_offset_rim = idx_frame
            bpy.context.view_layer.objects.active = door_obj
            door_obj.select_set(True)
            bpy.ops.object.modifier_apply(modifier=sol.name)
            door_obj.select_set(False)

    side_door = bpy.data.objects["SM_CargoDoor_Side"]
    for p in side_door.data.polygons:
        p.use_smooth = False

    print("=== POST-DECIMATION LOD0 TRIANGLE COUNTS ===")
    total_lod0 = 0
    for name in all_parts:
        o = bpy.data.objects[name]
        t = sum(len(p.vertices) - 2 for p in o.data.polygons)
        total_lod0 += t
        print(f"  {name}: {t:,} tris")
    print(f"  TOTAL LOD0: {total_lod0:,} tris")

    min_z = min((v.co.z for o in bpy.data.objects if o.type == 'MESH' for v in o.data.vertices))
    print(f"Ground alignment min_z = {min_z:.5f}")

    # Resize >2K textures to 2048x2048 and pack
    for img in bpy.data.images:
        w, h = img.size
        if w > 2048 or h > 2048:
            print(f"Resizing texture {img.name}: {w}x{h} -> 2048x2048")
            img.scale(2048, 2048)
        if not img.packed_file:
            img.pack()

    # ==========================================================
    # Build Mechanical Armature ARM_Transporter (IDENTITY AXES!)
    # Bone tail along +Y with roll=0 -> local X,Y,Z == world X,Y,Z
    # ==========================================================
    arm_data = bpy.data.armatures.new("ARM_Transporter")
    arm_obj = bpy.data.objects.new("ARM_Transporter", arm_data)
    arm_obj.rotation_mode = 'XYZ'
    bpy.context.scene.collection.objects.link(arm_obj)
    bpy.context.view_layer.objects.active = arm_obj

    bpy.ops.object.mode_set(mode='EDIT')
    ebones = arm_data.edit_bones

    def add_bone(name, head_xyz, parent_bone=None, length=0.16):
        b = ebones.new(name)
        b.head = mathutils.Vector(head_xyz)
        b.tail = mathutils.Vector(head_xyz) + mathutils.Vector((0.0, length, 0.0))
        b.roll = 0.0
        if parent_bone is not None:
            b.parent = parent_bone
            b.use_connect = False
        return b

    b_root = add_bone("root", (0.0, 0.0, 0.0), None, 0.25)
    b_hull = add_bone("hull", (0.0, 0.0, GROUND_Z_OFFSET), b_root, 0.20)
    add_bone("nacelle_port", pivots["SM_Nacelle_Port"], b_hull)
    add_bone("nacelle_starboard", pivots["SM_Nacelle_Starboard"], b_hull)
    add_bone("gear_nose", pivots["SM_Gear_Nose"], b_hull)
    add_bone("gear_rear_port", pivots["SM_Gear_Rear_Port"], b_hull)
    add_bone("gear_rear_starboard", pivots["SM_Gear_Rear_Starboard"], b_hull)
    add_bone("door_side_port", pivots["SM_CargoDoor_Side"], b_hull)
    add_bone("hatch_rear_ramp", pivots["SM_RearRamp"], b_hull)
    add_bone("hatch_rear_door_port", pivots["SM_RearDoor_Port"], b_hull)
    add_bone("hatch_rear_door_starboard", pivots["SM_RearDoor_Starboard"], b_hull)

    bpy.ops.object.mode_set(mode='POSE')
    for pb in arm_obj.pose.bones:
        pb.rotation_mode = 'XYZ'
    bpy.ops.object.mode_set(mode='OBJECT')

    # Verify bone matrix_local is identity rotation
    m_root = arm_obj.data.bones["root"].matrix_local.to_3x3()
    print("Root bone rotation matrix (must be Identity):", [tuple(round(v, 3) for v in row) for row in m_root])

    mesh_to_bone = {
        "SM_Transporter_Hull": "hull",
        "SM_Nacelle_Port": "nacelle_port",
        "SM_Nacelle_Starboard": "nacelle_starboard",
        "SM_Gear_Nose": "gear_nose",
        "SM_Gear_Rear_Port": "gear_rear_port",
        "SM_Gear_Rear_Starboard": "gear_rear_starboard",
        "SM_CargoDoor_Side": "door_side_port",
        "SM_RearRamp": "hatch_rear_ramp",
        "SM_RearDoor_Port": "hatch_rear_door_port",
        "SM_RearDoor_Starboard": "hatch_rear_door_starboard",
    }

    col_lod0 = bpy.data.collections.new("COL_Transporter_LOD0")
    bpy.context.scene.collection.children.link(col_lod0)
    col_lod0.objects.link(arm_obj)
    bpy.context.scene.collection.objects.unlink(arm_obj)

    for mesh_name, bone_name in mesh_to_bone.items():
        obj = bpy.data.objects[mesh_name]
        obj.parent = arm_obj
        obj.rotation_mode = 'XYZ'
        vg = obj.vertex_groups.new(name=bone_name)
        all_v = [v.index for v in obj.data.vertices]
        vg.add(all_v, 1.0, 'REPLACE')
        mod = obj.modifiers.new("Armature", 'ARMATURE')
        mod.object = arm_obj
        mod.use_vertex_groups = True

        for c in list(obj.users_collection):
            c.objects.unlink(obj)
        col_lod0.objects.link(obj)

    bpy.ops.wm.save_as_mainfile(filepath=OUT_BLEND)
    print(f"Saved rigged LOD0 blend: {OUT_BLEND}")

    # ==========================================================
    # VISUAL QA GATE 1: Render 6 diagnostic poses to checks/
    # ==========================================================
    scene = bpy.context.scene
    scene.render.engine = 'BLENDER_EEVEE'
    scene.render.resolution_x = 960
    scene.render.resolution_y = 600
    scene.render.image_settings.file_format = 'PNG'
    if hasattr(scene.eevee, 'taa_render_samples'):
        scene.eevee.taa_render_samples = 8

    world = bpy.data.worlds.new("QA_World")
    scene.world = world
    bg = world.node_tree.nodes.get("Background")
    if bg:
        bg.inputs[0].default_value = (0.14, 0.17, 0.22, 1.0)
        bg.inputs[1].default_value = 1.2

    for lname, rot_deg, energy in [
        ("QA_SunKey", (55, 0, 45), 3.0),
        ("QA_SunRear", (60, 0, -140), 2.2),
    ]:
        ld = bpy.data.lights.new(lname, type='SUN')
        ld.energy = energy
        lo = bpy.data.objects.new(lname, ld)
        lo.rotation_euler = tuple(math.radians(a) for a in rot_deg)
        scene.collection.objects.link(lo)

    bpy.ops.mesh.primitive_plane_add(size=4.0, location=(0, 0, 0))
    ground = bpy.context.active_object
    ground.name = "QA_Ground"
    gmat = bpy.data.materials.new("QA_GroundMat")
    bsdf = gmat.node_tree.nodes.get("Principled BSDF")
    if bsdf:
        bsdf.inputs["Base Color"].default_value = (0.08, 0.09, 0.11, 1.0)
        bsdf.inputs["Roughness"].default_value = 0.75
    ground.data.materials.append(gmat)

    cam_d = bpy.data.cameras.new("QA_Cam")
    cam_d.lens = 38
    cam = bpy.data.objects.new("QA_Cam", cam_d)
    scene.collection.objects.link(cam)
    scene.camera = cam

    def render_pose(fname, cam_pos, target, pose_dict):
        for pb in arm_obj.pose.bones:
            pb.location = (0, 0, 0)
            pb.rotation_euler = (0, 0, 0)
        for bname, val in pose_dict.items():
            pb = arm_obj.pose.bones[bname]
            if isinstance(val, dict):
                if "rot" in val:
                    pb.rotation_euler = tuple(math.radians(a) for a in val["rot"])
                if "loc" in val:
                    pb.location = tuple(val["loc"])
            else:
                pb.rotation_euler = tuple(math.radians(a) for a in val)
        bpy.context.view_layer.update()
        cam.location = mathutils.Vector(cam_pos)
        cam.rotation_euler = (mathutils.Vector(target) - cam.location).to_track_quat('-Z', 'Y').to_euler()
        scene.render.filepath = os.path.join(CHECKS_DIR, fname)
        bpy.ops.render.render(write_still=True)

    # Check 1: Hero front 3/4 (rear ramp folded closed)
    render_pose(
        "01_lod0_front34.png",
        (-1.85, -1.55, 1.05),
        (0.0, 0.0, 0.42),
        {"hatch_rear_ramp": (0, -118, 0)}
    )
    # Check 2: Rear hatch CLOSED
    render_pose(
        "02_lod0_rear_closed.png",
        (1.65, -0.75, 0.55),
        (0.35, 0.0, 0.30),
        {
            "hatch_rear_ramp": (0, -118, 0),
            "hatch_rear_door_port": (0, 0, 0),
            "hatch_rear_door_starboard": (0, 0, 0),
        }
    )
    # Check 3: Rear hatch OPEN (ramp down to Z=0, bi-fold doors swung outward)
    render_pose(
        "03_lod0_rear_open.png",
        (1.70, -0.78, 0.55),
        (0.35, 0.0, 0.30),
        {
            "hatch_rear_ramp": (0, 14, 0),
            "hatch_rear_door_port": (0, 0, -96),
            "hatch_rear_door_starboard": (0, 0, 96),
        }
    )
    # Check 4: Side cargo door OPEN
    render_pose(
        "04_lod0_sidedoor_open.png",
        (-0.85, -1.75, 0.65),
        (-0.02, -0.25, 0.32),
        {"hatch_rear_ramp": (0, -118, 0), "door_side_port": (105, 0, 0)}
    )
    # Check 5: Cruise flight pose (nacelles back toward +X, gear retracted into belly) 3/4 view
    cruise_pose = {
        "hatch_rear_ramp": (0, -118, 0),
        "nacelle_port": (0, -82, 0),
        "nacelle_starboard": (0, -82, 0),
        "gear_nose": {"rot": (0, 52, 0), "loc": (0.04, 0.0, 0.05)},
        "gear_rear_port": {"rot": (118, 0, 0), "loc": (0.0, 0.06, 0.06)},
        "gear_rear_starboard": {"rot": (-118, 0, 0), "loc": (0.0, -0.06, 0.06)},
    }
    render_pose(
        "05_lod0_cruise_gear_up.png",
        (-1.65, -1.65, 0.35),
        (0.0, 0.0, 0.45),
        cruise_pose
    )
    # Check 6: Cruise flight side profile
    render_pose(
        "06_lod0_cruise_side.png",
        (0.0, -2.25, 0.45),
        (0.0, 0.0, 0.45),
        cruise_pose
    )

    print("QA Gate 1 renders complete.")


if __name__ == "__main__":
    main()
