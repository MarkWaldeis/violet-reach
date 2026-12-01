import bpy
import bmesh
import math
import os
from mathutils import Vector, Matrix, Quaternion, Euler

ROOT = r"C:\Users\Mark Waldeis\Desktop\Violet Reach\fps_assets"
MODELS_DIR = os.path.join(ROOT, "models")
BLENDER_DIR = os.path.join(ROOT, "blender")
RENDERS_DIR = os.path.join(ROOT, "renders")
os.makedirs(RENDERS_DIR, exist_ok=True)

ARM_GROUPS = {
    "LeftShoulder", "LeftArm", "LeftForeArm", "LeftHand",
    "RightShoulder", "RightArm", "RightForeArm", "RightHand",
}


def reset_scene():
    bpy.ops.wm.read_factory_settings(use_empty=True)


def mesh_objects(objs=None):
    src = objs if objs is not None else bpy.data.objects
    return [o for o in src if o.type == 'MESH' and not o.name.startswith("Icosphere")]


def world_bbox(objs):
    mins = Vector((1e9, 1e9, 1e9))
    maxs = Vector((-1e9, -1e9, -1e9))
    for o in objs:
        if o.type != 'MESH':
            continue
        for c in o.bound_box:
            wc = o.matrix_world @ Vector(c)
            mins.x = min(mins.x, wc.x)
            mins.y = min(mins.y, wc.y)
            mins.z = min(mins.z, wc.z)
            maxs.x = max(maxs.x, wc.x)
            maxs.y = max(maxs.y, wc.y)
            maxs.z = max(maxs.z, wc.z)
    return mins, maxs


def configure_render(scene, width=1600, height=900):
    try:
        bpy.ops.preferences.addon_enable(module='cycles')
    except Exception:
        pass
    engines = [e.identifier for e in bpy.types.RenderSettings.bl_rna.properties['engine'].enum_items]
    if 'CYCLES' in engines:
        scene.render.engine = 'CYCLES'
        scene.cycles.device = 'CPU'
        scene.cycles.samples = 48
        scene.cycles.use_denoising = True
        try:
            scene.cycles.denoiser = 'OPENIMAGEDENOISE'
        except Exception:
            pass
    else:
        scene.render.engine = 'BLENDER_EEVEE'
        if hasattr(scene, 'eevee'):
            scene.eevee.taa_render_samples = 64

    scene.render.resolution_x = width
    scene.render.resolution_y = height
    scene.render.resolution_percentage = 100
    scene.render.image_settings.file_format = 'PNG'
    vts = [i.identifier for i in scene.view_settings.bl_rna.properties['view_transform'].enum_items]
    scene.view_settings.view_transform = 'AgX' if 'AgX' in vts else 'Filmic'


def setup_world_and_backdrop(scene, name_prefix, bg_rgb=(0.05, 0.055, 0.075), make_floor=True):
    world = bpy.data.worlds.new(f"{name_prefix}_World")
    scene.world = world
    world.use_nodes = True
    nt = world.node_tree
    bg = nt.nodes.get("Background")
    if bg:
        bg.inputs["Color"].default_value = (bg_rgb[0], bg_rgb[1], bg_rgb[2], 1.0)
        bg.inputs["Strength"].default_value = 0.85

    if make_floor:
        # Clean curved studio cyclorama (wide enough to show no edges)
        mesh = bpy.data.meshes.new(f"{name_prefix}_Cyclorama")
        bm = bmesh.new()
        w = 16.0
        rows = [
            ((-w, -6.5, 0.0), (w, -6.5, 0.0)),
            ((-w,  1.4, 0.0), (w,  1.4, 0.0)),
            ((-w,  2.5, 0.45), (w,  2.5, 0.45)),
            ((-w,  3.3, 1.6), (w,  3.3, 1.6)),
            ((-w,  3.6, 9.0), (w,  3.6, 9.0)),
        ]
        bm_rows = [(bm.verts.new(l), bm.verts.new(r)) for l, r in rows]
        for i in range(len(bm_rows) - 1):
            l0, r0 = bm_rows[i]
            l1, r1 = bm_rows[i + 1]
            bm.faces.new([l0, r0, r1, l1])
        bm.to_mesh(mesh)
        bm.free()

        cyc = bpy.data.objects.new(f"{name_prefix}_Cyclorama", mesh)
        scene.collection.objects.link(cyc)
        sub = cyc.modifiers.new("Subsurf", 'SUBSURF')
        sub.levels = 2
        sub.render_levels = 2
        for p in cyc.data.polygons:
            p.use_smooth = True

        mat = bpy.data.materials.new(f"{name_prefix}_StudioMat")
        mat.use_nodes = True
        bsdf = mat.node_tree.nodes.get("Principled BSDF")
        if bsdf:
            bsdf.inputs["Base Color"].default_value = (0.045, 0.048, 0.064, 1.0)
            bsdf.inputs["Roughness"].default_value = 0.78
        cyc.data.materials.append(mat)


def add_area_light(scene, name, location, target, energy, size, color=(1.0, 1.0, 1.0)):
    ldata = bpy.data.lights.new(name=name, type='AREA')
    ldata.energy = energy
    ldata.size = size
    ldata.color = color
    lobj = bpy.data.objects.new(name, ldata)
    scene.collection.objects.link(lobj)
    lobj.location = Vector(location)
    direction = Vector(target) - Vector(location)
    lobj.rotation_mode = 'XYZ'
    lobj.rotation_euler = direction.to_track_quat('-Z', 'Y').to_euler()
    return lobj


def add_camera(scene, name, location, target, lens=50.0):
    cdata = bpy.data.cameras.new(name)
    cdata.lens = lens
    cdata.clip_start = 0.02
    cdata.clip_end = 100.0
    cobj = bpy.data.objects.new(name, cdata)
    scene.collection.objects.link(cobj)
    cobj.location = Vector(location)
    direction = Vector(target) - Vector(location)
    cobj.rotation_mode = 'XYZ'
    cobj.rotation_euler = direction.to_track_quat('-Z', 'Y').to_euler()
    return cobj


def import_into_collection(filepath, col_name):
    before = set(bpy.data.objects)
    bpy.ops.import_scene.gltf(filepath=filepath)
    added = [o for o in bpy.data.objects if o not in before]
    cleaned = []
    for o in added:
        if o.type == 'MESH' and o.name.startswith("Icosphere"):
            bpy.data.objects.remove(o, do_unlink=True)
        else:
            cleaned.append(o)

    col = bpy.data.collections.new(col_name)
    bpy.context.scene.collection.children.link(col)
    for o in cleaned:
        for c in list(o.users_collection):
            c.objects.unlink(o)
        col.objects.link(o)
    return cleaned


def add_pedestal(scene, name, location, radius=0.14, height=0.03):
    mesh = bpy.data.meshes.new(name)
    bm = bmesh.new()
    bmesh.ops.create_cone(bm, cap_ends=True, cap_tris=False, segments=64, radius1=radius, radius2=radius * 0.92, depth=height)
    bm.to_mesh(mesh)
    bm.free()
    obj = bpy.data.objects.new(name, mesh)
    scene.collection.objects.link(obj)
    obj.location = Vector(location)
    for p in obj.data.polygons:
        p.use_smooth = True
    mat = bpy.data.materials.new(f"{name}_Mat")
    mat.use_nodes = True
    bsdf = mat.node_tree.nodes.get("Principled BSDF")
    if bsdf:
        bsdf.inputs["Base Color"].default_value = (0.06, 0.065, 0.085, 1.0)
        bsdf.inputs["Metallic"].default_value = 0.7
        bsdf.inputs["Roughness"].default_value = 0.32
    obj.data.materials.append(mat)
    return obj


def set_root_transform(objs, location, euler_deg):
    for o in objs:
        if o.parent is None:
            o.location = Vector(location)
            o.rotation_mode = 'XYZ'
            o.rotation_euler = Euler(tuple(math.radians(a) for a in euler_deg), 'XYZ')


def two_bone_solve(root_pos, target_pos, L1, L2, pole_hint):
    to_t = target_pos - root_pos
    d = max(1e-4, min(to_t.length, (L1 + L2) * 0.992))
    fwd = to_t.normalized()
    pole_perp = pole_hint - fwd * pole_hint.dot(fwd)
    if pole_perp.length < 1e-4:
        pole_perp = Vector((0, 0, -1))
    else:
        pole_perp.normalize()
    cos_a = max(-1.0, min(1.0, (L1 * L1 + d * d - L2 * L2) / (2.0 * L1 * d)))
    sin_a = math.sqrt(max(0.0, 1.0 - cos_a * cos_a))
    return root_pos + fwd * (L1 * cos_a) + pole_perp * (L1 * sin_a)


def aim_bone_segment(arm, bone_name, child_bone_name, desired_dir_world):
    bpy.context.view_layer.update()
    pb = arm.pose.bones[bone_name]
    cb = arm.pose.bones[child_bone_name]
    p_world = arm.matrix_world @ pb.head
    c_world = arm.matrix_world @ cb.head
    cur_vec = c_world - p_world
    if cur_vec.length < 1e-6:
        return
    cur_dir = cur_vec.normalized()
    des_dir = desired_dir_world.normalized()
    delta_world = cur_dir.rotation_difference(des_dir)
    cur_mat_world = arm.matrix_world @ pb.matrix
    new_mat_world = (
        Matrix.Translation(p_world)
        @ delta_world.to_matrix().to_4x4()
        @ Matrix.Translation(-p_world)
        @ cur_mat_world
    )
    pb.matrix = arm.matrix_world.inverted() @ new_mat_world
    bpy.context.view_layer.update()


def build_showcase_blend():
    reset_scene()

    # ==========================================================
    # SCENE 1: 01_Asset_Lineup
    # ==========================================================
    s1 = bpy.context.scene
    s1.name = "01_Asset_Lineup"
    configure_render(s1)
    setup_world_and_backdrop(s1, "S1", bg_rgb=(0.055, 0.06, 0.08), make_floor=True)

    add_area_light(s1, "S1_Key", (-2.2, -3.4, 2.7), (0.2, 0.0, 0.95), energy=450, size=2.2, color=(1.0, 0.97, 0.93))
    add_area_light(s1, "S1_Fill", (2.8, -2.8, 1.8), (0.2, 0.0, 0.9), energy=220, size=2.6, color=(0.82, 0.9, 1.0))
    add_area_light(s1, "S1_Rim_Violet", (0.1, 2.0, 2.5), (0.1, 0.0, 1.0), energy=320, size=2.4, color=(0.76, 0.45, 1.0))
    add_area_light(s1, "S1_Weapon_Top", (0.55, -0.9, 2.1), (0.55, 0.0, 0.95), energy=110, size=1.3, color=(0.95, 0.97, 1.0))

    # 1. Explorer Full Rigged (Left)
    exp_objs = import_into_collection(os.path.join(MODELS_DIR, "explorer_full_rigged.glb"), "Explorer_Full")
    exp_arm = [o for o in exp_objs if o.type == 'ARMATURE'][0]
    if exp_arm.animation_data:
        exp_arm.animation_data_clear()
    set_root_transform(exp_objs, (-1.02, 0.0, 0.0), (0.0, 0.0, 0.0))

    # 2. Pulse Rifle (Center) - angled slightly toward camera
    rifle_objs = import_into_collection(os.path.join(MODELS_DIR, "weapon_pulse_rifle_game.glb"), "Weapon_Pulse_Rifle")
    set_root_transform(rifle_objs, (0.26, -0.05, 0.98), (4.0, 0.0, 16.0))

    # 3. Crystal Energy Cell (Right-Center)
    cell_objs = import_into_collection(os.path.join(MODELS_DIR, "ammo_crystal_cell_game.glb"), "Ammo_Crystal_Cell")
    set_root_transform(cell_objs, (0.82, -0.05, 0.94), (0.0, 0.0, 22.0))

    # 4. Compact Sidearm (Right)
    pistol_objs = import_into_collection(os.path.join(MODELS_DIR, "weapon_sidearm_game.glb"), "Weapon_Sidearm")
    set_root_transform(pistol_objs, (1.16, -0.05, 0.97), (4.0, 0.0, 18.0))

    # Subtle display plinths
    add_pedestal(s1, "Plinth_Rifle", (0.26, -0.05, 0.72), radius=0.20, height=0.025)
    add_pedestal(s1, "Plinth_Cell", (0.82, -0.05, 0.72), radius=0.08, height=0.025)
    add_pedestal(s1, "Plinth_Pistol", (1.16, -0.05, 0.72), radius=0.12, height=0.025)

    # Cameras in Scene 1
    cam_lineup = add_camera(s1, "Cam_Lineup", (-0.05, -4.55, 1.00), (-0.05, 0.0, 0.90), lens=40.0)
    cam_weapons = add_camera(s1, "Cam_Weapons_Closeup", (0.64, -2.02, 1.03), (0.62, -0.05, 0.95), lens=42.0)
    # Tight close-up on Explorer's right gloved hand + all 5 separated fingers (Explorer at X=-1.02)
    cam_hands = add_camera(s1, "Cam_Hands_Closeup", (-1.75, -0.82, 0.95), (-1.52, -0.07, 1.01), lens=42.0)

    bpy.context.view_layer.update()

    s1.camera = cam_lineup
    s1.render.filepath = os.path.join(RENDERS_DIR, "01_asset_lineup.png")
    bpy.ops.render.render(write_still=True)

    s1.camera = cam_weapons
    s1.render.filepath = os.path.join(RENDERS_DIR, "02_weapons_closeup.png")
    bpy.ops.render.render(write_still=True)

    s1.camera = cam_hands
    s1.render.filepath = os.path.join(RENDERS_DIR, "03_hands_closeup.png")
    bpy.ops.render.render(write_still=True)

    # ==========================================================
    # SCENE 2: 02_FPS_Viewmodel_POV
    # ==========================================================
    s2 = bpy.data.scenes.new("02_FPS_Viewmodel_POV")
    bpy.context.window.scene = s2
    configure_render(s2)
    setup_world_and_backdrop(s2, "S2", bg_rgb=(0.04, 0.05, 0.085), make_floor=False)

    add_area_light(s2, "S2_Key", (0.55, 0.35, 2.2), (-0.14, -0.50, 1.38), energy=90, size=1.4, color=(1.0, 0.97, 0.93))
    add_area_light(s2, "S2_Fill", (-0.85, 0.15, 1.75), (-0.14, -0.50, 1.38), energy=50, size=1.6, color=(0.76, 0.88, 1.0))
    add_area_light(s2, "S2_Violet_Rim", (-0.45, -1.25, 1.75), (-0.14, -0.45, 1.38), energy=120, size=1.0, color=(0.74, 0.38, 1.0))

    fps_objs = import_into_collection(os.path.join(MODELS_DIR, "fps_arms_rigged.glb"), "FPS_Arms_Rigged")
    fps_arm = [o for o in fps_objs if o.type == 'ARMATURE'][0]
    if fps_arm.animation_data:
        fps_arm.animation_data_clear()

    # Pulse Rifle: -X is muzzle in rest. Rotate Z=+70 deg so muzzle points forward-left toward crosshair and crystal side is visible
    fps_rifle_objs = import_into_collection(os.path.join(MODELS_DIR, "weapon_pulse_rifle_game.glb"), "FPS_Pulse_Rifle")
    rifle_pos = Vector((-0.18, -0.68, 1.37))
    set_root_transform(fps_rifle_objs, rifle_pos, (3.0, -5.0, 70.0))

    # FPS Camera at eye level (0, 0.02, 1.54) looking straight downrange (-Y)
    cam_fps = add_camera(s2, "Cam_FPS_POV", (0.0, 0.02, 1.54), (-0.08, -2.0, 1.34), lens=23.0)
    s2.camera = cam_fps

    bpy.context.view_layer.update()

    def bone_head(bname):
        return fps_arm.matrix_world @ fps_arm.pose.bones[bname].head

    r_arm_pos = bone_head("RightArm")
    r_fore_pos = bone_head("RightForeArm")
    r_hand_pos = bone_head("RightHand")
    r_L1 = (r_fore_pos - r_arm_pos).length
    r_L2 = (r_hand_pos - r_fore_pos).length

    l_arm_pos = bone_head("LeftArm")
    l_fore_pos = bone_head("LeftForeArm")
    l_hand_pos = bone_head("LeftHand")
    l_L1 = (l_fore_pos - l_arm_pos).length
    l_L2 = (l_hand_pos - l_fore_pos).length

    # Compute world-space grip & forend targets from rifle_pos & orientation
    rifle_rot = Euler((math.radians(3.0), math.radians(-5.0), math.radians(70.0)), 'XYZ').to_matrix()
    r_grip_target = rifle_pos + rifle_rot @ Vector((0.15, 0.01, -0.09))
    l_forend_target = rifle_pos + rifle_rot @ Vector((-0.11, -0.02, -0.05))

    bpy.context.view_layer.objects.active = fps_arm
    bpy.ops.object.mode_set(mode='POSE')
    for pb in fps_arm.pose.bones:
        pb.rotation_mode = 'QUATERNION'

    # Bring shoulders slightly forward/up into natural FPS stance
    fps_arm.pose.bones["RightShoulder"].rotation_quaternion = Euler((0.0, math.radians(-8), math.radians(-14)), 'XYZ').to_quaternion()
    fps_arm.pose.bones["LeftShoulder"].rotation_quaternion = Euler((0.0, math.radians(10), math.radians(24)), 'XYZ').to_quaternion()
    bpy.context.view_layer.update()

    r_arm_pos = bone_head("RightArm")
    l_arm_pos = bone_head("LeftArm")
    r_elbow = two_bone_solve(r_arm_pos, r_grip_target, r_L1, r_L2, Vector((-0.65, 0.25, -1.0)))
    l_elbow = two_bone_solve(l_arm_pos, l_forend_target, l_L1, l_L2, Vector((0.65, 0.25, -1.0)))

    aim_bone_segment(fps_arm, "RightArm", "RightForeArm", r_elbow - r_arm_pos)
    aim_bone_segment(fps_arm, "RightForeArm", "RightHand", r_grip_target - bone_head("RightForeArm"))
    fps_arm.pose.bones["RightHand"].rotation_quaternion = Euler((math.radians(25), math.radians(-50), math.radians(30)), 'XYZ').to_quaternion()

    aim_bone_segment(fps_arm, "LeftArm", "LeftForeArm", l_elbow - l_arm_pos)
    aim_bone_segment(fps_arm, "LeftForeArm", "LeftHand", l_forend_target - bone_head("LeftForeArm"))
    fps_arm.pose.bones["LeftHand"].rotation_quaternion = Euler((math.radians(-42), math.radians(80), math.radians(-30)), 'XYZ').to_quaternion()

    bpy.ops.object.mode_set(mode='OBJECT')
    bpy.context.view_layer.update()

    s2.render.filepath = os.path.join(RENDERS_DIR, "04_fps_viewmodel_pov.png")
    bpy.ops.render.render(write_still=True)

    bpy.context.window.scene = s1
    bpy.ops.file.pack_all()
    blend_path = os.path.join(BLENDER_DIR, "violet_reach_fps_showcase.blend")
    bpy.ops.wm.save_as_mainfile(filepath=blend_path)
    print(f"[DONE] Rebuilt {blend_path}", flush=True)


if __name__ == "__main__":
    build_showcase_blend()
