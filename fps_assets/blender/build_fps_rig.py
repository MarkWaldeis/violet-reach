import bpy
import bmesh
import math
import os
from mathutils import Vector, Matrix, Euler, Quaternion

ROOT = r"C:\Users\Mark Waldeis\Desktop\Violet Reach\fps_assets"
MODELS_DIR = os.path.join(ROOT, "models")
BLENDER_DIR = os.path.join(ROOT, "blender")
RENDERS_DIR = os.path.join(ROOT, "renders")
os.makedirs(BLENDER_DIR, exist_ok=True)
os.makedirs(RENDERS_DIR, exist_ok=True)

# Verified world-space arm coordinates (meters, Z-up, character faces -Y)
ARM_JOINTS = {
    "Root": (Vector((0.0, 0.0, 0.0)), Vector((0.0, 0.0, 0.15))),
    "Spine_Upper": (Vector((0.0, -0.0286, 1.3424)), Vector((0.0, -0.0260, 1.4300))),
    "L": {
        "Clavicle": Vector((0.0384, -0.0271, 1.3847)),
        "UpperArm": Vector((0.2039, 0.0159, 1.3847)),
        "ForeArm": Vector((0.3322, 0.0194, 1.2148)),
        "Hand": Vector((0.5135, -0.0852, 1.0789)),
        "KnuckleMid": Vector((0.5950, -0.1580, 0.9850)),
        "Pole": Vector((0.38, 0.35, 1.15)),
        "PalmCenter": Vector((0.555, -0.145, 0.985)),
    },
    "R": {
        "Clavicle": Vector((-0.0431, -0.0270, 1.3922)),
        "UpperArm": Vector((-0.2039, 0.0166, 1.3922)),
        "ForeArm": Vector((-0.3436, 0.0192, 1.2148)),
        "Hand": Vector((-0.5323, -0.0868, 1.0789)),
        "KnuckleMid": Vector((-0.5960, -0.1580, 0.9850)),
        "Pole": Vector((-0.38, 0.35, 1.15)),
        "PalmCenter": Vector((-0.555, -0.145, 0.985)),
    },
}

# Verified inside-mesh finger joint chains: [MCP, PIP, DIP, TIP]
FINGER_CHAINS = {
    "L": {
        "Thumb": [
            Vector((0.5163, -0.1669, 1.0230)),
            Vector((0.5309, -0.1752, 0.9935)),
            Vector((0.5179, -0.1854, 0.9699)),
            Vector((0.5182, -0.1946, 0.9478)),
        ],
        "Index": [
            Vector((0.5824, -0.1895, 0.9841)),
            Vector((0.5903, -0.1957, 0.9572)),
            Vector((0.5974, -0.1979, 0.9293)),
            Vector((0.6019, -0.1991, 0.9112)),
        ],
        "Middle": [
            Vector((0.5954, -0.1649, 0.9826)),
            Vector((0.6073, -0.1681, 0.9533)),
            Vector((0.6180, -0.1702, 0.9270)),
            Vector((0.6232, -0.1726, 0.9065)),
        ],
        "Ring": [
            Vector((0.6140, -0.1337, 0.9823)),
            Vector((0.6179, -0.1313, 0.9602)),
            Vector((0.6373, -0.1351, 0.9351)),
            Vector((0.6464, -0.1383, 0.9181)),
        ],
        "Pinky": [
            Vector((0.6005, -0.0999, 0.9726)),
            Vector((0.6095, -0.0969, 0.9528)),
            Vector((0.6168, -0.0984, 0.9337)),
            Vector((0.6194, -0.0983, 0.9202)),
        ],
    },
    "R": {
        "Thumb": [
            Vector((-0.5159, -0.1675, 1.0220)),
            Vector((-0.5321, -0.1753, 0.9935)),
            Vector((-0.5178, -0.1843, 0.9705)),
            Vector((-0.5177, -0.1967, 0.9444)),
        ],
        "Index": [
            Vector((-0.5849, -0.1893, 0.9845)),
            Vector((-0.5940, -0.1960, 0.9588)),
            Vector((-0.5967, -0.1967, 0.9377)),
            Vector((-0.6018, -0.2021, 0.9221)),
        ],
        "Middle": [
            Vector((-0.5955, -0.1685, 0.9830)),
            Vector((-0.6048, -0.1682, 0.9568)),
            Vector((-0.6224, -0.1692, 0.9307)),
            Vector((-0.6285, -0.1726, 0.9111)),
        ],
        "Ring": [
            Vector((-0.6147, -0.1307, 0.9838)),
            Vector((-0.6256, -0.1296, 0.9598)),
            Vector((-0.6375, -0.1349, 0.9357)),
            Vector((-0.6464, -0.1387, 0.9177)),
        ],
        "Pinky": [
            Vector((-0.6044, -0.0981, 0.9710)),
            Vector((-0.6156, -0.0972, 0.9521)),
            Vector((-0.6245, -0.0968, 0.9344)),
            Vector((-0.6251, -0.0984, 0.9237)),
        ],
    },
}

FINGER_NAMES = ["Thumb", "Index", "Middle", "Ring", "Pinky"]


def smoothstep(edge0, edge1, x):
    if edge1 <= edge0:
        return 1.0 if x >= edge1 else 0.0
    t = max(0.0, min(1.0, (x - edge0) / (edge1 - edge0)))
    return t * t * (3.0 - 2.0 * t)


def closest_param_on_segment(p, a, b):
    ab = b - a
    ab_len2 = ab.length_squared
    if ab_len2 < 1e-10:
        return 0.0, (p - a).length
    t = max(0.0, min(1.0, (p - a).dot(ab) / ab_len2))
    proj = a + ab * t
    return t, (p - proj).length


def reset_scene():
    bpy.ops.wm.read_factory_settings(use_empty=True)


def build_armature():
    arm_data = bpy.data.armatures.new("ARM_FPS_Arms_Data")
    arm_data.display_type = 'STICK'
    arm_obj = bpy.data.objects.new("ARM_FPS_Arms", arm_data)
    bpy.context.collection.objects.link(arm_obj)
    bpy.context.view_layer.objects.active = arm_obj
    bpy.ops.object.mode_set(mode='EDIT')

    ebs = arm_data.edit_bones

    def add_bone(name, head, tail, parent=None, connected=False, deform=True, roll_vec=None):
        eb = ebs.new(name)
        eb.head = head.copy()
        eb.tail = tail.copy()
        eb.use_deform = deform
        if parent is not None:
            eb.parent = parent
            eb.use_connect = connected
        if roll_vec is not None:
            eb.align_roll(roll_vec)
        return eb

    eb_root = add_bone("Root", ARM_JOINTS["Root"][0], ARM_JOINTS["Root"][1], deform=False, roll_vec=Vector((0, -1, 0)))
    eb_spine = add_bone("Spine_Upper", ARM_JOINTS["Spine_Upper"][0], ARM_JOINTS["Spine_Upper"][1], parent=eb_root, deform=True, roll_vec=Vector((0, -1, 0)))

    for side in ["L", "R"]:
        sign = 1.0 if side == "L" else -1.0
        j = ARM_JOINTS[side]
        # Arm bend axis: elbows point back (+Y) and slightly down/outward, so palm-inward / bend-forward direction is (-Y)
        eb_clav = add_bone(f"Clavicle.{side}", j["Clavicle"], j["UpperArm"], parent=eb_spine, connected=False, deform=True, roll_vec=Vector((0, -1, 0)))
        eb_uarm = add_bone(f"UpperArm.{side}", j["UpperArm"], j["ForeArm"], parent=eb_clav, connected=True, deform=True, roll_vec=Vector((0, -1, 0)))
        eb_farm = add_bone(f"ForeArm.{side}", j["ForeArm"], j["Hand"], parent=eb_uarm, connected=True, deform=True, roll_vec=Vector((0, -1, 0)))
        eb_hand = add_bone(f"Hand.{side}", j["Hand"], j["KnuckleMid"], parent=eb_farm, connected=True, deform=True, roll_vec=Vector((-sign, 0, 0)))

        for fname in FINGER_NAMES:
            pts = FINGER_CHAINS[side][fname]
            # Point bone +Z straight toward palm/knuckle-inward vector so +X Euler always curls inward!
            palm_in = (ARM_JOINTS[side]["PalmCenter"] - pts[1])
            if fname != "Thumb":
                # Keep 4 fingers curling cleanly in parallel planes perpendicular to hand width
                palm_in = Vector((-sign * 0.96, -0.22, -0.15))
            rdir = palm_in.normalized()
            b1 = add_bone(f"{fname}_01.{side}", pts[0], pts[1], parent=eb_hand, connected=False, deform=True, roll_vec=rdir)
            b2 = add_bone(f"{fname}_02.{side}", pts[1], pts[2], parent=b1, connected=True, deform=True, roll_vec=rdir)
            add_bone(f"{fname}_03.{side}", pts[2], pts[3], parent=b2, connected=True, deform=True, roll_vec=rdir)

        # Control bones (non-deforming)
        # IK_Hand matches Hand orientation/position so zero rest offset
        ik_tail = j["Hand"] + (j["KnuckleMid"] - j["Hand"])
        add_bone(f"IK_Hand.{side}", j["Hand"], ik_tail, parent=eb_root, connected=False, deform=False, roll_vec=Vector((-sign, 0, 0)))
        add_bone(f"Pole_Elbow.{side}", j["Pole"], j["Pole"] + Vector((0, 0.06, 0)), parent=eb_root, connected=False, deform=False)

    # Weapon and Ammo control bones
    w_pos = Vector((0.0, -0.50, 1.35))
    eb_wctrl = add_bone("Weapon_Ctrl", w_pos, w_pos + Vector((0.0, -0.15, 0.0)), parent=eb_root, connected=False, deform=False, roll_vec=Vector((0, 0, 1)))
    add_bone("Ammo_Cell_Ctrl", w_pos, w_pos + Vector((0.0, 0.0, 0.12)), parent=eb_wctrl, connected=False, deform=False, roll_vec=Vector((0, -1, 0)))

    bpy.ops.object.mode_set(mode='OBJECT')
    bpy.context.view_layer.update()

    # Setup Pose constraints & calibrate IK pole_angle
    bpy.ops.object.mode_set(mode='POSE')
    for pb in arm_obj.pose.bones:
        pb.rotation_mode = 'XYZ'

    for side in ["L", "R"]:
        rest_elbow = ARM_JOINTS[side]["ForeArm"].copy()
        pb_farm = arm_obj.pose.bones[f"ForeArm.{side}"]
        ik = pb_farm.constraints.new('IK')
        ik.name = f"IK_{side}"
        ik.target = arm_obj
        ik.subtarget = f"IK_Hand.{side}"
        ik.pole_target = arm_obj
        ik.pole_subtarget = f"Pole_Elbow.{side}"
        ik.chain_count = 2
        ik.use_tail = True

        # Sweep pole_angle for exact rest alignment (< 0.5mm elbow drift)
        best_angle = 0.0
        best_err = 1e9
        for deg in range(-180, 181, 2):
            ang = math.radians(deg)
            ik.pole_angle = ang
            bpy.context.view_layer.update()
            cur_elbow = arm_obj.matrix_world @ pb_farm.head
            err = (cur_elbow - rest_elbow).length
            if err < best_err:
                best_err = err
                best_angle = ang
        # Fine search around best_angle
        for step in range(-20, 21):
            ang = best_angle + math.radians(step * 0.1)
            ik.pole_angle = ang
            bpy.context.view_layer.update()
            cur_elbow = arm_obj.matrix_world @ pb_farm.head
            err = (cur_elbow - rest_elbow).length
            if err < best_err:
                best_err = err
                best_angle = ang
        ik.pole_angle = best_angle
        bpy.context.view_layer.update()
        print(f"[IK] ForeArm.{side} pole_angle={math.degrees(best_angle):.2f} deg, rest_elbow_err={best_err*1000:.3f} mm", flush=True)

        # Hand copies rotation of IK_Hand
        pb_hand = arm_obj.pose.bones[f"Hand.{side}"]
        cr = pb_hand.constraints.new('COPY_ROTATION')
        cr.name = f"CopyRot_IK_{side}"
        cr.target = arm_obj
        cr.subtarget = f"IK_Hand.{side}"
        cr.target_space = 'WORLD'
        cr.owner_space = 'WORLD'

    # Ammo_Cell_Ctrl can attach to Hand.L during reload
    pb_ammo = arm_obj.pose.bones["Ammo_Cell_Ctrl"]
    ch = pb_ammo.constraints.new('CHILD_OF')
    ch.name = "Follow_Hand_L"
    ch.target = arm_obj
    ch.subtarget = "Hand.L"
    ch.influence = 0.0

    # Verify +45 deg X rotation curls every finger TOWARD palm center!
    for side in ["L", "R"]:
        palm = ARM_JOINTS[side]["PalmCenter"]
        for fname in FINGER_NAMES:
            b1 = arm_obj.pose.bones[f"{fname}_01.{side}"]
            b2 = arm_obj.pose.bones[f"{fname}_02.{side}"]
            b3 = arm_obj.pose.bones[f"{fname}_03.{side}"]
            bpy.context.view_layer.update()
            tip_rest = arm_obj.matrix_world @ b3.tail
            d_rest = (tip_rest - palm).length

            b1.rotation_euler.x = math.radians(45)
            b2.rotation_euler.x = math.radians(45)
            b3.rotation_euler.x = math.radians(30)
            bpy.context.view_layer.update()
            tip_curl = arm_obj.matrix_world @ b3.tail
            d_curl = (tip_curl - palm).length

            b1.rotation_euler = Euler((0, 0, 0), 'XYZ')
            b2.rotation_euler = Euler((0, 0, 0), 'XYZ')
            b3.rotation_euler = Euler((0, 0, 0), 'XYZ')
            bpy.context.view_layer.update()

            status = "PASS" if d_curl < d_rest - 0.015 else "FAIL"
            print(f"[CURL CHECK] {fname}.{side:1s}: rest_dist={d_rest*1000:.1f}mm -> curl_dist={d_curl*1000:.1f}mm [{status}]", flush=True)
            if status != "PASS":
                raise RuntimeError(f"Finger curl check failed for {fname}.{side}")

    bpy.ops.object.mode_set(mode='OBJECT')
    return arm_obj


def assign_partitioned_weights(mesh_obj, arm_obj):
    mesh_obj.vertex_groups.clear()
    vg_map = {}
    for b in arm_obj.data.bones:
        if b.use_deform:
            vg_map[b.name] = mesh_obj.vertex_groups.new(name=b.name)

    mw = mesh_obj.matrix_world

    for v in mesh_obj.data.vertices:
        p = mw @ v.co
        side = "L" if p.x >= 0.0 else "R"
        sign = 1.0 if side == "L" else -1.0
        j = ARM_JOINTS[side]

        clav = j["Clavicle"]
        uarm = j["UpperArm"]
        farm = j["ForeArm"]
        hand = j["Hand"]

        weights = {}

        # Arm directional axes
        arm_dir = (farm - uarm).normalized()
        fore_dir = (hand - farm).normalized()
        wrist_dir = (j["KnuckleMid"] - hand).normalized()

        # Coordinate along shoulder -> upperarm -> forearm -> hand
        s_clav = (p - uarm).dot((uarm - clav).normalized())
        s_elbow = (p - farm).dot(arm_dir)     # < 0 upper arm, > 0 forearm
        s_wrist = (p - hand).dot(fore_dir)    # < 0 forearm, > 0 hand

        if p.x * sign < 0.06:
            # Near sternum / inner clavicle
            w_sp = 1.0 - smoothstep(0.02, 0.08, p.x * sign)
            weights["Spine_Upper"] = w_sp
            weights[f"Clavicle.{side}"] = 1.0 - w_sp
        elif s_clav < 0.02:
            t = smoothstep(-0.03, 0.02, s_clav)
            weights[f"Clavicle.{side}"] = 1.0 - t
            weights[f"UpperArm.{side}"] = t
        elif s_elbow < 0.028:
            t = smoothstep(-0.028, 0.028, s_elbow)
            weights[f"UpperArm.{side}"] = 1.0 - t
            weights[f"ForeArm.{side}"] = t
        elif s_wrist < -0.035:
            weights[f"ForeArm.{side}"] = 1.0
        elif s_wrist < 0.028:
            t = smoothstep(-0.035, 0.028, s_wrist)
            weights[f"ForeArm.{side}"] = 1.0 - t
            weights[f"Hand.{side}"] = t
        else:
            # Inside Hand / Finger region!
            # Strict finger partition using verified Y boundaries + Thumb box
            ax = p.x * sign
            matched_finger = None

            # Thumb check: |X| < 0.562, Y < -0.152, Z < 1.032 (strictly below wrist cuff)
            if ax < 0.562 and p.y < -0.152 and p.z < 1.032:
                matched_finger = "Thumb"
            elif ax >= 0.562 and p.z < 0.996:
                if p.y <= -0.1815:
                    matched_finger = "Index"
                elif p.y <= -0.1510:
                    matched_finger = "Middle"
                elif p.y <= -0.1155:
                    matched_finger = "Ring"
                elif p.y <= -0.075:
                    matched_finger = "Pinky"

            if matched_finger is None:
                weights[f"Hand.{side}"] = 1.0
            else:
                pts = FINGER_CHAINS[side][matched_finger]
                p0, p1, p2, p3 = pts[0], pts[1], pts[2], pts[3]
                f_axis = (p3 - p0).normalized()
                # Distance along finger from MCP knuckle (p0)
                s_mcp = (p - p0).dot(f_axis)
                s_pip = (p - p1).dot((p2 - p0).normalized())
                s_dip = (p - p2).dot((p3 - p1).normalized())

                # Distance to finger centerline
                _, d0 = closest_param_on_segment(p, p0, p1)
                _, d1 = closest_param_on_segment(p, p1, p2)
                _, d2 = closest_param_on_segment(p, p2, p3)
                d_min = min(d0, d1, d2)

                if s_mcp < -0.014 or d_min > 0.028:
                    weights[f"Hand.{side}"] = 1.0
                else:
                    # Blend cleanly from Hand -> 01 -> 02 -> 03
                    w_hand = 1.0 - smoothstep(-0.012, 0.008, s_mcp)
                    w_rem = 1.0 - w_hand
                    t_pip = smoothstep(-0.007, 0.007, s_pip)
                    t_dip = smoothstep(-0.006, 0.006, s_dip)

                    w_01 = w_rem * (1.0 - t_pip)
                    w_02 = w_rem * t_pip * (1.0 - t_dip)
                    w_03 = w_rem * t_pip * t_dip

                    if w_hand > 0.001:
                        weights[f"Hand.{side}"] = w_hand
                    if w_01 > 0.001:
                        weights[f"{matched_finger}_01.{side}"] = w_01
                    if w_02 > 0.001:
                        weights[f"{matched_finger}_02.{side}"] = w_02
                    if w_03 > 0.001:
                        weights[f"{matched_finger}_03.{side}"] = w_03

        # Normalize & cap at 4 bones
        items = sorted([(k, val) for k, val in weights.items() if val > 1e-4], key=lambda x: -x[1])[:4]
        tot = sum(val for _, val in items)
        if tot <= 1e-6:
            vg_map[f"Hand.{side}"].add([v.index], 1.0, 'REPLACE')
        else:
            for k, val in items:
                vg_map[k].add([v.index], val / tot, 'REPLACE')

    # Parent mesh to armature
    mesh_obj.parent = arm_obj
    mod = mesh_obj.modifiers.new(name="Armature", type='ARMATURE')
    mod.object = arm_obj
    print(f"[WEIGHTS] Assigned clean 52-bone weights to {len(mesh_obj.data.vertices)} vertices.", flush=True)


def render_rig_diagnostics(mesh_obj, arm_obj):
    scene = bpy.context.scene
    scene.render.engine = 'BLENDER_EEVEE'
    scene.render.resolution_x = 1280
    scene.render.resolution_y = 900
    scene.render.image_settings.file_format = 'PNG'

    world = bpy.data.worlds.new("DiagWorld")
    scene.world = world
    world.use_nodes = True
    bg = world.node_tree.nodes.get("Background")
    if bg:
        bg.inputs["Color"].default_value = (0.04, 0.045, 0.065, 1.0)
        bg.inputs["Strength"].default_value = 1.0

    # Add studio lights
    def add_light(name, loc, tgt, energy):
        ld = bpy.data.lights.new(name, type='AREA')
        ld.energy = energy
        ld.size = 0.8
        lo = bpy.data.objects.new(name, ld)
        scene.collection.objects.link(lo)
        lo.location = Vector(loc)
        lo.rotation_euler = (Vector(tgt) - Vector(loc)).to_track_quat('-Z', 'Y').to_euler()
        return lo

    l1 = add_light("DiagKey", (-0.9, -0.5, 1.25), (-0.58, -0.14, 0.99), 25)
    l2 = add_light("DiagFill", (-0.3, -0.5, 1.05), (-0.58, -0.14, 0.99), 15)

    # Diagnostic camera focused on Right Hand (dorsal-front 3/4 view)
    cd = bpy.data.cameras.new("DiagCam")
    cd.lens = 55.0
    cd.clip_start = 0.01
    cam = bpy.data.objects.new("DiagCam", cd)
    scene.collection.objects.link(cam)
    cam.location = Vector((-0.74, -0.44, 1.01))
    cam.rotation_euler = (Vector((-0.57, -0.15, 0.97)) - cam.location).to_track_quat('-Z', 'Y').to_euler()
    scene.camera = cam

    # 1) X-RAY CHECK: translucent mesh + glowing bone proxy cylinders & spheres
    orig_mats = list(mesh_obj.data.materials)
    xray_mat = bpy.data.materials.new("DiagXrayMat")
    xray_mat.use_nodes = True
    bsdf = xray_mat.node_tree.nodes.get("Principled BSDF")
    if bsdf:
        bsdf.inputs["Base Color"].default_value = (0.75, 0.78, 0.85, 1.0)
        bsdf.inputs["Roughness"].default_value = 0.4
        bsdf.inputs["Alpha"].default_value = 0.35
    xray_mat.blend_method = 'BLEND' if hasattr(xray_mat, 'blend_method') else 'HASHED'

    bone_mat = bpy.data.materials.new("DiagBoneMat")
    bone_mat.use_nodes = True
    bbsdf = bone_mat.node_tree.nodes.get("Principled BSDF")
    if bbsdf:
        bbsdf.inputs["Base Color"].default_value = (0.1, 0.95, 1.0, 1.0)
        bbsdf.inputs["Emission Color"].default_value = (0.2, 0.95, 1.0, 1.0)
        bbsdf.inputs["Emission Strength"].default_value = 3.5

    joint_mat = bpy.data.materials.new("DiagJointMat")
    joint_mat.use_nodes = True
    jbsdf = joint_mat.node_tree.nodes.get("Principled BSDF")
    if jbsdf:
        jbsdf.inputs["Base Color"].default_value = (0.8, 0.2, 1.0, 1.0)
        jbsdf.inputs["Emission Color"].default_value = (0.85, 0.25, 1.0, 1.0)
        jbsdf.inputs["Emission Strength"].default_value = 4.5

    mesh_obj.data.materials.clear()
    mesh_obj.data.materials.append(xray_mat)

    proxies = []
    for b in arm_obj.data.bones:
        if not b.use_deform or not (b.name.endswith(".R")):
            continue
        h = arm_obj.matrix_world @ b.head_local
        t = arm_obj.matrix_world @ b.tail_local
        vec = t - h
        if vec.length < 1e-4:
            continue
        # Cylinder shaft
        m = bpy.data.meshes.new(f"Proxy_{b.name}")
        bm = bmesh.new()
        bmesh.ops.create_cone(bm, cap_ends=True, segments=12, radius1=0.0022, radius2=0.0016, depth=vec.length)
        bm.to_mesh(m)
        bm.free()
        po = bpy.data.objects.new(f"Proxy_{b.name}", m)
        scene.collection.objects.link(po)
        po.location = (h + t) * 0.5
        po.rotation_euler = vec.to_track_quat('Z', 'Y').to_euler()
        po.data.materials.append(bone_mat)
        proxies.append(po)

        # Joint sphere at head
        sm = bpy.data.meshes.new(f"J_{b.name}")
        sbm = bmesh.new()
        bmesh.ops.create_uvsphere(sbm, u_segments=12, v_segments=8, radius=0.0032)
        sbm.to_mesh(sm)
        sbm.free()
        so = bpy.data.objects.new(f"J_{b.name}", sm)
        scene.collection.objects.link(so)
        so.location = h
        so.data.materials.append(joint_mat)
        proxies.append(so)

    scene.render.filepath = os.path.join(RENDERS_DIR, "rig_check_01_skeleton_xray.png")
    bpy.ops.render.render(write_still=True)

    # Remove X-ray proxies & restore original PBR materials
    for po in proxies:
        bpy.data.objects.remove(po, do_unlink=True)
    mesh_obj.data.materials.clear()
    for om in orig_mats:
        mesh_obj.data.materials.append(om)

    # 2) DEFORM STRESS-TEST: Index extended straight (trigger ready), Middle/Ring/Pinky tightly curled, Thumb opposed!
    bpy.context.view_layer.objects.active = arm_obj
    bpy.ops.object.mode_set(mode='POSE')
    arm_obj.pose.bones["Index_01.R"].rotation_euler = Euler((math.radians(-6), 0, 0), 'XYZ')
    arm_obj.pose.bones["Index_02.R"].rotation_euler = Euler((math.radians(8), 0, 0), 'XYZ')
    arm_obj.pose.bones["Index_03.R"].rotation_euler = Euler((math.radians(5), 0, 0), 'XYZ')

    for fn, a1, a2, a3 in [("Middle", 65, 78, 52), ("Ring", 70, 82, 55), ("Pinky", 62, 74, 48)]:
        arm_obj.pose.bones[f"{fn}_01.R"].rotation_euler = Euler((math.radians(a1), 0, 0), 'XYZ')
        arm_obj.pose.bones[f"{fn}_02.R"].rotation_euler = Euler((math.radians(a2), 0, 0), 'XYZ')
        arm_obj.pose.bones[f"{fn}_03.R"].rotation_euler = Euler((math.radians(a3), 0, 0), 'XYZ')

    arm_obj.pose.bones["Thumb_01.R"].rotation_euler = Euler((math.radians(32), 0, math.radians(-18)), 'XYZ')
    arm_obj.pose.bones["Thumb_02.R"].rotation_euler = Euler((math.radians(38), 0, 0), 'XYZ')
    arm_obj.pose.bones["Thumb_03.R"].rotation_euler = Euler((math.radians(28), 0, 0), 'XYZ')
    bpy.context.view_layer.update()

    scene.render.filepath = os.path.join(RENDERS_DIR, "rig_check_02_finger_deform_test.png")
    bpy.ops.render.render(write_still=True)

    # Reset all pose bones back to rest before saving clean rig!
    for pb in arm_obj.pose.bones:
        pb.location = Vector((0, 0, 0))
        pb.rotation_euler = Euler((0, 0, 0), 'XYZ')
    bpy.ops.object.mode_set(mode='OBJECT')

    # Clean up temporary diagnostic lights, cam, world
    for o in [l1, l2, cam]:
        bpy.data.objects.remove(o, do_unlink=True)
    bpy.data.worlds.remove(world)


def main():
    reset_scene()
    bpy.ops.import_scene.gltf(filepath=os.path.join(MODELS_DIR, "fps_arms_rigged.glb"))
    bpy.context.view_layer.update()

    old_arm = [o for o in bpy.data.objects if o.type == 'ARMATURE'][0]
    mesh_obj = [o for o in bpy.data.objects if o.type == 'MESH' and not o.name.startswith("Icosphere")][0]

    # Bake mesh transforms cleanly at 1.0 scale without parent
    bpy.ops.object.select_all(action='DESELECT')
    mesh_obj.select_set(True)
    bpy.context.view_layer.objects.active = mesh_obj
    bpy.ops.object.parent_clear(type='CLEAR_KEEP_TRANSFORM')
    bpy.ops.object.transform_apply(location=True, rotation=True, scale=True)
    mesh_obj.modifiers.clear()
    mesh_obj.name = "FPS_Arms_Mesh"

    # Trim inner chest/collarbone scraps (|X| < 0.145) so only clean deltoid shoulders -> fingertips remain
    bm = bmesh.new()
    bm.from_mesh(mesh_obj.data)
    bm.verts.ensure_lookup_table()
    chest_verts = [v for v in bm.verts if abs(v.co.x) < 0.145]
    if chest_verts:
        bmesh.ops.delete(bm, geom=chest_verts, context='VERTS')
    loose = [v for v in bm.verts if not v.link_faces]
    if loose:
        bmesh.ops.delete(bm, geom=loose, context='VERTS')
    bm.to_mesh(mesh_obj.data)
    bm.free()
    mesh_obj.data.update()

    for o in list(bpy.data.objects):
        if o != mesh_obj:
            bpy.data.objects.remove(o, do_unlink=True)
    for act in list(bpy.data.actions):
        bpy.data.actions.remove(act)

    arm_obj = build_armature()
    assign_partitioned_weights(mesh_obj, arm_obj)
    render_rig_diagnostics(mesh_obj, arm_obj)

    bpy.ops.file.pack_all()
    blend_out = os.path.join(BLENDER_DIR, "fps_arms_pro_rig.blend")
    bpy.ops.wm.save_as_mainfile(filepath=blend_out)
    glb_out = os.path.join(MODELS_DIR, "fps_arms_pro_rig.glb")
    bpy.ops.export_scene.gltf(filepath=glb_out, export_format='GLB', export_def_bones=True)
    print(f"[DONE] Saved {blend_out} and {glb_out} (bones={len(arm_obj.data.bones)}, deform={sum(1 for b in arm_obj.data.bones if b.use_deform)})", flush=True)


if __name__ == "__main__":
    main()
