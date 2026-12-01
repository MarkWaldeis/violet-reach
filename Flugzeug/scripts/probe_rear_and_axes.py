import bpy, bmesh, math, mathutils

bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.ops.import_scene.gltf(filepath=r"C:\Users\Mark Waldeis\Downloads\Transporter-v2.glb")

hull = bpy.data.objects["Rumpf | Tragflächen | festes Heck"]
me = hull.data

# Inspect material indices and vertex positions in rear hatch region
# Remember original coords: Z_aligned = Z + 0.462
print("=== MATERIAL SLOTS ON HULL ===")
for idx, slot in enumerate(hull.material_slots):
    cnt = sum(1 for p in me.polygons if p.material_index == idx)
    print(f"  slot[{idx}] = {slot.material.name if slot.material else None} | polys={cnt}")

# Sample rear polygons around X > 0.35, |Y| < 0.25, Z < 0.10 (orig)
bm = bmesh.new()
bm.from_mesh(me)
bm.faces.ensure_lookup_table()
bm.normal_update()

ramp_faces = []
upper_faces = []
for f in bm.faces:
    c = f.calc_center_median()
    # Ground aligned Z = c.z + 0.462
    gz = c.z + 0.462
    if c.x > 0.415 and abs(c.y) <= 0.215 and gz <= 0.165:
        ramp_faces.append(f)
    elif c.x > 0.375 and abs(c.y) <= 0.185 and 0.165 < gz <= 0.485 and f.normal.x > 0.35:
        upper_faces.append(f)

print(f"Candidate ramp_faces: {len(ramp_faces)}")
if ramp_faces:
    xs = [v.co.x for f in ramp_faces for v in f.verts]
    ys = [v.co.y for f in ramp_faces for v in f.verts]
    zs = [v.co.z + 0.462 for f in ramp_faces for v in f.verts]
    print(f"  ramp bbox (ground-aligned): X=[{min(xs):.3f}, {max(xs):.3f}] Y=[{min(ys):.3f}, {max(ys):.3f}] Z=[{min(zs):.3f}, {max(zs):.3f}]")

print(f"Candidate upper_faces: {len(upper_faces)}")
if upper_faces:
    xs = [v.co.x for f in upper_faces for v in f.verts]
    ys = [v.co.y for f in upper_faces for v in f.verts]
    zs = [v.co.z + 0.462 for f in upper_faces for v in f.verts]
    print(f"  upper bbox (ground-aligned): X=[{min(xs):.3f}, {max(xs):.3f}] Y=[{min(ys):.3f}, {max(ys):.3f}] Z=[{min(zs):.3f}, {max(zs):.3f}]")

# Also check what is right behind upper_faces (X in [0.35, 0.45], |Y|<0.19, gz in [0.165, 0.485])
# to see if hull has interior faces or is a shell
behind_faces = [f for f in bm.faces if 0.30 < f.calc_center_median().x <= 0.42 and abs(f.calc_center_median().y) <= 0.185 and 0.165 < (f.calc_center_median().z + 0.462) <= 0.485]
print(f"Faces behind upper door (0.30 < X <= 0.42): {len(behind_faces)}")

# Check side door materials & bounding box
side_door = bpy.data.objects["Frachttür seitlich"]
print("Side door mats:", [m.name for m in side_door.data.materials])
bm.free()
