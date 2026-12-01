import bpy
import math
import mathutils
import os

PROJECT_DIR = r"C:\Users\Mark Waldeis\.gemini\antigravity\scratch\transporter-game-asset"
BLEND_PATH = os.path.join(PROJECT_DIR, "blend", "Transporter_GameReady.blend")
EXPORT_DIR = os.path.join(PROJECT_DIR, "export")
CHECKS_DIR = os.path.join(PROJECT_DIR, "checks")


def get_mat_index(obj, mat_name_substr):
    for i, slot in enumerate(obj.material_slots):
        if slot.material and mat_name_substr in slot.material.name:
            return i
    return -1


def count_collection_tris(arm_obj):
    total = 0
    per_obj = {}
    for obj in arm_obj.children:
        if obj.type == 'MESH':
            t = sum(len(p.vertices) - 2 for p in obj.data.polygons)
            per_obj[obj.name] = t
            total += t
    return total, per_obj


def select_rig_and_meshes(arm_obj):
    bpy.ops.object.select_all(action='DESELECT')
    arm_obj.select_set(True)
    for ch in arm_obj.children:
        if ch.type == 'MESH':
            ch.select_set(True)
    bpy.context.view_layer.objects.active = arm_obj


def export_glb(arm_obj, filepath):
    select_rig_and_meshes(arm_obj)
    # Reset pose before export
    for pb in arm_obj.pose.bones:
        pb.location = (0, 0, 0)
        pb.rotation_euler = (0, 0, 0)
        pb.scale = (1, 1, 1)
    bpy.context.view_layer.update()

    # Check glTF export operator kwargs safely
    props = set(bpy.ops.export_scene.gltf.get_rna_type().properties.keys())
    kwargs = {
        "filepath": filepath,
        "export_format": 'GLB',
        "use_selection": True,
        "export_apply": False,
        "export_yup": True,
        "export_animations": True,
        "export_nla_strips": True,
        "export_image_format": 'JPEG',
        "export_image_quality": 90,
    }
    if "export_animation_mode" in props:
        kwargs["export_animation_mode"] = 'NLA_TRACKS'
    if "export_bake_animation" in props:
        kwargs["export_bake_animation"] = True
    if "export_frame_range" in props:
        kwargs["export_frame_range"] = False
    if "export_optimize_animation_size" in props:
        kwargs["export_optimize_animation_size"] = True

    bpy.ops.export_scene.gltf(**kwargs)
    print(f"Exported GLB: {filepath} ({os.path.getsize(filepath)/(1024*1024):.2f} MB)")


def export_fbx(arm_obj, filepath):
    select_rig_and_meshes(arm_obj)
    bpy.ops.export_scene.fbx(
        filepath=filepath,
        use_selection=True,
        apply_scale_options='FBX_SCALE_ALL',
        axis_forward='-Z',
        axis_up='Y',
        apply_unit_scale=True,
        object_types={'ARMATURE', 'MESH'},
        add_leaf_bones=False,
        bake_anim=True,
        bake_anim_use_all_actions=True,
        bake_anim_use_nla_strips=False,
        bake_anim_step=1.0,
        path_mode='COPY',
        embed_textures=True,
    )
    print(f"Exported FBX: {filepath} ({os.path.getsize(filepath)/(1024*1024):.2f} MB)")


def decimate_for_lod(arm_obj, factor, lod_label):
    """
    Decimate meshes in-place for LOD1 / LOD2 while preserving Armature skinning & vertex groups.
    """
    for obj in list(arm_obj.children):
        if obj.type != 'MESH':
            continue
        mat0_idx = get_mat_index(obj, "Original")
        cur_tris = sum(len(p.vertices) - 2 for p in obj.data.polygons)
        if cur_tris < 400:
            continue

        # Protect procedural frames only on Hull/Nacelles/Gear; on thin rear doors & side door decimate whole mesh
        use_mat0_vg = (mat0_idx >= 0 and obj.name not in ("SM_RearRamp", "SM_RearDoor_Port", "SM_RearDoor_Starboard"))
        vg = None
        if use_mat0_vg:
            mat0_verts = set()
            other_verts = set()
            for p in obj.data.polygons:
                if p.material_index == mat0_idx:
                    mat0_verts.update(p.vertices)
                else:
                    other_verts.update(p.vertices)
            safe_verts = list(mat0_verts - other_verts) or list(mat0_verts)
            vg = obj.vertex_groups.new(name="VG_LOD_TMP")
            vg.add(safe_verts, 1.0, 'REPLACE')

        mod = obj.modifiers.new(f"Decimate_{lod_label}", 'DECIMATE')
        mod.decimate_type = 'COLLAPSE'
        mod.ratio = factor
        mod.use_collapse_triangulate = True
        if vg:
            mod.vertex_group = vg.name

        bpy.context.view_layer.objects.active = obj
        obj.select_set(True)
        bpy.ops.object.modifier_move_to_index(modifier=mod.name, index=0)
        bpy.ops.object.modifier_apply(modifier=mod.name)
        obj.select_set(False)

        if vg:
            vg_chk = obj.vertex_groups.get("VG_LOD_TMP")
            if vg_chk:
                obj.vertex_groups.remove(vg_chk)

        if mat0_idx >= 0:
            for p in obj.data.polygons:
                p.use_smooth = (p.material_index == mat0_idx)


def verify_reimport(glb_path):
    print("\n=== FRESH RE-IMPORT VERIFICATION ===")
    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.import_scene.gltf(filepath=glb_path)

    total_tris = 0
    meshes = []
    arms = []
    for obj in bpy.data.objects:
        if obj.type == 'MESH':
            t = sum(len(p.vertices) - 2 for p in obj.data.polygons)
            total_tris += t
            meshes.append((obj.name, t))
        elif obj.type == 'ARMATURE':
            arms.append((obj.name, len(obj.data.bones)))

    print(f"Re-imported Armatures: {arms}")
    print(f"Re-imported Meshes ({len(meshes)}): {meshes}")
    print(f"Re-imported Total Tris: {total_tris:,}")
    print(f"Re-imported Images ({len(bpy.data.images)}): {[(i.name, list(i.size)) for i in bpy.data.images]}")
    print(f"Re-imported Actions ({len(bpy.data.actions)}):")
    for act in bpy.data.actions:
        print(f"  - {act.name} | range={act.frame_range[0]:.0f}..{act.frame_range[1]:.0f}")

    # Render verification still from the re-imported GLB in RearHatch_Open pose or Takeoff pose
    scene = bpy.context.scene
    scene.render.engine = 'BLENDER_EEVEE'
    scene.render.resolution_x = 960
    scene.render.resolution_y = 600
    scene.render.image_settings.file_format = 'PNG'
    if hasattr(scene.eevee, 'taa_render_samples'):
        scene.eevee.taa_render_samples = 8

    world = bpy.data.worlds.new("VerifyWorld")
    scene.world = world
    bg = world.node_tree.nodes.get("Background")
    if bg:
        bg.inputs[0].default_value = (0.14, 0.17, 0.22, 1.0)
        bg.inputs[1].default_value = 1.2

    ld = bpy.data.lights.new("Sun", type='SUN')
    ld.energy = 3.2
    lo = bpy.data.objects.new("Sun", ld)
    lo.rotation_euler = (math.radians(55), 0, math.radians(45))
    scene.collection.objects.link(lo)

    # Apply one of the re-imported actions (AN_Transporter_Takeoff at frame 95) to confirm live skinning!
    if arms:
        arm_obj = bpy.data.objects[arms[0][0]]
        act = bpy.data.actions.get("AN_Transporter_Takeoff")
        if act:
            if not arm_obj.animation_data:
                arm_obj.animation_data_create()
            for tr in arm_obj.animation_data.nla_tracks:
                tr.mute = True
            arm_obj.animation_data.action = act
            if hasattr(arm_obj.animation_data, "action_slot") and act.slots:
                arm_obj.animation_data.action_slot = act.slots[0]
            scene.frame_set(95)

    cam_d = bpy.data.cameras.new("VerifyCam")
    cam_d.lens = 36
    cam = bpy.data.objects.new("VerifyCam", cam_d)
    scene.collection.objects.link(cam)
    scene.camera = cam
    cam.location = mathutils.Vector((-2.1, -1.9, 1.85))
    cam.rotation_euler = (mathutils.Vector((0.0, 0.0, 1.75)) - cam.location).to_track_quat('-Z', 'Y').to_euler()
    scene.render.filepath = os.path.join(CHECKS_DIR, "verify_reimported_glb.png")
    bpy.ops.render.render(write_still=True)
    print("Rendered checks/verify_reimported_glb.png")


def ensure_2k_textures():
    """Ensure any 4K textures are actually resized to 2048x2048 AND re-packed cleanly."""
    for img in bpy.data.images:
        w, h = img.size
        if w > 2048 or h > 2048:
            print(f"Resizing & repacking texture {img.name}: {w}x{h} -> 2048x2048")
            img.scale(2048, 2048)
            img.pack()
        elif w > 0 and not img.packed_file:
            img.pack()


def main():
    bpy.ops.wm.open_mainfile(filepath=BLEND_PATH)
    ensure_2k_textures()
    bpy.ops.wm.save_as_mainfile(filepath=BLEND_PATH)

    arm_obj = bpy.data.objects["ARM_Transporter"]

    # Ensure no NLA tracks are muted during export? Test with current NLA tracks (unmute or keep all)
    # Wait: in Blender glTF NLA_TRACKS mode, exporting works cleanest when tracks exist on animation_data.
    lod0_total, lod0_parts = count_collection_tris(arm_obj)
    print(f"LOD0 Total Tris: {lod0_total:,} | Parts: {lod0_parts}")

    lod0_glb = os.path.join(EXPORT_DIR, "Transporter_GameReady_LOD0.glb")
    fbx_path = os.path.join(EXPORT_DIR, "Transporter_GameReady.fbx")
    export_glb(arm_obj, lod0_glb)
    export_fbx(arm_obj, fbx_path)

    # Generate & Export LOD1 (~50% of LOD0)
    decimate_for_lod(arm_obj, 0.48, "LOD1")
    lod1_total, lod1_parts = count_collection_tris(arm_obj)
    print(f"LOD1 Total Tris: {lod1_total:,} | Parts: {lod1_parts}")
    lod1_glb = os.path.join(EXPORT_DIR, "Transporter_GameReady_LOD1.glb")
    export_glb(arm_obj, lod1_glb)

    # Generate & Export LOD2 (~42% of LOD1 -> ~20% of LOD0)
    decimate_for_lod(arm_obj, 0.42, "LOD2")
    lod2_total, lod2_parts = count_collection_tris(arm_obj)
    print(f"LOD2 Total Tris: {lod2_total:,} | Parts: {lod2_parts}")
    lod2_glb = os.path.join(EXPORT_DIR, "Transporter_GameReady_LOD2.glb")
    export_glb(arm_obj, lod2_glb)

    # Fresh re-import verification on LOD0 GLB
    verify_reimport(lod0_glb)


if __name__ == "__main__":
    main()
