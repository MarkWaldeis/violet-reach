import bpy
import os
from mathutils import Vector

MODELS_DIR = r"C:\Users\Mark Waldeis\Desktop\Violet Reach\fps_assets\models"
FILES = [
    "explorer_full_rigged.glb",
    "weapon_pulse_rifle.glb",
    "ammo_crystal_cell.glb",
    "weapon_sidearm.glb",
]

def reset_scene():
    bpy.ops.wm.read_factory_settings(use_empty=True)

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

for fname in FILES:
    reset_scene()
    path = os.path.join(MODELS_DIR, fname)
    bpy.ops.import_scene.gltf(filepath=path)
    bpy.context.view_layer.update()
    print(f"\n================ {fname} ================")
    objs = list(bpy.data.objects)
    meshes = [o for o in objs if o.type == 'MESH']
    arms = [o for o in objs if o.type == 'ARMATURE']
    tris = sum(sum(len(p.vertices) - 2 for p in m.data.polygons) for m in meshes)
    verts = sum(len(m.data.vertices) for m in meshes)
    mats = sorted({mat.name for m in meshes for mat in m.data.materials if mat})
    mins, maxs = world_bbox(meshes)
    size = maxs - mins
    print(f"Objects: {[(o.name, o.type) for o in objs]}")
    print(f"Verts: {verts}, Tris: {tris}")
    print(f"Materials: {mats}")
    print(f"BBox Min: ({mins.x:.4f}, {mins.y:.4f}, {mins.z:.4f})  Max: ({maxs.x:.4f}, {maxs.y:.4f}, {maxs.z:.4f})  Size: ({size.x:.4f}, {size.y:.4f}, {size.z:.4f})")
    for m in meshes:
        vgs = [vg.name for vg in m.vertex_groups]
        if vgs:
            print(f"Mesh '{m.name}' vertex groups ({len(vgs)}): {vgs}")
    for arm in arms:
        print(f"Armature '{arm.name}' scale={tuple(round(x,4) for x in arm.scale)} bones ({len(arm.data.bones)}):")
        for b in arm.data.bones:
            wh = arm.matrix_world @ b.head_local
            wt = arm.matrix_world @ b.tail_local
            par = b.parent.name if b.parent else None
            print(f"  - {b.name} (parent={par}) head=({wh.x:.3f},{wh.y:.3f},{wh.z:.3f}) tail=({wt.x:.3f},{wt.y:.3f},{wt.z:.3f})")
