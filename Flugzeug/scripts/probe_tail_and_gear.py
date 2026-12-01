import bpy, mathutils

bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.ops.import_scene.gltf(filepath=r"C:\Users\Mark Waldeis\Downloads\Transporter-v2.glb")

# Check hull vertices around rear tailplane & upper door (ground-aligned Z = z + 0.462)
hull = bpy.data.objects["Rumpf | Tragflächen | festes Heck"]
tail_verts = [v.co for v in hull.data.vertices if v.co.x > 0.38 and abs(v.co.y) < 0.25 and (v.co.z + 0.462) > 0.45]
if tail_verts:
    print("Tail above door bbox (aligned): X=[%.3f, %.3f] Y=[%.3f, %.3f] Z=[%.3f, %.3f]" % (
        min(v.x for v in tail_verts), max(v.x for v in tail_verts),
        min(v.y for v in tail_verts), max(v.y for v in tail_verts),
        min(v.z + 0.462 for v in tail_verts), max(v.z + 0.462 for v in tail_verts)
    ))

# Check exact bounds of upper door faces WITHOUT normal filter
door_verts = [v.co for v in hull.data.vertices if v.co.x > 0.375 and abs(v.co.y) <= 0.175 and 0.165 < (v.co.z + 0.462) <= 0.465]
print("Door verts (no normal filter):", len(door_verts))
if door_verts:
    print("Door bbox (aligned): X=[%.3f, %.3f] Y=[%.3f, %.3f] Z=[%.3f, %.3f]" % (
        min(v.x for v in door_verts), max(v.x for v in door_verts),
        min(v.y for v in door_verts), max(v.y for v in door_verts),
        min(v.z + 0.462 for v in door_verts), max(v.z + 0.462 for v in door_verts)
    ))

# Check landing gear extents relative to their pivots
for name in ["Landebein Bug", "Landebein achtern Backbord", "Landebein achtern Steuerbord"]:
    obj = bpy.data.objects[name]
    pts = [mathutils.Vector(c) for c in obj.bound_box]
    print(name, "local min/max:",
          tuple(round(min(p[i] for p in pts), 3) for i in range(3)),
          tuple(round(max(p[i] for p in pts), 3) for i in range(3)))
