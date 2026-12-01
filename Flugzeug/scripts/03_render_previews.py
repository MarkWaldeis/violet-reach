import bpy
import math
import mathutils
import os

PROJECT_DIR = r"C:\Users\Mark Waldeis\.gemini\antigravity\scratch\transporter-game-asset"
BLEND_PATH = os.path.join(PROJECT_DIR, "blend", "Transporter_GameReady.blend")
VIDEOS_DIR = os.path.join(PROJECT_DIR, "videos")
CHECKS_DIR = os.path.join(PROJECT_DIR, "checks")


def setup_render_engine(scene):
    scene.render.engine = 'BLENDER_EEVEE'
    scene.render.resolution_x = 1280
    scene.render.resolution_y = 720
    scene.render.resolution_percentage = 100
    scene.render.fps = 30
    scene.render.fps_base = 1.0
    if hasattr(scene.eevee, 'taa_render_samples'):
        scene.eevee.taa_render_samples = 12
    try:
        scene.view_settings.view_transform = 'AgX'
        scene.view_settings.look = 'AgX - Medium Contrast'
    except Exception:
        pass
    scene.view_settings.exposure = 0.15


def set_video_output(scene, filepath):
    s = scene.render.image_settings
    if hasattr(s, 'media_type'):
        s.media_type = 'VIDEO'
    s.file_format = 'FFMPEG'
    scene.render.ffmpeg.format = 'MPEG4'
    scene.render.ffmpeg.codec = 'H264'
    scene.render.ffmpeg.constant_rate_factor = 'MEDIUM'
    scene.render.ffmpeg.ffmpeg_preset = 'GOOD'
    scene.render.use_file_extension = True
    scene.render.filepath = filepath


def set_png_output(scene, filepath):
    s = scene.render.image_settings
    if hasattr(s, 'media_type'):
        s.media_type = 'IMAGE'
    s.file_format = 'PNG'
    scene.render.filepath = filepath


def create_thruster_core(name, nozzle_world_pos, bone_name, arm_obj, fx_mat, col_fx):
    """
    Create a recessed glowing exhaust core disc + subtle soft plume cone strictly inside/below
    the actual nozzle throat, bound with Armature modifier + 1.0 vertex weight so it tracks
    the nacelle bone identically to the nacelle mesh (zero parent_bone tail offset).
    """
    bpy.ops.mesh.primitive_cylinder_add(vertices=20, radius=0.072, depth=0.03, location=nozzle_world_pos)
    disc = bpy.context.active_object
    disc.name = name
    disc.data.materials.append(fx_mat)
    disc.parent = arm_obj
    vg = disc.vertex_groups.new(name=bone_name)
    vg.add([v.index for v in disc.data.vertices], 1.0, 'REPLACE')
    mod = disc.modifiers.new("Armature", 'ARMATURE')
    mod.object = arm_obj
    mod.use_vertex_groups = True
    for c in list(disc.users_collection):
        c.objects.unlink(disc)
    col_fx.objects.link(disc)
    return disc


def setup_studio(scene, arm_obj):
    world = bpy.data.worlds.new("PreviewWorld")
    scene.world = world
    nt = world.node_tree
    nt.nodes.clear()
    out = nt.nodes.new("ShaderNodeOutputWorld")
    bg = nt.nodes.new("ShaderNodeBackground")
    bg.inputs["Color"].default_value = (0.10, 0.13, 0.18, 1.0)
    bg.inputs["Strength"].default_value = 1.15
    nt.links.new(bg.outputs["Background"], out.inputs["Surface"])

    for lname, ltype, rot_deg, energy, color in [
        ("KeySun", 'SUN', (52, 10, 42), 3.4, (1.0, 0.96, 0.90)),
        ("RimSun", 'SUN', (58, -5, -138), 2.3, (0.76, 0.88, 1.0)),
        ("FillSun", 'SUN', (-40, 0, 120), 0.75, (0.85, 0.90, 1.0)),
    ]:
        ld = bpy.data.lights.new(lname, type=ltype)
        ld.energy = energy
        ld.color = color
        lo = bpy.data.objects.new(lname, ld)
        lo.rotation_euler = tuple(math.radians(a) for a in rot_deg)
        scene.collection.objects.link(lo)

    # Landing Pad at Z=0
    col_pad = bpy.data.collections.new("COL_PreviewPad")
    scene.collection.children.link(col_pad)

    bpy.ops.mesh.primitive_cylinder_add(vertices=16, radius=1.95, depth=0.04, location=(0.0, 0.0, -0.02))
    pad = bpy.context.active_object
    pad.name = "Preview_LandingPad"
    pmat = bpy.data.materials.new("MAT_Pad")
    bsdf = pmat.node_tree.nodes.get("Principled BSDF")
    if bsdf:
        bsdf.inputs["Base Color"].default_value = (0.06, 0.07, 0.09, 1.0)
        bsdf.inputs["Metallic"].default_value = 0.55
        bsdf.inputs["Roughness"].default_value = 0.55
    pad.data.materials.append(pmat)
    for c in list(pad.users_collection):
        c.objects.unlink(pad)
    col_pad.objects.link(pad)

    bpy.ops.mesh.primitive_torus_add(major_radius=1.45, minor_radius=0.012, major_segments=48, minor_segments=8, location=(0.0, 0.0, 0.002))
    ring = bpy.context.active_object
    ring.name = "Preview_PadRing"
    rmat = bpy.data.materials.new("MAT_PadRing")
    rbsdf = rmat.node_tree.nodes.get("Principled BSDF")
    if rbsdf:
        rbsdf.inputs["Base Color"].default_value = (1.0, 0.55, 0.12, 1.0)
        if "Emission Color" in rbsdf.inputs:
            rbsdf.inputs["Emission Color"].default_value = (1.0, 0.50, 0.10, 1.0)
        if "Emission Strength" in rbsdf.inputs:
            rbsdf.inputs["Emission Strength"].default_value = 2.8
    ring.data.materials.append(rmat)
    for c in list(ring.users_collection):
        c.objects.unlink(ring)
    col_pad.objects.link(ring)

    # Translucent glowing exhaust cores inside exact nacelle nozzle throats
    col_fx = bpy.data.collections.new("COL_PreviewFX")
    scene.collection.children.link(col_fx)
    fx_mat = bpy.data.materials.new("MAT_ThrusterGlow")
    fbsdf = fx_mat.node_tree.nodes.get("Principled BSDF")
    if fbsdf:
        fbsdf.inputs["Base Color"].default_value = (0.25, 0.72, 1.0, 1.0)
        if "Emission Color" in fbsdf.inputs:
            fbsdf.inputs["Emission Color"].default_value = (0.25, 0.72, 1.0, 1.0)
        if "Emission Strength" in fbsdf.inputs:
            fbsdf.inputs["Emission Strength"].default_value = 6.5

    # Exact nacelle nozzle center in rest pose:
    # Nacelle_Port world bbox: X=[0.052..0.537], Y=[-0.946..-0.593], Z=[0.303..0.916]
    # Nozzle mouth is centered at X~0.29, Y~-0.77 (Port) / +0.77 (Starboard), Z~0.36 (inside skirt!)
    create_thruster_core("FX_Core_Port", (0.295, -0.770, 0.365), "nacelle_port", arm_obj, fx_mat, col_fx)
    create_thruster_core("FX_Core_Starboard", (0.295, 0.770, 0.365), "nacelle_starboard", arm_obj, fx_mat, col_fx)

    # Also attach subtle warm-cyan point lights inside the nozzles so exhaust illuminates the inner bell!
    for side, bname, lpos in [
        ("Port", "nacelle_port", (0.295, -0.770, 0.28)),
        ("Starboard", "nacelle_starboard", (0.295, 0.770, 0.28)),
    ]:
        pl_d = bpy.data.lights.new(f"FX_Light_{side}", type='POINT')
        pl_d.energy = 12.0
        pl_d.color = (0.35, 0.75, 1.0)
        pl_d.shadow_soft_size = 0.08
        pl = bpy.data.objects.new(f"FX_Light_{side}", pl_d)
        pl.location = lpos
        pl.parent = arm_obj
        pl.parent_type = 'BONE'
        pl.parent_bone = bname
        bmat = arm_obj.matrix_world @ arm_obj.pose.bones[bname].matrix
        pl.matrix_parent_inverse = bmat.inverted()
        for c in list(pl.users_collection):
            c.objects.unlink(pl)
        col_fx.objects.link(pl)

    cam_d = bpy.data.cameras.new("PreviewCam")
    cam_d.lens = 36
    cam = bpy.data.objects.new("PreviewCam", cam_d)
    scene.collection.objects.link(cam)
    scene.camera = cam

    target = bpy.data.objects.new("PreviewCamTarget", None)
    scene.collection.objects.link(target)
    cst = cam.constraints.new('TRACK_TO')
    cst.target = target
    cst.track_axis = 'TRACK_NEGATIVE_Z'
    cst.up_axis = 'UP_Y'

    return col_pad, col_fx, fx_mat, cam, target, bg


def set_nla_sequence(arm_obj, sequence_items):
    ad = arm_obj.animation_data
    ad.action = None
    for tr in list(ad.nla_tracks):
        ad.nla_tracks.remove(tr)

    track = ad.nla_tracks.new()
    track.name = "PreviewSeq"
    track.mute = False

    for act_name, start_f, repeat in sequence_items:
        act = bpy.data.actions[act_name]
        strip = track.strips.new(act_name, int(start_f), act)
        strip.repeat = repeat
        strip.extrapolation = 'HOLD'
        if hasattr(strip, "action_slot") and act.slots:
            strip.action_slot = act.slots[0]


def key_cam(cam, target, frame, cam_pos, target_pos):
    cam.location = mathutils.Vector(cam_pos)
    target.location = mathutils.Vector(target_pos)
    cam.keyframe_insert(data_path="location", frame=frame)
    target.keyframe_insert(data_path="location", frame=frame)


def clear_cam_keys(cam, target):
    for obj in (cam, target):
        if obj.animation_data:
            obj.animation_data.action = None


def main():
    bpy.ops.wm.open_mainfile(filepath=BLEND_PATH)
    scene = bpy.context.scene
    arm_obj = bpy.data.objects["ARM_Transporter"]

    setup_render_engine(scene)
    col_pad, col_fx, fx_mat, cam, target, bg = setup_studio(scene, arm_obj)

    def set_fx_mode(show_pad, show_thrusters, boost=False, sky_col=(0.10, 0.13, 0.18, 1.0)):
        col_pad.hide_render = not show_pad
        col_fx.hide_render = not show_thrusters
        bg.inputs["Color"].default_value = sky_col
        fbsdf = fx_mat.node_tree.nodes.get("Principled BSDF")
        if fbsdf:
            if boost:
                fbsdf.inputs["Base Color"].default_value = (1.0, 0.48, 0.12, 1.0)
                if "Emission Color" in fbsdf.inputs:
                    fbsdf.inputs["Emission Color"].default_value = (1.0, 0.45, 0.10, 1.0)
                if "Emission Strength" in fbsdf.inputs:
                    fbsdf.inputs["Emission Strength"].default_value = 14.0
            else:
                fbsdf.inputs["Base Color"].default_value = (0.25, 0.72, 1.0, 1.0)
                if "Emission Color" in fbsdf.inputs:
                    fbsdf.inputs["Emission Color"].default_value = (0.25, 0.72, 1.0, 1.0)
                if "Emission Strength" in fbsdf.inputs:
                    fbsdf.inputs["Emission Strength"].default_value = 6.5

    # Re-render 03..08 with crisp recessed nozzle glow + wider chase framing (01, 02, 09 already clean without thrusters)
    # 3. Takeoff (1..120)
    clear_cam_keys(cam, target)
    set_nla_sequence(arm_obj, [("AN_Transporter_Takeoff", 1, 1.0)])
    set_fx_mode(show_pad=True, show_thrusters=True, boost=False)
    key_cam(cam, target, 1, (-2.35, -2.05, 0.85), (0.0, 0.0, 0.42))
    key_cam(cam, target, 60, (-2.60, -2.25, 1.40), (0.0, 0.0, 1.15))
    key_cam(cam, target, 120, (-2.75, -2.40, 2.00), (0.0, 0.0, 1.72))
    scene.frame_start = 1
    scene.frame_end = 120
    set_video_output(scene, os.path.join(VIDEOS_DIR, "03_Takeoff.mp4"))
    bpy.ops.render.render(animation=True)
    scene.frame_set(75)
    set_png_output(scene, os.path.join(CHECKS_DIR, "video_check_takeoff_mid.png"))
    bpy.ops.render.render(write_still=True)
    print("Rendered 03_Takeoff.mp4")

    # 4. Landing (1..120)
    clear_cam_keys(cam, target)
    set_nla_sequence(arm_obj, [("AN_Transporter_Landing", 1, 1.0)])
    set_fx_mode(show_pad=True, show_thrusters=True, boost=False)
    key_cam(cam, target, 1, (-2.75, -2.40, 2.00), (0.0, 0.0, 1.72))
    key_cam(cam, target, 60, (-2.60, -2.25, 1.40), (0.0, 0.0, 1.15))
    key_cam(cam, target, 120, (-2.35, -2.05, 0.85), (0.0, 0.0, 0.42))
    scene.frame_start = 1
    scene.frame_end = 120
    set_video_output(scene, os.path.join(VIDEOS_DIR, "04_Landing.mp4"))
    bpy.ops.render.render(animation=True)
    print("Rendered 04_Landing.mp4")

    # 5. Hover Idle (1..90)
    clear_cam_keys(cam, target)
    set_nla_sequence(arm_obj, [("AN_Transporter_Hover_Idle", 1, 1.0)])
    set_fx_mode(show_pad=False, show_thrusters=True, boost=False, sky_col=(0.09, 0.14, 0.22, 1.0))
    key_cam(cam, target, 1, (-2.15, -1.90, 1.65), (0.0, 0.0, 1.78))
    scene.frame_start = 1
    scene.frame_end = 90
    set_video_output(scene, os.path.join(VIDEOS_DIR, "05_Hover_Idle.mp4"))
    bpy.ops.render.render(animation=True)
    print("Rendered 05_Hover_Idle.mp4")

    # 6. Flight Cruise (1..90)
    clear_cam_keys(cam, target)
    set_nla_sequence(arm_obj, [("AN_Transporter_Flight_Cruise", 1, 1.0)])
    set_fx_mode(show_pad=False, show_thrusters=True, boost=False, sky_col=(0.08, 0.13, 0.21, 1.0))
    key_cam(cam, target, 1, (-2.15, -1.90, 1.90), (0.0, 0.0, 1.78))
    scene.frame_start = 1
    scene.frame_end = 90
    set_video_output(scene, os.path.join(VIDEOS_DIR, "06_Flight_Cruise.mp4"))
    bpy.ops.render.render(animation=True)
    print("Rendered 06_Flight_Cruise.mp4")

    # 7. Flight BankLeft + BankRight (1..135) - wider chase camera so full wingspan stays in frame
    clear_cam_keys(cam, target)
    set_nla_sequence(arm_obj, [
        ("AN_Transporter_Flight_Cruise", 1, 0.1667),
        ("AN_Transporter_Flight_BankLeft", 16, 1.0),
        ("AN_Transporter_Flight_BankRight", 76, 1.0),
    ])
    set_fx_mode(show_pad=False, show_thrusters=True, boost=False, sky_col=(0.08, 0.13, 0.21, 1.0))
    key_cam(cam, target, 1, (3.10, -1.00, 2.38), (0.0, 0.0, 1.78))
    scene.frame_start = 1
    scene.frame_end = 135
    set_video_output(scene, os.path.join(VIDEOS_DIR, "07_Flight_BankLeft_BankRight.mp4"))
    bpy.ops.render.render(animation=True)
    scene.frame_set(45)
    set_png_output(scene, os.path.join(CHECKS_DIR, "video_check_bank_mid.png"))
    bpy.ops.render.render(write_still=True)
    print("Rendered 07_Flight_BankLeft_BankRight.mp4")

    # 8. Flight Boost (1..60) - wider rear chase camera
    clear_cam_keys(cam, target)
    set_nla_sequence(arm_obj, [("AN_Transporter_Flight_Boost", 1, 1.0)])
    set_fx_mode(show_pad=False, show_thrusters=True, boost=True, sky_col=(0.07, 0.10, 0.17, 1.0))
    key_cam(cam, target, 1, (2.95, -1.10, 2.22), (0.0, 0.0, 1.78))
    scene.frame_start = 1
    scene.frame_end = 60
    set_video_output(scene, os.path.join(VIDEOS_DIR, "08_Flight_Boost.mp4"))
    bpy.ops.render.render(animation=True)
    print("Rendered 08_Flight_Boost.mp4")

    print("RE-RENDERED 03..08 PREVIEW VIDEOS SUCCESSFULLY.")


if __name__ == "__main__":
    main()
