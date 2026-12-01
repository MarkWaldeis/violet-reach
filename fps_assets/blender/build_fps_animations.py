import bpy
import math
import os
import sys
from mathutils import Vector, Matrix, Euler

ROOT = r"C:\Users\Mark Waldeis\Desktop\Violet Reach\fps_assets"
MODELS_DIR = os.path.join(ROOT, "models")
BLENDER_DIR = os.path.join(ROOT, "blender")
RENDERS_DIR = os.path.join(ROOT, "renders")

FINGER_NAMES = ["Thumb", "Index", "Middle", "Ring", "Pinky"]

READY_POS = Vector((-0.11, -0.34, 1.35))
READY_EULER = (2.0, -5.0, 10.0)


def add_area_light(scene, name, location, target, energy, size, color=(1.0, 1.0, 1.0)):
    ld = bpy.data.lights.new(name, type='AREA')
    ld.energy = energy
    ld.size = size
    ld.color = color
    lo = bpy.data.objects.new(name, ld)
    scene.collection.objects.link(lo)
    lo.location = Vector(location)
    lo.rotation_mode = 'XYZ'
    lo.rotation_euler = (Vector(target) - Vector(location)).to_track_quat('-Z', 'Y').to_euler()
    return lo


def add_camera(scene, name, location, target, lens=24.0):
    cd = bpy.data.cameras.new(name)
    cd.lens = lens
    cd.clip_start = 0.015
    cd.clip_end = 100.0
    co = bpy.data.objects.new(name, cd)
    scene.collection.objects.link(co)
    co.location = Vector(location)
    co.rotation_mode = 'XYZ'
    co.rotation_euler = (Vector(target) - Vector(location)).to_track_quat('-Z', 'Y').to_euler()
    return co


def make_hand_pose_from_axes(arm_obj, side, target_wrist_world, desired_y_dir, desired_z_palm_dir):
    b_rest = arm_obj.data.bones[f"IK_Hand.{side}"]
    rest_mat = arm_obj.matrix_world @ b_rest.matrix_local

    y_ax = desired_y_dir.normalized()
    z_ax = (desired_z_palm_dir - y_ax * desired_z_palm_dir.dot(y_ax)).normalized()
    x_ax = y_ax.cross(z_ax).normalized()
    z_ax = x_ax.cross(y_ax).normalized()

    desired_rot3 = Matrix((x_ax, y_ax, z_ax)).transposed()
    desired_world = Matrix.Translation(target_wrist_world) @ desired_rot3.to_4x4()
    delta = rest_mat.inverted() @ desired_world
    loc, rot_q, _ = delta.decompose()
    return loc, rot_q.to_euler('XYZ')


def set_weapon_pose(arm_obj, world_pos, world_euler_deg):
    b_rest = arm_obj.data.bones["Weapon_Ctrl"]
    rest_mat = arm_obj.matrix_world @ b_rest.matrix_local
    rel_rot = Euler(tuple(math.radians(a) for a in world_euler_deg), 'XYZ').to_matrix().to_4x4()
    desired_world = Matrix.Translation(Vector(world_pos)) @ rest_mat.to_3x3().to_4x4() @ rel_rot
    delta = rest_mat.inverted() @ desired_world
    loc, rot_q, _ = delta.decompose()
    return loc, rot_q.to_euler('XYZ')


def set_ammo_world_pose(arm_obj, world_pos, world_euler_deg):
    """Compute Ammo_Cell_Ctrl local pose relative to evaluated Weapon_Ctrl so Ammo sits at exact world_pos/rot."""
    bpy.context.view_layer.update()
    w_pb = arm_obj.pose.bones["Weapon_Ctrl"]
    a_pb = arm_obj.pose.bones["Ammo_Cell_Ctrl"]
    # Rest relation from Weapon_Ctrl to Ammo_Cell_Ctrl
    w_rest = arm_obj.data.bones["Weapon_Ctrl"].matrix_local
    a_rest = arm_obj.data.bones["Ammo_Cell_Ctrl"].matrix_local
    rest_rel = w_rest.inverted() @ a_rest

    w_world = arm_obj.matrix_world @ w_pb.matrix
    desired_world = Matrix.Translation(Vector(world_pos)) @ Euler(tuple(math.radians(a) for a in world_euler_deg), 'XYZ').to_matrix().to_4x4()
    # a_world = w_world @ rest_rel @ a_basis => a_basis = (w_world @ rest_rel)^-1 @ desired_world
    a_basis = (w_world @ rest_rel).inverted() @ desired_world
    loc, rot_q, _ = a_basis.decompose()
    a_pb.location = loc
    a_pb.rotation_euler = rot_q.to_euler('XYZ')


def set_finger_curls(arm_obj, side, curls_dict):
    for fname, segs in curls_dict.items():
        for idx, degs in enumerate(segs, start=1):
            pb = arm_obj.pose.bones[f"{fname}_{idx:02d}.{side}"]
            pb.rotation_euler = Euler(tuple(math.radians(a) for a in degs), 'XYZ')


def setup_scene():
    bpy.ops.wm.open_mainfile(filepath=os.path.join(BLENDER_DIR, "fps_arms_pro_rig.blend"))
    scene = bpy.context.scene
    scene.render.engine = 'BLENDER_EEVEE'
    scene.render.resolution_x = 1280
    scene.render.resolution_y = 720
    scene.render.fps = 30
    scene.render.image_settings.file_format = 'PNG'

    if scene.world is None:
        scene.world = bpy.data.worlds.new("FPS_Studio_World")
    scene.world.use_nodes = True
    bg = scene.world.node_tree.nodes.get("Background")
    if bg:
        bg.inputs["Color"].default_value = (0.045, 0.052, 0.075, 1.0)
        bg.inputs["Strength"].default_value = 1.0

    arm_obj = bpy.data.objects["ARM_FPS_Arms"]

    # Import Pulse Rifle & attach to Weapon_Ctrl
    before = set(bpy.data.objects)
    bpy.ops.import_scene.gltf(filepath=os.path.join(MODELS_DIR, "weapon_pulse_rifle_game.glb"))
    rifle_objs = [o for o in bpy.data.objects if o not in before]
    rifle_mesh = [o for o in rifle_objs if o.type == 'MESH'][0]
    rifle_mesh.name = "Weapon_Pulse_Rifle"
    for o in list(rifle_objs):
        if o != rifle_mesh:
            bpy.data.objects.remove(o, do_unlink=True)

    rifle_mesh.parent = arm_obj
    rifle_mesh.parent_type = 'BONE'
    rifle_mesh.parent_bone = 'Weapon_Ctrl'
    rifle_mesh.matrix_parent_inverse = Matrix.Identity(4)
    rifle_mesh.location = Vector((0.0, -0.15, 0.0))
    rifle_mesh.rotation_mode = 'XYZ'
    rifle_mesh.rotation_euler = Euler((0.0, 0.0, math.radians(-90.0)), 'XYZ')

    bpy.context.view_layer.update()
    muzzle_w = rifle_mesh.matrix_world @ Vector((-0.39, 0.0, 0.0))
    stock_w = rifle_mesh.matrix_world @ Vector((0.39, 0.0, 0.0))
    if muzzle_w.y >= stock_w.y:
        raise RuntimeError("Rifle orientation inverted!")

    # Import Ammo Crystal Cell & attach to Ammo_Cell_Ctrl
    before = set(bpy.data.objects)
    bpy.ops.import_scene.gltf(filepath=os.path.join(MODELS_DIR, "ammo_crystal_cell_game.glb"))
    cell_objs = [o for o in bpy.data.objects if o not in before]
    cell_mesh = [o for o in cell_objs if o.type == 'MESH'][0]
    cell_mesh.name = "Ammo_Crystal_Cell"
    for o in list(cell_objs):
        if o != cell_mesh:
            bpy.data.objects.remove(o, do_unlink=True)

    cell_mesh.parent = arm_obj
    cell_mesh.parent_type = 'BONE'
    cell_mesh.parent_bone = 'Ammo_Cell_Ctrl'
    cell_mesh.matrix_parent_inverse = Matrix.Identity(4)
    cell_mesh.scale = Vector((0.55, 0.55, 0.55))
    cell_mesh.location = Vector((0.0, -0.115, 0.02))
    cell_mesh.rotation_mode = 'XYZ'
    cell_mesh.rotation_euler = Euler((0.0, 0.0, math.radians(90.0)), 'XYZ')

    # Studio Lights
    add_area_light(scene, "FPS_Key", (0.55, 0.35, 2.2), (-0.10, -0.42, 1.35), 65, 1.4, (1.0, 0.97, 0.94))
    add_area_light(scene, "FPS_Fill", (-0.85, 0.15, 1.7), (-0.10, -0.42, 1.35), 38, 1.6, (0.78, 0.88, 1.0))
    add_area_light(scene, "FPS_Rim_Violet", (-0.28, -1.15, 1.75), (-0.10, -0.35, 1.35), 95, 1.0, (0.76, 0.42, 1.0))

    # FPS Camera placed cleanly in front of shoulder caps (zero shoulder clipping!) with 21mm wide FPS lens
    cam_fps = add_camera(scene, "Cam_FPS_POV", (0.0, -0.02, 1.55), (-0.06, -2.0, 1.35), lens=21.0)
    add_camera(scene, "Cam_Overview_34", (0.78, -1.18, 1.56), (-0.06, -0.36, 1.32), lens=34.0)
    scene.camera = cam_fps

    bpy.context.view_layer.update()
    return scene, arm_obj, rifle_mesh, cell_mesh


def apply_ready_pose(arm_obj, weapon_world_pos=READY_POS, weapon_world_euler=READY_EULER, trigger_pull=0.0):
    arm_obj.pose.bones["Root"].location = Vector((0, 0, 0))
    arm_obj.pose.bones["Root"].rotation_euler = Euler((0, 0, 0), 'XYZ')
    arm_obj.pose.bones["Spine_Upper"].rotation_euler = Euler((math.radians(6.0), 0.0, math.radians(-18.0)), 'XYZ')
    arm_obj.pose.bones["Clavicle.L"].rotation_euler = Euler((math.radians(10.0), math.radians(-26.0), math.radians(-16.0)), 'XYZ')
    arm_obj.pose.bones["Clavicle.R"].rotation_euler = Euler((math.radians(4.0), math.radians(6.0), math.radians(6.0)), 'XYZ')

    w_loc, w_rot = set_weapon_pose(arm_obj, weapon_world_pos, weapon_world_euler)
    arm_obj.pose.bones["Weapon_Ctrl"].location = w_loc
    arm_obj.pose.bones["Weapon_Ctrl"].rotation_euler = w_rot
    arm_obj.pose.bones["Ammo_Cell_Ctrl"].location = Vector((0, 0, 0))
    arm_obj.pose.bones["Ammo_Cell_Ctrl"].rotation_euler = Euler((0, 0, 0), 'XYZ')

    bpy.context.view_layer.update()
    w_bone_world = arm_obj.matrix_world @ arm_obj.pose.bones["Weapon_Ctrl"].matrix

    r_wrist_world = w_bone_world @ Vector((0.028, -0.175, -0.082))
    r_knuckle_dir = (w_bone_world.to_3x3() @ Vector((-0.65, 0.65, -0.39))).normalized()
    r_palm_dir = (w_bone_world.to_3x3() @ Vector((-0.94, 0.28, 0.18))).normalized()
    r_loc, r_rot = make_hand_pose_from_axes(arm_obj, "R", r_wrist_world, r_knuckle_dir, r_palm_dir)

    l_wrist_world = w_bone_world @ Vector((-0.026, 0.085, -0.078))
    l_knuckle_dir = (w_bone_world.to_3x3() @ Vector((0.72, 0.48, 0.50))).normalized()
    l_palm_dir = (w_bone_world.to_3x3() @ Vector((0.45, 0.12, 0.88))).normalized()
    l_loc, l_rot = make_hand_pose_from_axes(arm_obj, "L", l_wrist_world, l_knuckle_dir, l_palm_dir)

    arm_obj.pose.bones["IK_Hand.R"].location = r_loc
    arm_obj.pose.bones["IK_Hand.R"].rotation_euler = r_rot
    arm_obj.pose.bones["IK_Hand.L"].location = l_loc
    arm_obj.pose.bones["IK_Hand.L"].rotation_euler = l_rot

    arm_obj.pose.bones["Pole_Elbow.R"].location = Vector((-0.10, -0.22, -0.25))
    arm_obj.pose.bones["Pole_Elbow.L"].location = Vector((0.08, -0.22, -0.28))

    idx_x1 = 20.0 + 18.0 * trigger_pull
    idx_x2 = 34.0 + 20.0 * trigger_pull
    idx_x3 = 18.0 + 12.0 * trigger_pull
    set_finger_curls(arm_obj, "R", {
        "Thumb":  ((24, 0, -14), (30, 0, 0), (18, 0, 0)),
        "Index":  ((idx_x1, 0, 4), (idx_x2, 0, 0), (idx_x3, 0, 0)),
        "Middle": ((68, 0, 0),   (82, 0, 0), (54, 0, 0)),
        "Ring":   ((70, 0, 0),   (84, 0, 0), (56, 0, 0)),
        "Pinky":  ((64, 0, 0),   (76, 0, 0), (48, 0, 0)),
    })

    set_finger_curls(arm_obj, "L", {
        "Thumb":  ((10, 0, 12),  (12, 0, 0), (8, 0, 0)),
        "Index":  ((36, 0, 0),   (44, 0, 0), (26, 0, 0)),
        "Middle": ((40, 0, 0),   (48, 0, 0), (28, 0, 0)),
        "Ring":   ((42, 0, 0),   (50, 0, 0), (30, 0, 0)),
        "Pinky":  ((38, 0, 0),   (44, 0, 0), (24, 0, 0)),
    })
    bpy.context.view_layer.update()


def key_all_controls(arm_obj, frame):
    """Insert location + rotation_euler keyframes on all control & deform finger/spine/clavicle bones (NO scale keyframes!)."""
    names = [
        "Root", "Spine_Upper", "Clavicle.L", "Clavicle.R",
        "IK_Hand.L", "IK_Hand.R", "Pole_Elbow.L", "Pole_Elbow.R",
        "Weapon_Ctrl", "Ammo_Cell_Ctrl",
    ]
    for side in ["L", "R"]:
        for fn in FINGER_NAMES:
            for idx in (1, 2, 3):
                names.append(f"{fn}_{idx:02d}.{side}")

    for bname in names:
        pb = arm_obj.pose.bones[bname]
        pb.keyframe_insert(data_path="location", frame=frame)
        pb.keyframe_insert(data_path="rotation_euler", frame=frame)


def set_bezier_smooth(action):
    """Ensure every FCurve uses organic BEZIER + AUTO_CLAMPED handles (never robotic linear)."""
    # Blender 5.0+ layered actions vs legacy action.fcurves
    fcurves = []
    if hasattr(action, "fcurves") and len(action.fcurves) > 0:
        fcurves = list(action.fcurves)
    elif hasattr(action, "layers"):
        for layer in action.layers:
            for strip in layer.strips:
                if hasattr(strip, "channelbags"):
                    for cb in strip.channelbags:
                        fcurves.extend(cb.fcurves)
    for fc in fcurves:
        for kp in fc.keyframe_points:
            kp.interpolation = 'BEZIER'
            kp.handle_left_type = 'AUTO_CLAMPED'
            kp.handle_right_type = 'AUTO_CLAMPED'


def start_action(arm_obj, name):
    if arm_obj.animation_data is None:
        arm_obj.animation_data_create()
    act = bpy.data.actions.new(name=name)
    arm_obj.animation_data.action = act
    return act


def set_relaxed_hand_fingers(arm_obj, side, open_offset=0.0):
    o = open_offset
    set_finger_curls(arm_obj, side, {
        "Thumb":  ((10 + o * 0.4, 0, -8 if side == "R" else 8), (12 + o * 0.4, 0, 0), (8, 0, 0)),
        "Index":  ((16 + o, 0, 0), (22 + o, 0, 0), (12 + o * 0.5, 0, 0)),
        "Middle": ((22 + o, 0, 0), (28 + o, 0, 0), (16 + o * 0.5, 0, 0)),
        "Ring":   ((26 + o, 0, 0), (32 + o, 0, 0), (18 + o * 0.5, 0, 0)),
        "Pinky":  ((30 + o, 0, 0), (36 + o, 0, 0), (20 + o * 0.5, 0, 0)),
    })


def set_unarmed_pose(arm_obj, phase_rad, bob_z):
    """Pose both arms swinging naturally in free unarmed walking motion."""
    arm_obj.pose.bones["Root"].location = Vector((0.0, 0.0, bob_z))
    arm_obj.pose.bones["Root"].rotation_euler = Euler((0, 0, 0), 'XYZ')

    swing = math.sin(phase_rad)          # +1: Left fwd / Right back; -1: Right fwd / Left back
    lag_swing = math.sin(phase_rad - 0.55)  # ~3 frames forearm/wrist overlap

    arm_obj.pose.bones["Spine_Upper"].rotation_euler = Euler((math.radians(3.0), math.radians(-1.5 * swing), math.radians(3.0 * swing)), 'XYZ')
    arm_obj.pose.bones["Clavicle.L"].rotation_euler = Euler((math.radians(4.0 * swing), math.radians(-6.0 * swing), 0.0), 'XYZ')
    arm_obj.pose.bones["Clavicle.R"].rotation_euler = Euler((math.radians(-4.0 * swing), math.radians(-6.0 * swing), 0.0), 'XYZ')

    # Tuck rifle & ammo cleanly below/behind camera during unarmed locomotion
    w_loc, w_rot = set_weapon_pose(arm_obj, Vector((0.0, 0.85, 0.20)), (0, 0, 0))
    arm_obj.pose.bones["Weapon_Ctrl"].location = w_loc
    arm_obj.pose.bones["Weapon_Ctrl"].rotation_euler = w_rot
    arm_obj.pose.bones["Ammo_Cell_Ctrl"].location = Vector((0, 0, 0))
    arm_obj.pose.bones["Ammo_Cell_Ctrl"].rotation_euler = Euler((0, 0, 0), 'XYZ')

    # Left Hand swing arc (comes forward into FPS bottom-left view on positive swing)
    l_fwd = max(0.0, swing)
    l_wrist = Vector((0.23 - 0.03 * swing, -0.18 - 0.16 * swing, 1.21 + 0.09 * l_fwd + 0.03 * max(0.0, lag_swing)))
    l_knuckle = Vector((-0.25 - 0.12 * swing, -0.65 - 0.25 * lag_swing, -0.70 + 0.25 * swing))
    l_palm = Vector((-0.88, -0.25 * lag_swing, 0.25))
    l_loc, l_rot = make_hand_pose_from_axes(arm_obj, "L", l_wrist, l_knuckle, l_palm)

    # Right Hand counter-phase swing arc (comes forward into FPS bottom-right view on negative swing)
    r_fwd = max(0.0, -swing)
    r_wrist = Vector((-0.23 - 0.03 * swing, -0.18 + 0.16 * swing, 1.21 + 0.09 * r_fwd + 0.03 * max(0.0, -lag_swing)))
    r_knuckle = Vector((0.25 - 0.12 * swing, -0.65 + 0.25 * lag_swing, -0.70 - 0.25 * swing))
    r_palm = Vector((0.88, 0.25 * lag_swing, 0.25))
    r_loc, r_rot = make_hand_pose_from_axes(arm_obj, "R", r_wrist, r_knuckle, r_palm)

    arm_obj.pose.bones["IK_Hand.L"].location = l_loc
    arm_obj.pose.bones["IK_Hand.L"].rotation_euler = l_rot
    arm_obj.pose.bones["IK_Hand.R"].location = r_loc
    arm_obj.pose.bones["IK_Hand.R"].rotation_euler = r_rot

    arm_obj.pose.bones["Pole_Elbow.L"].location = Vector((0.06, -0.05, -0.20))
    arm_obj.pose.bones["Pole_Elbow.R"].location = Vector((-0.06, -0.05, -0.20))

    set_relaxed_hand_fingers(arm_obj, "L", open_offset=-4.0 * swing)
    set_relaxed_hand_fingers(arm_obj, "R", open_offset=4.0 * swing)


def build_action_unarmed_walk(arm_obj):
    act = start_action(arm_obj, "AN_FPS_Unarmed_Walk")
    # 32-frame loop (keys at 1, 5, 9, 13, 17, 21, 25, 29, 33 where f33 == f1)
    for f in [1, 5, 9, 13, 17, 21, 25, 29, 33]:
        t = (f - 1) / 32.0
        phase = t * 2.0 * math.pi
        bob = -0.014 * abs(math.sin(phase)) + 0.008
        set_unarmed_pose(arm_obj, phase, bob)
        key_all_controls(arm_obj, f)
    set_bezier_smooth(act)
    return act, (1, 32)


def build_action_equip_rifle(arm_obj):
    act = start_action(arm_obj, "AN_FPS_Equip_Rifle")

    # Frame 1: Free unarmed relaxed hands low
    set_unarmed_pose(arm_obj, 0.0, 0.0)
    key_all_controls(arm_obj, 1)

    # Frame 10: Right hand drops to grip rifle at right hip, index straight (trigger discipline)
    arm_obj.pose.bones["Spine_Upper"].rotation_euler = Euler((math.radians(4.0), 0.0, math.radians(-8.0)), 'XYZ')
    arm_obj.pose.bones["Clavicle.L"].rotation_euler = Euler((math.radians(4.0), math.radians(-8.0), 0.0), 'XYZ')
    arm_obj.pose.bones["Clavicle.R"].rotation_euler = Euler((math.radians(-6.0), math.radians(10.0), 0.0), 'XYZ')
    w_loc, w_rot = set_weapon_pose(arm_obj, Vector((-0.24, -0.20, 1.05)), (-36.0, -14.0, 22.0))
    arm_obj.pose.bones["Weapon_Ctrl"].location = w_loc
    arm_obj.pose.bones["Weapon_Ctrl"].rotation_euler = w_rot
    bpy.context.view_layer.update()
    wb = arm_obj.matrix_world @ arm_obj.pose.bones["Weapon_Ctrl"].matrix
    rl, rr = make_hand_pose_from_axes(arm_obj, "R", wb @ Vector((0.028, -0.175, -0.082)), wb.to_3x3() @ Vector((-0.65, 0.65, -0.39)), wb.to_3x3() @ Vector((-0.94, 0.28, 0.18)))
    ll, lr = make_hand_pose_from_axes(arm_obj, "L", Vector((0.20, -0.22, 1.18)), Vector((-0.35, -0.75, -0.45)), Vector((-0.85, 0.10, 0.45)))
    arm_obj.pose.bones["IK_Hand.R"].location, arm_obj.pose.bones["IK_Hand.R"].rotation_euler = rl, rr
    arm_obj.pose.bones["IK_Hand.L"].location, arm_obj.pose.bones["IK_Hand.L"].rotation_euler = ll, lr
    set_finger_curls(arm_obj, "R", {
        "Thumb": ((24, 0, -14), (30, 0, 0), (18, 0, 0)),
        "Index": ((-4, 0, 6), (8, 0, 0), (5, 0, 0)),
        "Middle": ((68, 0, 0), (82, 0, 0), (54, 0, 0)),
        "Ring": ((70, 0, 0), (84, 0, 0), (56, 0, 0)),
        "Pinky": ((64, 0, 0), (76, 0, 0), (48, 0, 0)),
    })
    set_relaxed_hand_fingers(arm_obj, "L", open_offset=-6.0)
    key_all_controls(arm_obj, 10)

    # Frame 20: Strong upward draw arc; left hand rises open toward front handguard
    arm_obj.pose.bones["Spine_Upper"].rotation_euler = Euler((math.radians(6.0), 0.0, math.radians(-14.0)), 'XYZ')
    arm_obj.pose.bones["Clavicle.L"].rotation_euler = Euler((math.radians(8.0), math.radians(-20.0), math.radians(-10.0)), 'XYZ')
    w_loc, w_rot = set_weapon_pose(arm_obj, Vector((-0.16, -0.30, 1.25)), (-14.0, -12.0, 16.0))
    arm_obj.pose.bones["Weapon_Ctrl"].location = w_loc
    arm_obj.pose.bones["Weapon_Ctrl"].rotation_euler = w_rot
    bpy.context.view_layer.update()
    wb = arm_obj.matrix_world @ arm_obj.pose.bones["Weapon_Ctrl"].matrix
    rl, rr = make_hand_pose_from_axes(arm_obj, "R", wb @ Vector((0.028, -0.175, -0.082)), wb.to_3x3() @ Vector((-0.65, 0.65, -0.39)), wb.to_3x3() @ Vector((-0.94, 0.28, 0.18)))
    ll, lr = make_hand_pose_from_axes(arm_obj, "L", Vector((0.03, -0.26, 1.23)), Vector((0.55, -0.55, 0.60)), Vector((0.35, 0.15, 0.92)))
    arm_obj.pose.bones["IK_Hand.R"].location, arm_obj.pose.bones["IK_Hand.R"].rotation_euler = rl, rr
    arm_obj.pose.bones["IK_Hand.L"].location, arm_obj.pose.bones["IK_Hand.L"].rotation_euler = ll, lr
    set_relaxed_hand_fingers(arm_obj, "L", open_offset=-8.0)
    key_all_controls(arm_obj, 20)

    # Frame 31: Overshoot + left hand catches handguard
    apply_ready_pose(arm_obj, weapon_world_pos=READY_POS + Vector((-0.01, -0.015, 0.018)), weapon_world_euler=(4.5, -3.5, 8.5), trigger_pull=0.0)
    # Keep Index.R safely off trigger until settle
    set_finger_curls(arm_obj, "R", {
        "Thumb": ((24, 0, -14), (30, 0, 0), (18, 0, 0)),
        "Index": ((-2, 0, 6), (10, 0, 0), (6, 0, 0)),
        "Middle": ((68, 0, 0), (82, 0, 0), (54, 0, 0)),
        "Ring": ((70, 0, 0), (84, 0, 0), (56, 0, 0)),
        "Pinky": ((64, 0, 0), (76, 0, 0), (48, 0, 0)),
    })
    key_all_controls(arm_obj, 31)

    # Frame 42: Smooth settle into Ready_Base (index moves onto trigger)
    apply_ready_pose(arm_obj)
    key_all_controls(arm_obj, 42)
    set_bezier_smooth(act)
    return act, (1, 42)


def build_action_rifle_idle(arm_obj):
    act = start_action(arm_obj, "AN_FPS_Rifle_Idle")
    for f in [1, 16, 31, 46, 61, 76, 91]:
        t = (f - 1) / 90.0
        breath = math.sin(t * 2.0 * math.pi)
        sway = math.sin(t * 2.0 * math.pi + 0.6)
        pos = READY_POS + Vector((0.0025 * sway, 0.001 * breath, 0.004 * breath))
        rot = (READY_EULER[0] + 0.6 * breath, READY_EULER[1] + 0.5 * sway, READY_EULER[2] + 0.4 * sway)
        apply_ready_pose(arm_obj, weapon_world_pos=pos, weapon_world_euler=rot)
        arm_obj.pose.bones["Spine_Upper"].rotation_euler.x += math.radians(0.7 * breath)
        key_all_controls(arm_obj, f)
    set_bezier_smooth(act)
    return act, (1, 90)


def build_action_rifle_walk(arm_obj):
    act = start_action(arm_obj, "AN_FPS_Rifle_Walk")
    for f in [1, 5, 9, 13, 17, 21, 25, 29, 33]:
        t = (f - 1) / 32.0
        ph = t * 2.0 * math.pi
        sway_x = 0.011 * math.sin(ph)
        bob_z = -0.009 * abs(math.sin(ph)) + 0.004
        roll = 2.0 * math.sin(ph)
        pos = READY_POS + Vector((sway_x, 0.004 * math.cos(2 * ph), bob_z))
        rot = (READY_EULER[0] - 1.2 * math.sin(2 * ph), READY_EULER[1] + roll, READY_EULER[2] + 1.0 * math.sin(ph))
        apply_ready_pose(arm_obj, weapon_world_pos=pos, weapon_world_euler=rot)
        # 2-frame subtle elbow lag
        arm_obj.pose.bones["Pole_Elbow.L"].location.z -= 0.012 * math.sin(ph - 0.5)
        arm_obj.pose.bones["Pole_Elbow.R"].location.z += 0.012 * math.sin(ph - 0.5)
        key_all_controls(arm_obj, f)
    set_bezier_smooth(act)
    return act, (1, 32)


def build_action_rifle_fire(arm_obj):
    act = start_action(arm_obj, "AN_FPS_Rifle_Fire")
    # f1: Ready
    apply_ready_pose(arm_obj, trigger_pull=0.0)
    key_all_controls(arm_obj, 1)

    # f2: Crisp trigger squeeze
    apply_ready_pose(arm_obj, weapon_world_pos=READY_POS + Vector((0, 0.004, 0)), weapon_world_euler=(2.5, -5.0, 10.0), trigger_pull=1.0)
    key_all_controls(arm_obj, 2)

    # f4: Peak recoil kick (+4.2 cm back, +5.2 deg muzzle climb, slight roll)
    apply_ready_pose(arm_obj, weapon_world_pos=READY_POS + Vector((0.005, 0.042, 0.016)), weapon_world_euler=(7.2, -8.5, 9.2), trigger_pull=1.0)
    arm_obj.pose.bones["Spine_Upper"].rotation_euler.x -= math.radians(1.5)
    key_all_controls(arm_obj, 4)

    # f8: Spring recovery with subtle overshoot dip
    apply_ready_pose(arm_obj, weapon_world_pos=READY_POS + Vector((-0.002, 0.005, -0.006)), weapon_world_euler=(1.0, -4.5, 10.4), trigger_pull=0.2)
    key_all_controls(arm_obj, 8)

    # f16: Clean settle back to Ready_Base
    apply_ready_pose(arm_obj, trigger_pull=0.0)
    key_all_controls(arm_obj, 16)
    set_bezier_smooth(act)
    return act, (1, 16)


def build_action_rifle_reload(arm_obj):
    act = start_action(arm_obj, "AN_FPS_Rifle_Reload")

    # f1: Ready_Base
    apply_ready_pose(arm_obj, trigger_pull=0.0)
    key_all_controls(arm_obj, 1)

    # Tilt pose where rifle side violet crystal chamber is clearly exposed toward camera/left hand:
    tilt_pos = READY_POS + Vector((0.015, 0.020, 0.030))
    tilt_rot = (6.0, 32.0, 20.0)

    def set_tilted_right_hand(pos_w, rot_w, idx_curl=0.0):
        arm_obj.pose.bones["Spine_Upper"].rotation_euler = Euler((math.radians(6.0), 0.0, math.radians(-16.0)), 'XYZ')
        arm_obj.pose.bones["Clavicle.L"].rotation_euler = Euler((math.radians(10.0), math.radians(-26.0), math.radians(-16.0)), 'XYZ')
        arm_obj.pose.bones["Clavicle.R"].rotation_euler = Euler((math.radians(4.0), math.radians(6.0), math.radians(6.0)), 'XYZ')
        wl, wr = set_weapon_pose(arm_obj, pos_w, rot_w)
        arm_obj.pose.bones["Weapon_Ctrl"].location = wl
        arm_obj.pose.bones["Weapon_Ctrl"].rotation_euler = wr
        bpy.context.view_layer.update()
        wb = arm_obj.matrix_world @ arm_obj.pose.bones["Weapon_Ctrl"].matrix
        rl, rr = make_hand_pose_from_axes(arm_obj, "R", wb @ Vector((0.028, -0.175, -0.082)), wb.to_3x3() @ Vector((-0.65, 0.65, -0.39)), wb.to_3x3() @ Vector((-0.94, 0.28, 0.18)))
        arm_obj.pose.bones["IK_Hand.R"].location = rl
        arm_obj.pose.bones["IK_Hand.R"].rotation_euler = rr
        arm_obj.pose.bones["Pole_Elbow.R"].location = Vector((-0.10, -0.22, -0.25))
        arm_obj.pose.bones["Pole_Elbow.L"].location = Vector((0.08, -0.22, -0.28))
        set_finger_curls(arm_obj, "R", {
            "Thumb": ((24, 0, -14), (30, 0, 0), (18, 0, 0)),
            "Index": ((-4 + 24 * idx_curl, 0, 6), (8 + 26 * idx_curl, 0, 0), (5 + 13 * idx_curl, 0, 0)),
            "Middle": ((68, 0, 0), (82, 0, 0), (54, 0, 0)),
            "Ring": ((70, 0, 0), (84, 0, 0), (56, 0, 0)),
            "Pinky": ((64, 0, 0), (76, 0, 0), (48, 0, 0)),
        })
        return wb

    # f14: Right hand tilts rifle exposing crystal chamber; Index.R straightens safely off trigger; Left hand starts releasing
    wb = set_tilted_right_hand(tilt_pos, tilt_rot, idx_curl=0.0)
    arm_obj.pose.bones["Ammo_Cell_Ctrl"].location = Vector((0, 0, 0))
    arm_obj.pose.bones["Ammo_Cell_Ctrl"].rotation_euler = Euler((0, 0, 0), 'XYZ')
    ll, lr = make_hand_pose_from_axes(arm_obj, "L", wb @ Vector((-0.055, 0.11, -0.070)), wb.to_3x3() @ Vector((0.55, 0.35, 0.75)), wb.to_3x3() @ Vector((0.75, 0.15, 0.64)))
    arm_obj.pose.bones["IK_Hand.L"].location, arm_obj.pose.bones["IK_Hand.L"].rotation_euler = ll, lr
    set_relaxed_hand_fingers(arm_obj, "L", open_offset=-8.0)
    key_all_controls(arm_obj, 14)

    # f30: Left hand reaches up & pinches crystal cell right at the chamber mouth!
    wb = set_tilted_right_hand(tilt_pos, tilt_rot, idx_curl=0.0)
    arm_obj.pose.bones["Ammo_Cell_Ctrl"].location = Vector((0, 0, 0))
    arm_obj.pose.bones["Ammo_Cell_Ctrl"].rotation_euler = Euler((0, 0, 0), 'XYZ')
    # Place Left wrist right outside left side of crystal chamber (-X_bone = +X_world = camera-facing side!)
    grab_wrist = wb @ Vector((-0.11, -0.02, -0.015))
    ll, lr = make_hand_pose_from_axes(arm_obj, "L", grab_wrist, wb.to_3x3() @ Vector((0.88, 0.30, 0.36)), wb.to_3x3() @ Vector((0.92, -0.20, 0.32)))
    arm_obj.pose.bones["IK_Hand.L"].location, arm_obj.pose.bones["IK_Hand.L"].rotation_euler = ll, lr
    set_finger_curls(arm_obj, "L", {
        "Thumb": ((28, 0, 14), (32, 0, 0), (20, 0, 0)),
        "Index": ((36, 0, 0), (48, 0, 0), (28, 0, 0)),
        "Middle": ((38, 0, 0), (50, 0, 0), (30, 0, 0)),
        "Ring": ((28, 0, 0), (34, 0, 0), (20, 0, 0)),
        "Pinky": ((24, 0, 0), (28, 0, 0), (16, 0, 0)),
    })
    key_all_controls(arm_obj, 30)

    # Helper to position Ammo_Cell_Ctrl cleanly inside Left Hand pinch during frames 34..70!
    def key_cell_in_left_hand(frame, rifle_pos, rifle_rot, l_wrist_w, l_knuckle_w, l_palm_w, cell_offset_from_wrist, cell_world_euler):
        set_tilted_right_hand(rifle_pos, rifle_rot, idx_curl=0.0)
        ll, lr = make_hand_pose_from_axes(arm_obj, "L", l_wrist_w, l_knuckle_w, l_palm_w)
        arm_obj.pose.bones["IK_Hand.L"].location, arm_obj.pose.bones["IK_Hand.L"].rotation_euler = ll, lr
        bpy.context.view_layer.update()
        hl_world = arm_obj.matrix_world @ arm_obj.pose.bones["Hand.L"].matrix
        cell_w_pos = hl_world @ Vector(cell_offset_from_wrist)
        set_ammo_world_pose(arm_obj, cell_w_pos, cell_world_euler)
        key_all_controls(arm_obj, frame)

    # f36: Pull depleted crystal cell cleanly outward out of chamber (+X world) so cell is clearly visible!
    wb = set_tilted_right_hand(tilt_pos + Vector((-0.008, 0.0, 0.005)), (7.0, 34.0, 21.0), idx_curl=0.0)
    set_finger_curls(arm_obj, "L", {
        "Thumb": ((34, 0, 16), (36, 0, 0), (22, 0, 0)),
        "Index": ((32, 0, 0), (42, 0, 0), (24, 0, 0)),
        "Middle": ((34, 0, 0), (44, 0, 0), (26, 0, 0)),
        "Ring": ((22, 0, 0), (28, 0, 0), (16, 0, 0)),
        "Pinky": ((18, 0, 0), (24, 0, 0), (14, 0, 0)),
    })
    key_cell_in_left_hand(
        36,
        tilt_pos + Vector((-0.008, 0.0, 0.005)), (7.0, 34.0, 21.0),
        wb @ Vector((-0.195, -0.02, -0.045)),
        wb.to_3x3() @ Vector((0.78, 0.25, 0.56)),
        wb.to_3x3() @ Vector((0.80, -0.35, 0.48)),
        (-0.025, 0.115, 0.035),
        (8.0, 72.0, 22.0),
    )

    # f48: Lower hand cleanly with depleted cell toward hip/chest swap
    key_cell_in_left_hand(
        48,
        tilt_pos + Vector((0.0, 0.005, -0.008)), (4.0, 28.0, 18.0),
        Vector((0.08, -0.22, 1.16)),
        Vector((-0.55, -0.60, -0.45)),
        Vector((-0.85, 0.20, 0.45)),
        (-0.02, 0.11, 0.03),
        (-20.0, 35.0, 0.0),
    )

    # f64: Raise fresh glowing violet crystal cell pinched between fingertips clearly beside open chamber!
    wb = set_tilted_right_hand(tilt_pos, tilt_rot, idx_curl=0.0)
    key_cell_in_left_hand(
        64,
        tilt_pos, tilt_rot,
        wb @ Vector((-0.185, -0.035, -0.050)),
        wb.to_3x3() @ Vector((0.78, 0.22, 0.58)),
        wb.to_3x3() @ Vector((0.76, -0.38, 0.52)),
        (-0.025, 0.118, 0.038),
        (10.0, 75.0, 24.0),
    )

    # f74: Crisp push-in seating cell straight back into chamber!
    wb = set_tilted_right_hand(tilt_pos + Vector((0.008, 0.0, -0.005)), (6.0, 30.0, 19.0), idx_curl=0.0)
    arm_obj.pose.bones["Ammo_Cell_Ctrl"].location = Vector((0, 0, 0))
    arm_obj.pose.bones["Ammo_Cell_Ctrl"].rotation_euler = Euler((0, 0, 0), 'XYZ')
    ll, lr = make_hand_pose_from_axes(arm_obj, "L", wb @ Vector((-0.10, -0.02, -0.015)), wb.to_3x3() @ Vector((0.88, 0.30, 0.36)), wb.to_3x3() @ Vector((0.92, -0.20, 0.32)))
    arm_obj.pose.bones["IK_Hand.L"].location, arm_obj.pose.bones["IK_Hand.L"].rotation_euler = ll, lr
    key_all_controls(arm_obj, 74)

    # f78: Subtle tactile lock jolt as crystal clicks in
    wb = set_tilted_right_hand(tilt_pos + Vector((0.014, 0.006, -0.010)), (4.0, 26.0, 17.0), idx_curl=0.0)
    arm_obj.pose.bones["Ammo_Cell_Ctrl"].location = Vector((0, 0, 0))
    arm_obj.pose.bones["Ammo_Cell_Ctrl"].rotation_euler = Euler((0, 0, 0), 'XYZ')
    ll, lr = make_hand_pose_from_axes(arm_obj, "L", wb @ Vector((-0.09, 0.02, -0.04)), wb.to_3x3() @ Vector((0.80, 0.35, 0.48)), wb.to_3x3() @ Vector((0.75, 0.10, 0.65)))
    arm_obj.pose.bones["IK_Hand.L"].location, arm_obj.pose.bones["IK_Hand.L"].rotation_euler = ll, lr
    set_relaxed_hand_fingers(arm_obj, "L", open_offset=-4.0)
    key_all_controls(arm_obj, 78)

    # f96: Smooth roll back to Ready_Base, left hand cradles handguard, Index.R returns to trigger
    apply_ready_pose(arm_obj, trigger_pull=0.0)
    key_all_controls(arm_obj, 96)
    set_bezier_smooth(act)
    return act, (1, 96)


def main():
    if "--grip-only" in sys.argv:
        scene, arm_obj, _, _ = setup_scene()
        bpy.context.view_layer.objects.active = arm_obj
        bpy.ops.object.mode_set(mode='POSE')
        apply_ready_pose(arm_obj)
        scene.render.filepath = os.path.join(RENDERS_DIR, "anim_check_00_ready_grip.png")
        bpy.ops.render.render(write_still=True)
        return

    scene, arm_obj, rifle_mesh, cell_mesh = setup_scene()
    bpy.context.view_layer.objects.active = arm_obj
    bpy.ops.object.mode_set(mode='POSE')

    # Clear any old actions/NLA tracks
    if arm_obj.animation_data:
        for tr in list(arm_obj.animation_data.nla_tracks):
            arm_obj.animation_data.nla_tracks.remove(tr)
    for act in list(bpy.data.actions):
        bpy.data.actions.remove(act)

    built = [
        build_action_unarmed_walk(arm_obj),
        build_action_equip_rifle(arm_obj),
        build_action_rifle_idle(arm_obj),
        build_action_rifle_walk(arm_obj),
        build_action_rifle_fire(arm_obj),
        build_action_rifle_reload(arm_obj),
    ]

    # Push all 6 actions into named NLA tracks for clean Blender browsing & glTF multi-clip export
    for act, (f0, f1) in built:
        trk = arm_obj.animation_data.nla_tracks.new()
        trk.name = act.name
        strip = trk.strips.new(act.name, 1, act)
        strip.action_frame_start = f0
        strip.action_frame_end = f1
        trk.mute = True

    # Render verification frames for each animation
    render_specs = [
        ("AN_FPS_Unarmed_Walk", 9,  "anim_01_unarmed_walk.png"),
        ("AN_FPS_Equip_Rifle",  20, "anim_02_equip_rifle.png"),
        ("AN_FPS_Rifle_Idle",   1,  "anim_03_rifle_idle_ready.png"),
        ("AN_FPS_Rifle_Fire",   4,  "anim_04_rifle_fire_recoil.png"),
        ("AN_FPS_Rifle_Reload", 36, "anim_05_reload_grab_cell.png"),
        ("AN_FPS_Rifle_Reload", 64, "anim_06_reload_insert_cell.png"),
    ]
    for act_name, frame, out_png in render_specs:
        arm_obj.animation_data.action = bpy.data.actions[act_name]
        scene.frame_set(frame)
        bpy.context.view_layer.update()
        scene.render.filepath = os.path.join(RENDERS_DIR, out_png)
        bpy.ops.render.render(write_still=True)

    # Leave AN_FPS_Rifle_Reload active & playable in Timeline (frames 1..96)
    arm_obj.animation_data.action = bpy.data.actions["AN_FPS_Rifle_Reload"]
    scene.frame_start = 1
    scene.frame_end = 96
    scene.frame_set(64)
    bpy.ops.object.mode_set(mode='OBJECT')

    bpy.ops.file.pack_all()
    blend_out = os.path.join(BLENDER_DIR, "violet_reach_fps_rigged_animated.blend")
    bpy.ops.wm.save_as_mainfile(filepath=blend_out)

    # Export multi-clip GLB (unmute NLA tracks for glTF export, then mute back if needed)
    for tr in arm_obj.animation_data.nla_tracks:
        tr.mute = False
    arm_obj.animation_data.action = None
    glb_out = os.path.join(MODELS_DIR, "fps_arms_animated.glb")
    bpy.ops.export_scene.gltf(
        filepath=glb_out,
        export_format='GLB',
        export_animations=True,
        export_nla_strips=True,
        export_force_sampling=True,
        export_def_bones=False,
    )
    print(f"[DONE] Saved {blend_out} and exported {glb_out} with {len(built)} animations.", flush=True)


if __name__ == "__main__":
    main()
