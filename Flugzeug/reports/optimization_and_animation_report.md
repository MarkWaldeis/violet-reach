# Optimization, Rigging & Animation Report: `Transporter-v2.glb`

## 1. Summary & Size Comparison

| Metric | Original (`Transporter-v2.glb`) | Game-Ready LOD0 (`Transporter_GameReady_LOD0.glb`) | LOD1 (`Transporter_GameReady_LOD1.glb`) | LOD2 (`Transporter_GameReady_LOD2.glb`) |
|---|---:|---:|---:|---:|
| **Triangles** | 2,021,681 | **45,356** (-97.76%) | **21,784** (-98.92%) | **12,720** (-99.37%) |
| **GLB File Size** | 84.87 MiB (88.99 MB) | **8.39 MB** | **7.39 MB** | **6.49 MB** |
| **FBX File Size** | — | **15.90 MB** (`Transporter_GameReady.fbx`) | — | — |
| **Textures** | 2× 4096×4096 + 1× 2048×2048 | **3× 2048×2048** | **3× 2048×2048** | **3× 2048×2048** |
| **Rig / Bones** | Unrigged (static nodes) | **`ARM_Transporter` (11 bones)** | **`ARM_Transporter` (11 bones)** | **`ARM_Transporter` (11 bones)** |
| **Animations** | 0 | **12 NLA Clips** | **12 NLA Clips** | **12 NLA Clips** |
| **Ground Alignment** | Lowest pad at `Z = -0.462` | **Lowest pad at `Z ≈ 0.000`** | **Lowest pad at `Z ≈ 0.000`** | **Lowest pad at `Z ≈ 0.000`** |

---

## 2. Per-Part Triangle Breakdown (Original → LOD0 → LOD1 → LOD2)

| Object Name | Bone | Original Tris | LOD0 Tris | LOD1 Tris | LOD2 Tris |
|---|---|---:|---:|---:|---:|
| `SM_Transporter_Hull` | `hull` | 1,470,138 *(incl. rear doors)* | 22,076 | 10,595 | 7,234 |
| `SM_Nacelle_Port` | `nacelle_port` | 227,256 | 3,401 | 1,632 | 685 |
| `SM_Nacelle_Starboard` | `nacelle_starboard` | 243,050 | 3,401 | 1,632 | 684 |
| `SM_Gear_Nose` | `gear_nose` | 24,438 | 1,176 | 585 | 583 |
| `SM_Gear_Rear_Port` | `gear_rear_port` | 27,310 | 1,169 | 561 | 461 |
| `SM_Gear_Rear_Starboard` | `gear_rear_starboard` | 26,813 | 1,169 | 561 | 467 |
| `SM_CargoDoor_Side` | `door_side_port` | 2,676 | 2,676 | 1,284 | 539 |
| `SM_RearRamp` | `hatch_rear_ramp` | *(separated from hull)* | 3,124 | 1,498 | 628 |
| `SM_RearDoor_Port` | `hatch_rear_door_port` | *(separated from hull)* | 3,612 | 1,732 | 725 |
| `SM_RearDoor_Starboard` | `hatch_rear_door_starboard` | *(separated from hull)* | 3,552 | 1,704 | 714 |
| **Total** | | **2,021,681** | **45,356** | **21,784** | **12,720** |

### Structural Improvements Made
- **Selective Decimation:** Only the high-poly scanned outer shell (`Original – lackiertes Metall`) was decimated while preserving UVs and normal-map detail; crisp procedural hard-surface trim (`Graphit – Rahmen`, `Dunkelmetall – Frachtfach`, etc.) was protected during LOD0 creation.
- **Rear Cargo Hatch ("Heckluke") Separation:** Separated the lower folding loading ramp (`SM_RearRamp`) plus two side-hinged bi-fold upper doors (`SM_RearDoor_Port`, `SM_RearDoor_Starboard`) matching the model's center seam and cleanly clearing the horizontal tailplane. Built a recessed dark cargo bay interior with doorframe trim, floor guide ribs, and warm emissive overhead LED strips (`MAT_CargoBay_Light`).
- **Identity Bone Axes:** Every bone in `ARM_Transporter` uses `XYZ` Euler rotation mode with world-aligned `(X, Y, Z)` axes (`-X` forward nose, `+X` tail, `-Y` port, `+Y` starboard, `+Z` up).

---

## 3. Animation Clips (`ARM_Transporter`, 30 FPS)

| # | Action / Clip Name | Frames @ 30fps | Duration | Loop | Preview Video |
|---:|---|---:|---:|---|---|
| 1 | `AN_Transporter_Idle_Ground` | 1–90 | 3.00 s | Yes | `09_Model_Turntable_LOD0.mp4` |
| 2 | `AN_Transporter_RearHatch_Open` | 1–60 | 2.00 s | No | `01_RearHatch_OpenClose.mp4` |
| 3 | `AN_Transporter_RearHatch_Close` | 1–60 | 2.00 s | No | `01_RearHatch_OpenClose.mp4` |
| 4 | `AN_Transporter_SideDoor_Open` | 1–45 | 1.50 s | No | `02_SideDoor_OpenClose.mp4` |
| 5 | `AN_Transporter_SideDoor_Close` | 1–45 | 1.50 s | No | `02_SideDoor_OpenClose.mp4` |
| 6 | `AN_Transporter_Takeoff` | 1–120 | 4.00 s | No | `03_Takeoff.mp4` |
| 7 | `AN_Transporter_Landing` | 1–120 | 4.00 s | No | `04_Landing.mp4` |
| 8 | `AN_Transporter_Hover_Idle` | 1–90 | 3.00 s | Yes | `05_Hover_Idle.mp4` |
| 9 | `AN_Transporter_Flight_Cruise` | 1–90 | 3.00 s | Yes | `06_Flight_Cruise.mp4` |
| 10 | `AN_Transporter_Flight_BankLeft` | 1–60 | 2.00 s | No | `07_Flight_BankLeft_BankRight.mp4` |
| 11 | `AN_Transporter_Flight_BankRight` | 1–60 | 2.00 s | No | `07_Flight_BankLeft_BankRight.mp4` |
| 12 | `AN_Transporter_Flight_Boost` | 1–60 | 2.00 s | Yes | `08_Flight_Boost.mp4` |

---

## 4. Game Engine Import Notes
- **Godot / Unity (glTFast) / Three.js:** Import `export/Transporter_GameReady_LOD0.glb` directly. All 12 `AN_Transporter_*` clips appear as named `AnimationClip`s on `ARM_Transporter`, and `LOD1`/`LOD2` share the exact same skeleton and clip names for seamless LOD swapping.
- **Unreal Engine / Unity (Legacy FBX):** Import `export/Transporter_GameReady.fbx` (Skeletal Mesh + Embedded Textures + Baked Animations). Set `Import Uniform Scale = 1.0` (or `100.0` in Unreal if matching meter-to-centimeter scale).
- **In-Game Flight Tip:** `Hover_Idle`, `Flight_Cruise`, `Flight_BankLeft/Right`, and `Flight_Boost` keep the ship centered at `Z = 1.35` above local origin (or you can subtract the `root` Z offset in your flight controller if your game drives altitude via physics/transform).
