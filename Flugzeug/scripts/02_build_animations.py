import bpy
import math
import os

PROJECT_DIR = r"C:\Users\Mark Waldeis\.gemini\antigravity\scratch\transporter-game-asset"
BLEND_PATH = os.path.join(PROJECT_DIR, "blend", "Transporter_GameReady.blend")

# Verified mechanical pose constants (degrees, XYZ Euler)
RAMP_CLOSED = (0.0, -122.0, 0.0)
RAMP_OPEN = (0.0, 14.0, 0.0)
REAR_PORT_CLOSED = (0.0, 0.0, 0.0)
REAR_PORT_OPEN = (0.0, 0.0, -96.0)
REAR_STBD_CLOSED = (0.0, 0.0, 0.0)
REAR_STBD_OPEN = (0.0, 0.0, 96.0)
SIDE_DOOR_CLOSED = (0.0, 0.0, 0.0)
SIDE_DOOR_OPEN = (105.0, 0.0, 0.0)

NACELLE_VTOL = (0.0, 0.0, 0.0)
NACELLE_CRUISE = (0.0, -82.0, 0.0)
NACELLE_BOOST = (0.0, -88.0, 0.0)

GEAR_RETRACT = {
    "gear_nose": ((0.04, 0.0, 0.05), (0.0, 52.0, 0.0)),
    "gear_rear_port": ((0.0, 0.06, 0.06), (118.0, 0.0, 0.0)),
    "gear_rear_starboard": ((0.0, -0.06, 0.06), (-118.0, 0.0, 0.0)),
}
GEAR_EXTEND = {
    "gear_nose": ((0.0, 0.0, 0.0), (0.0, 0.0, 0.0)),
    "gear_rear_port": ((0.0, 0.0, 0.0), (0.0, 0.0, 0.0)),
    "gear_rear_starboard": ((0.0, 0.0, 0.0), (0.0, 0.0, 0.0)),
}

ALL_BONES = [
    "root",
    "hull",
    "nacelle_port",
    "nacelle_starboard",
    "gear_nose",
    "gear_rear_port",
    "gear_rear_starboard",
    "door_side_port",
    "hatch_rear_ramp",
    "hatch_rear_door_port",
    "hatch_rear_door_starboard",
]


def iter_action_fcurves(action):
    """Blender 5.x slotted action + legacy action fcurve iterator."""
    if hasattr(action, "layers") and action.layers:
        for layer in action.layers:
            for strip in layer.strips:
                if hasattr(strip, "channelbags"):
                    for cb in strip.channelbags:
                        for fc in cb.fcurves:
                            yield fc
    elif hasattr(action, "fcurves"):
        for fc in action.fcurves:
            yield fc


def smooth_action_curves(action):
    for fc in iter_action_fcurves(action):
        for kp in fc.keyframe_points:
            kp.interpolation = 'BEZIER'
            kp.handle_left_type = 'AUTO_CLAMPED'
            kp.handle_right_type = 'AUTO_CLAMPED'
        fc.update()


def reset_pose(arm_obj):
    for pb in arm_obj.pose.bones:
        pb.rotation_mode = 'XYZ'
        pb.location = (0.0, 0.0, 0.0)
        pb.rotation_euler = (0.0, 0.0, 0.0)
        pb.scale = (1.0, 1.0, 1.0)


def key_bone(arm_obj, bone_name, frame, loc=None, rot_deg=None):
    pb = arm_obj.pose.bones[bone_name]
    pb.rotation_mode = 'XYZ'
    if loc is not None:
        pb.location = tuple(loc)
        pb.keyframe_insert(data_path="location", frame=frame)
    if rot_deg is not None:
        pb.rotation_euler = tuple(math.radians(a) for a in rot_deg)
        pb.keyframe_insert(data_path="rotation_euler", frame=frame)


def set_baseline_pose(arm_obj, frame, airborne_z=0.0, gear_up=False, nacelles_deg=NACELLE_VTOL):
    key_bone(arm_obj, "root", frame, loc=(0.0, 0.0, airborne_z), rot_deg=(0.0, 0.0, 0.0))
    key_bone(arm_obj, "hull", frame, loc=(0.0, 0.0, 0.0), rot_deg=(0.0, 0.0, 0.0))
    key_bone(arm_obj, "nacelle_port", frame, rot_deg=nacelles_deg)
    key_bone(arm_obj, "nacelle_starboard", frame, rot_deg=nacelles_deg)
    gear_cfg = GEAR_RETRACT if gear_up else GEAR_EXTEND
    for gname, (gloc, grot) in gear_cfg.items():
        key_bone(arm_obj, gname, frame, loc=gloc, rot_deg=grot)
    key_bone(arm_obj, "door_side_port", frame, rot_deg=SIDE_DOOR_CLOSED)
    key_bone(arm_obj, "hatch_rear_ramp", frame, rot_deg=RAMP_CLOSED)
    key_bone(arm_obj, "hatch_rear_door_port", frame, rot_deg=REAR_PORT_CLOSED)
    key_bone(arm_obj, "hatch_rear_door_starboard", frame, rot_deg=REAR_STBD_CLOSED)


def start_action(arm_obj, name):
    old = bpy.data.actions.get(name)
    if old:
        bpy.data.actions.remove(old)
    act = bpy.data.actions.new(name=name)
    act.use_fake_user = True
    if not arm_obj.animation_data:
        arm_obj.animation_data_create()
    arm_obj.animation_data.action = act
    # Ensure slot binding for Blender 5.x
    if hasattr(act, "slots") and not act.slots:
        act.slots.new(id_type='OBJECT', name=arm_obj.name)
    if hasattr(arm_obj.animation_data, "action_slot") and act.slots:
        arm_obj.animation_data.action_slot = act.slots[0]
    reset_pose(arm_obj)
    return act


def finish_action(arm_obj, act, frame_start, frame_end, push_nla=True):
    smooth_action_curves(act)
    act.use_frame_range = True
    act.frame_start = float(frame_start)
    act.frame_end = float(frame_end)
    if push_nla:
        track = arm_obj.animation_data.nla_tracks.new()
        track.name = act.name
        strip = track.strips.new(act.name, int(frame_start), act)
        strip.name = act.name
        if hasattr(strip, "action_slot") and act.slots:
            strip.action_slot = act.slots[0]
        track.mute = True
    arm_obj.animation_data.action = None


def main():
    bpy.ops.wm.open_mainfile(filepath=BLEND_PATH)
    scene = bpy.context.scene
    scene.render.fps = 30
    scene.render.fps_base = 1.0

    arm_obj = bpy.data.objects["ARM_Transporter"]
    arm_obj.rotation_mode = 'XYZ'
    if arm_obj.animation_data:
        for tr in list(arm_obj.animation_data.nla_tracks):
            arm_obj.animation_data.nla_tracks.remove(tr)
        arm_obj.animation_data.action = None

    specs = []

    # 1. AN_Transporter_Idle_Ground (1..90 loop)
    act = start_action(arm_obj, "AN_Transporter_Idle_Ground")
    set_baseline_pose(arm_obj, 1, airborne_z=0.0, gear_up=False, nacelles_deg=NACELLE_VTOL)
    set_baseline_pose(arm_obj, 90, airborne_z=0.0, gear_up=False, nacelles_deg=NACELLE_VTOL)
    for f, dy in [(1, 0.0), (23, 0.6), (45, -0.5), (68, 0.5), (90, 0.0)]:
        key_bone(arm_obj, "nacelle_port", f, rot_deg=(0.0, dy, 0.0))
        key_bone(arm_obj, "nacelle_starboard", f, rot_deg=(0.0, -dy * 0.8, 0.0))
    for f, dz in [(1, 0.0), (45, 0.002), (90, 0.0)]:
        key_bone(arm_obj, "hull", f, loc=(0.0, 0.0, dz), rot_deg=(0.0, 0.0, 0.0))
    finish_action(arm_obj, act, 1, 90)
    specs.append(("AN_Transporter_Idle_Ground", 1, 90, True))

    # 2. AN_Transporter_RearHatch_Open (1..60)
    act = start_action(arm_obj, "AN_Transporter_RearHatch_Open")
    set_baseline_pose(arm_obj, 1, airborne_z=0.0, gear_up=False, nacelles_deg=NACELLE_VTOL)
    # Brief unlatch pulse f1->8
    key_bone(arm_obj, "hatch_rear_ramp", 8, rot_deg=(0.0, -116.0, 0.0))
    key_bone(arm_obj, "hatch_rear_door_port", 8, rot_deg=(0.0, 0.0, -4.0))
    key_bone(arm_obj, "hatch_rear_door_starboard", 8, rot_deg=(0.0, 0.0, 4.0))
    # Bi-fold doors swing open first f8->42, slight overshoot settle f42->48
    key_bone(arm_obj, "hatch_rear_door_port", 40, rot_deg=(0.0, 0.0, -99.0))
    key_bone(arm_obj, "hatch_rear_door_starboard", 40, rot_deg=(0.0, 0.0, 99.0))
    key_bone(arm_obj, "hatch_rear_door_port", 48, rot_deg=REAR_PORT_OPEN)
    key_bone(arm_obj, "hatch_rear_door_starboard", 48, rot_deg=REAR_STBD_OPEN)
    key_bone(arm_obj, "hatch_rear_door_port", 60, rot_deg=REAR_PORT_OPEN)
    key_bone(arm_obj, "hatch_rear_door_starboard", 60, rot_deg=REAR_STBD_OPEN)
    # Lower ramp drops down to ground f12->52 with heavy hydraulic settle f52->60
    key_bone(arm_obj, "hatch_rear_ramp", 12, rot_deg=(0.0, -110.0, 0.0))
    key_bone(arm_obj, "hatch_rear_ramp", 52, rot_deg=(0.0, 15.5, 0.0))
    key_bone(arm_obj, "hatch_rear_ramp", 56, rot_deg=(0.0, 13.0, 0.0))
    key_bone(arm_obj, "hatch_rear_ramp", 60, rot_deg=RAMP_OPEN)
    # Subtle hull suspension reaction
    key_bone(arm_obj, "hull", 52, loc=(0.0, 0.0, -0.004), rot_deg=(0.0, 0.5, 0.0))
    key_bone(arm_obj, "hull", 60, loc=(0.0, 0.0, 0.0), rot_deg=(0.0, 0.0, 0.0))
    finish_action(arm_obj, act, 1, 60)
    specs.append(("AN_Transporter_RearHatch_Open", 1, 60, False))

    # 3. AN_Transporter_RearHatch_Close (1..60)
    act = start_action(arm_obj, "AN_Transporter_RearHatch_Close")
    set_baseline_pose(arm_obj, 1, airborne_z=0.0, gear_up=False, nacelles_deg=NACELLE_VTOL)
    set_baseline_pose(arm_obj, 60, airborne_z=0.0, gear_up=False, nacelles_deg=NACELLE_VTOL)
    # Start open at f1
    key_bone(arm_obj, "hatch_rear_ramp", 1, rot_deg=RAMP_OPEN)
    key_bone(arm_obj, "hatch_rear_door_port", 1, rot_deg=REAR_PORT_OPEN)
    key_bone(arm_obj, "hatch_rear_door_starboard", 1, rot_deg=REAR_STBD_OPEN)
    # Ramp lifts first f1->46
    key_bone(arm_obj, "hatch_rear_ramp", 8, rot_deg=(0.0, 8.0, 0.0))
    key_bone(arm_obj, "hatch_rear_ramp", 46, rot_deg=(0.0, -124.0, 0.0))
    key_bone(arm_obj, "hatch_rear_ramp", 54, rot_deg=RAMP_CLOSED)
    key_bone(arm_obj, "hatch_rear_ramp", 60, rot_deg=RAMP_CLOSED)
    # Bi-fold doors close f16->54 with latch settle f54->60
    key_bone(arm_obj, "hatch_rear_door_port", 16, rot_deg=REAR_PORT_OPEN)
    key_bone(arm_obj, "hatch_rear_door_starboard", 16, rot_deg=REAR_STBD_OPEN)
    key_bone(arm_obj, "hatch_rear_door_port", 52, rot_deg=(0.0, 0.0, 1.5))
    key_bone(arm_obj, "hatch_rear_door_starboard", 52, rot_deg=(0.0, 0.0, -1.5))
    key_bone(arm_obj, "hatch_rear_door_port", 60, rot_deg=REAR_PORT_CLOSED)
    key_bone(arm_obj, "hatch_rear_door_starboard", 60, rot_deg=REAR_STBD_CLOSED)
    finish_action(arm_obj, act, 1, 60)
    specs.append(("AN_Transporter_RearHatch_Close", 1, 60, False))

    # 4. AN_Transporter_SideDoor_Open (1..45)
    act = start_action(arm_obj, "AN_Transporter_SideDoor_Open")
    set_baseline_pose(arm_obj, 1, airborne_z=0.0, gear_up=False, nacelles_deg=NACELLE_VTOL)
    key_bone(arm_obj, "door_side_port", 6, rot_deg=(4.0, 0.0, 0.0))
    key_bone(arm_obj, "door_side_port", 36, rot_deg=(108.0, 0.0, 0.0))
    key_bone(arm_obj, "door_side_port", 41, rot_deg=(103.0, 0.0, 0.0))
    key_bone(arm_obj, "door_side_port", 45, rot_deg=SIDE_DOOR_OPEN)
    finish_action(arm_obj, act, 1, 45)
    specs.append(("AN_Transporter_SideDoor_Open", 1, 45, False))

    # 5. AN_Transporter_SideDoor_Close (1..45)
    act = start_action(arm_obj, "AN_Transporter_SideDoor_Close")
    set_baseline_pose(arm_obj, 1, airborne_z=0.0, gear_up=False, nacelles_deg=NACELLE_VTOL)
    set_baseline_pose(arm_obj, 45, airborne_z=0.0, gear_up=False, nacelles_deg=NACELLE_VTOL)
    key_bone(arm_obj, "door_side_port", 1, rot_deg=SIDE_DOOR_OPEN)
    key_bone(arm_obj, "door_side_port", 7, rot_deg=(100.0, 0.0, 0.0))
    key_bone(arm_obj, "door_side_port", 38, rot_deg=(-1.5, 0.0, 0.0))
    key_bone(arm_obj, "door_side_port", 45, rot_deg=SIDE_DOOR_CLOSED)
    finish_action(arm_obj, act, 1, 45)
    specs.append(("AN_Transporter_SideDoor_Close", 1, 45, False))

    # 6. AN_Transporter_Takeoff (1..120)
    act = start_action(arm_obj, "AN_Transporter_Takeoff")
    set_baseline_pose(arm_obj, 1, airborne_z=0.0, gear_up=False, nacelles_deg=NACELLE_VTOL)
    # Spool-up & liftoff root Z
    key_bone(arm_obj, "root", 18, loc=(0.0, 0.0, 0.02))
    key_bone(arm_obj, "root", 45, loc=(0.0, 0.0, 0.65))
    key_bone(arm_obj, "root", 85, loc=(0.0, 0.0, 1.32))
    key_bone(arm_obj, "root", 120, loc=(0.0, 0.0, 1.35))
    # Hull attitude: slight compression f8, nose-up VTOL climb f35, cruise forward pitch f120
    key_bone(arm_obj, "hull", 8, loc=(0.0, 0.0, -0.01), rot_deg=(0.0, 1.0, 0.0))
    key_bone(arm_obj, "hull", 22, loc=(0.0, 0.0, 0.0), rot_deg=(0.6, 3.5, 0.0))
    key_bone(arm_obj, "hull", 60, loc=(0.0, 0.0, 0.0), rot_deg=(-0.8, 2.5, 0.0))
    key_bone(arm_obj, "hull", 95, loc=(0.0, 0.0, 0.0), rot_deg=(0.0, -1.5, 0.0))
    key_bone(arm_obj, "hull", 120, loc=(0.0, 0.0, 0.0), rot_deg=(0.0, -4.0, 0.0))
    # Landing gear retracts cleanly (nose leads slightly at f56, rear at f60 -> tucked by f92)
    for gname, (gloc_e, grot_e) in GEAR_EXTEND.items():
        key_bone(arm_obj, gname, 54 if gname == "gear_nose" else 58, loc=gloc_e, rot_deg=grot_e)
    for gname, (gloc_r, grot_r) in GEAR_RETRACT.items():
        key_bone(arm_obj, gname, 88 if gname == "gear_nose" else 94, loc=gloc_r, rot_deg=grot_r)
        key_bone(arm_obj, gname, 120, loc=gloc_r, rot_deg=grot_r)
    # Nacelles stabilize vertical during climb (f1..76), then tilt smoothly to cruise (f78..118)
    key_bone(arm_obj, "nacelle_port", 20, rot_deg=(0.0, 3.0, 0.0))
    key_bone(arm_obj, "nacelle_starboard", 20, rot_deg=(0.0, 3.0, 0.0))
    key_bone(arm_obj, "nacelle_port", 76, rot_deg=(0.0, -2.0, 0.0))
    key_bone(arm_obj, "nacelle_starboard", 76, rot_deg=(0.0, -2.0, 0.0))
    key_bone(arm_obj, "nacelle_port", 118, rot_deg=NACELLE_CRUISE)
    key_bone(arm_obj, "nacelle_starboard", 118, rot_deg=NACELLE_CRUISE)
    key_bone(arm_obj, "nacelle_port", 120, rot_deg=NACELLE_CRUISE)
    key_bone(arm_obj, "nacelle_starboard", 120, rot_deg=NACELLE_CRUISE)
    finish_action(arm_obj, act, 1, 120)
    specs.append(("AN_Transporter_Takeoff", 1, 120, False))

    # 7. AN_Transporter_Landing (1..120)
    act = start_action(arm_obj, "AN_Transporter_Landing")
    set_baseline_pose(arm_obj, 1, airborne_z=1.35, gear_up=True, nacelles_deg=NACELLE_CRUISE)
    key_bone(arm_obj, "hull", 1, loc=(0.0, 0.0, 0.0), rot_deg=(0.0, -4.0, 0.0))
    # Nacelles flare forward/vertical f1..40 with nose-up deceleration flare
    key_bone(arm_obj, "hull", 28, loc=(0.0, 0.0, 0.0), rot_deg=(0.5, 7.5, 0.0))
    key_bone(arm_obj, "nacelle_port", 40, rot_deg=(0.0, 6.0, 0.0))
    key_bone(arm_obj, "nacelle_starboard", 40, rot_deg=(0.0, 6.0, 0.0))
    key_bone(arm_obj, "nacelle_port", 75, rot_deg=NACELLE_VTOL)
    key_bone(arm_obj, "nacelle_starboard", 75, rot_deg=NACELLE_VTOL)
    key_bone(arm_obj, "nacelle_port", 120, rot_deg=NACELLE_VTOL)
    key_bone(arm_obj, "nacelle_starboard", 120, rot_deg=NACELLE_VTOL)
    # Landing gear deploys f26..64 (rear leads slightly)
    for gname, (gloc_r, grot_r) in GEAR_RETRACT.items():
        key_bone(arm_obj, gname, 24 if "rear" in gname else 28, loc=gloc_r, rot_deg=grot_r)
    for gname, (gloc_e, grot_e) in GEAR_EXTEND.items():
        key_bone(arm_obj, gname, 60 if "rear" in gname else 65, loc=gloc_e, rot_deg=grot_e)
        key_bone(arm_obj, gname, 120, loc=gloc_e, rot_deg=grot_e)
    # Controlled VTOL descent f30->105 + suspension cushion settle f105->120
    key_bone(arm_obj, "root", 30, loc=(0.0, 0.0, 1.25))
    key_bone(arm_obj, "root", 75, loc=(0.0, 0.0, 0.45))
    key_bone(arm_obj, "root", 104, loc=(0.0, 0.0, 0.0))
    key_bone(arm_obj, "root", 120, loc=(0.0, 0.0, 0.0))
    key_bone(arm_obj, "hull", 75, loc=(0.0, 0.0, 0.0), rot_deg=(-0.6, 2.0, 0.0))
    key_bone(arm_obj, "hull", 104, loc=(0.0, 0.0, 0.0), rot_deg=(0.0, 0.8, 0.0))
    key_bone(arm_obj, "hull", 110, loc=(0.0, 0.0, -0.018), rot_deg=(0.0, -0.6, 0.0))
    key_bone(arm_obj, "hull", 120, loc=(0.0, 0.0, 0.0), rot_deg=(0.0, 0.0, 0.0))
    finish_action(arm_obj, act, 1, 120)
    specs.append(("AN_Transporter_Landing", 1, 120, False))

    # 8. AN_Transporter_Hover_Idle (1..90 loop)
    act = start_action(arm_obj, "AN_Transporter_Hover_Idle")
    set_baseline_pose(arm_obj, 1, airborne_z=1.35, gear_up=True, nacelles_deg=NACELLE_VTOL)
    set_baseline_pose(arm_obj, 90, airborne_z=1.35, gear_up=True, nacelles_deg=NACELLE_VTOL)
    hover_keys = [
        (1,  0.000, (0.0, 0.8, 0.0),  0.0,  0.0),
        (23, 0.045, (1.4, 1.8, 0.5),  3.2, -2.5),
        (45, 0.000, (0.0, 0.0, 0.0), -2.8,  2.8),
        (68,-0.042, (-1.4,-0.8,-0.5), 2.5,  3.2),
        (90, 0.000, (0.0, 0.8, 0.0),  0.0,  0.0),
    ]
    for f, dz, hrot, npy, nsy in hover_keys:
        key_bone(arm_obj, "root", f, loc=(0.0, 0.0, 1.35 + dz))
        key_bone(arm_obj, "hull", f, loc=(0.0, 0.0, 0.0), rot_deg=hrot)
        key_bone(arm_obj, "nacelle_port", f, rot_deg=(0.0, npy, 0.0))
        key_bone(arm_obj, "nacelle_starboard", f, rot_deg=(0.0, nsy, 0.0))
    finish_action(arm_obj, act, 1, 90)
    specs.append(("AN_Transporter_Hover_Idle", 1, 90, True))

    # 9. AN_Transporter_Flight_Cruise (1..90 loop)
    act = start_action(arm_obj, "AN_Transporter_Flight_Cruise")
    set_baseline_pose(arm_obj, 1, airborne_z=1.35, gear_up=True, nacelles_deg=NACELLE_CRUISE)
    set_baseline_pose(arm_obj, 90, airborne_z=1.35, gear_up=True, nacelles_deg=NACELLE_CRUISE)
    cruise_keys = [
        (1,  0.000, (0.0, -4.0, 0.0),  -82.0),
        (23, 0.025, (1.2, -3.4, 0.0),  -80.8),
        (45, 0.000, (0.0, -4.2, 0.0),  -82.0),
        (68,-0.022, (-1.2, -4.6, 0.0), -83.2),
        (90, 0.000, (0.0, -4.0, 0.0),  -82.0),
    ]
    for f, dz, hrot, ny in cruise_keys:
        key_bone(arm_obj, "root", f, loc=(0.0, 0.0, 1.35 + dz))
        key_bone(arm_obj, "hull", f, rot_deg=hrot)
        key_bone(arm_obj, "nacelle_port", f, rot_deg=(0.0, ny, 0.0))
        key_bone(arm_obj, "nacelle_starboard", f, rot_deg=(0.0, ny, 0.0))
    finish_action(arm_obj, act, 1, 90)
    specs.append(("AN_Transporter_Flight_Cruise", 1, 90, True))

    # 10. AN_Transporter_Flight_BankLeft (1..60)
    # Nose faces -X -> Left = -Y -> banking left lowers port wing (-Y) -> positive rotation around X?
    # Check: around +X, +Y moves to +Z and -Y moves to -Z -> YES! +X rotation banks LEFT!
    act = start_action(arm_obj, "AN_Transporter_Flight_BankLeft")
    set_baseline_pose(arm_obj, 1, airborne_z=1.35, gear_up=True, nacelles_deg=NACELLE_CRUISE)
    set_baseline_pose(arm_obj, 60, airborne_z=1.35, gear_up=True, nacelles_deg=NACELLE_CRUISE)
    for f, hrot, np, ns, dz in [
        (1,  (0.0, -4.0, 0.0),  -82.0, -82.0, 0.0),
        (18, (28.0, -5.5, 4.0), -72.0, -86.0, -0.04),
        (36, (30.0, -5.5, 4.5), -70.0, -86.0, -0.05),
        (60, (0.0, -4.0, 0.0),  -82.0, -82.0, 0.0),
    ]:
        key_bone(arm_obj, "root", f, loc=(0.0, 0.0, 1.35 + dz))
        key_bone(arm_obj, "hull", f, rot_deg=hrot)
        key_bone(arm_obj, "nacelle_port", f, rot_deg=(0.0, np, 0.0))
        key_bone(arm_obj, "nacelle_starboard", f, rot_deg=(0.0, ns, 0.0))
    finish_action(arm_obj, act, 1, 60)
    specs.append(("AN_Transporter_Flight_BankLeft", 1, 60, False))

    # 11. AN_Transporter_Flight_BankRight (1..60)
    act = start_action(arm_obj, "AN_Transporter_Flight_BankRight")
    set_baseline_pose(arm_obj, 1, airborne_z=1.35, gear_up=True, nacelles_deg=NACELLE_CRUISE)
    set_baseline_pose(arm_obj, 60, airborne_z=1.35, gear_up=True, nacelles_deg=NACELLE_CRUISE)
    for f, hrot, np, ns, dz in [
        (1,  (0.0, -4.0, 0.0),   -82.0, -82.0, 0.0),
        (18, (-28.0, -5.5, -4.0), -86.0, -72.0, -0.04),
        (36, (-30.0, -5.5, -4.5), -86.0, -70.0, -0.05),
        (60, (0.0, -4.0, 0.0),   -82.0, -82.0, 0.0),
    ]:
        key_bone(arm_obj, "root", f, loc=(0.0, 0.0, 1.35 + dz))
        key_bone(arm_obj, "hull", f, rot_deg=hrot)
        key_bone(arm_obj, "nacelle_port", f, rot_deg=(0.0, np, 0.0))
        key_bone(arm_obj, "nacelle_starboard", f, rot_deg=(0.0, ns, 0.0))
    finish_action(arm_obj, act, 1, 60)
    specs.append(("AN_Transporter_Flight_BankRight", 1, 60, False))

    # 12. AN_Transporter_Flight_Boost (1..60 loop)
    act = start_action(arm_obj, "AN_Transporter_Flight_Boost")
    set_baseline_pose(arm_obj, 1, airborne_z=1.35, gear_up=True, nacelles_deg=NACELLE_BOOST)
    set_baseline_pose(arm_obj, 60, airborne_z=1.35, gear_up=True, nacelles_deg=NACELLE_BOOST)
    for f in range(1, 61, 6):
        t = (f - 1) / 59.0
        vib_r = 0.7 * math.sin(t * 2.0 * math.pi * 4.0)
        vib_p = -8.0 + 0.5 * math.cos(t * 2.0 * math.pi * 3.0)
        vib_z = 0.012 * math.sin(t * 2.0 * math.pi * 2.0)
        if f in (1, 60):
            vib_r, vib_p, vib_z = 0.0, -8.0, 0.0
        key_bone(arm_obj, "root", f, loc=(0.0, 0.0, 1.35 + vib_z))
        key_bone(arm_obj, "hull", f, rot_deg=(vib_r, vib_p, 0.0))
        key_bone(arm_obj, "nacelle_port", f, rot_deg=(0.0, -88.0 + vib_r * 0.6, 0.0))
        key_bone(arm_obj, "nacelle_starboard", f, rot_deg=(0.0, -88.0 - vib_r * 0.6, 0.0))
    # Explicit exact loop frame 60
    key_bone(arm_obj, "root", 60, loc=(0.0, 0.0, 1.35))
    key_bone(arm_obj, "hull", 60, rot_deg=(0.0, -8.0, 0.0))
    key_bone(arm_obj, "nacelle_port", 60, rot_deg=NACELLE_BOOST)
    key_bone(arm_obj, "nacelle_starboard", 60, rot_deg=NACELLE_BOOST)
    finish_action(arm_obj, act, 1, 60)
    specs.append(("AN_Transporter_Flight_Boost", 1, 60, True))

    # Leave ship cleanly parked in Idle Ground frame 1 for default scene state
    arm_obj.animation_data.nla_tracks[0].mute = False
    scene.frame_set(1)
    bpy.ops.wm.save_as_mainfile(filepath=BLEND_PATH)

    print("=== BUILT 12 GAME ANIMATIONS (NLA TRACKS) ===")
    for name, fs, fe, is_loop in specs:
        act_obj = bpy.data.actions[name]
        fcount = sum(1 for _ in iter_action_fcurves(act_obj))
        print(f"  {name:34s} | frames={fs:3d}-{fe:3d} ({fe-fs+1:3d}f @ 30fps, {(fe-fs+1)/30:.2f}s) | loop={str(is_loop):5s} | fcurves={fcount}")
    print(f"Saved animated blend: {BLEND_PATH}")


if __name__ == "__main__":
    main()
