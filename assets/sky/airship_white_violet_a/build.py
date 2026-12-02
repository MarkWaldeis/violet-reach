"""Weiß-violettes Luftschiff A (airship_white_violet_a) — Trellis-2-Pilot.

Generische Trellis-Aufbereitung über tools/blender/vrtrellis.py, aber mit dem neuen
unterstützten ``pivot="center"``-Modus: Roh-Hash und Katalog prüfen, KTX2/Quantisierung
temporär umwandeln, nur LOD0 importieren und die duplizierten LOD1/2-Material-/Textursets
verwerfen, auf die Katalogmaße 48,02 × 18,62 × 31,13 m normalisieren und den vollen
XYZ-Bounds-Centre-Pivot im Ursprung zentrieren.  Die Orientierung der Rohdatei bleibt
unverändert: Längsachse X, Bug Richtung +X, Heck und goldene Steuerflossen Richtung -X,
Dorsalseite +Z.  Es gibt bewusst kein ground burial und keinen burial_skirt; die negative
Kataloghöhe von nur -0,007 m ist ein Bodenpivot-Artefakt der Rohdatei und wird nicht
übernommen.  Anders als bei den Erdassets ist die Loose-Fragment-Schwelle 0,0: Die Rohdatei
enthält mehrere kleine, topologisch getrennte, aber formschlüssig auf Rumpf/Deck/Flossen
sitzende Zier- und Verstärkungsteile (zusammen 424 Dreiecke).  Sie sind keine frei
schwebenden Fehlfragmente und bleiben deshalb erhalten.  Der Schwellenwert 0,0 löscht keine
Komponente, führt aber denselben positionsbasierten Weld wie die übrigen Trellis-Piloten aus,
damit Normalen, Backface-Culling und spätere Decimation nicht auf zersplitterte Einzelflächen
wirken.  Materialfinish: Rauheit ≥ 0,55, Metall 0,0, keine Emission, kein Grading.

Für das offizielle Review-Sheet wird nur die Studio-Referenz angepasst: die Bodenebene
liegt bei z = -22 m statt am Schiffsboden, damit das Schiff erkennbar schwebt und der
Zentrumspivot nicht wie ein Bodenpivot wirkt; die 1,8-m-Figur steht auf der Kameraseite.
Der erste Turntable-Winkel ist 300°, damit hero.jpg das Schiff in der Referenz ähnelnden
Bug-nach-rechts-Breitseite statt bugfrontal zeigt.  Diese Werte ändern das Asset nicht.
"""
import os

import bpy
import vrlib
import vrtrellis

ASSET_DIR = os.path.dirname(os.path.abspath(__file__))


def build():
    objs = vrtrellis.prepare(
        ASSET_DIR,
        size_m=(48.02, 18.62, 31.13),
        pivot="center",
        yaw_deg=0.0,
        loose_fraction=0.0,
        roughness_min=0.55,
        metallic=0.0,
        target_hex=None,
        grade_strength=0.0,
        delight=False,
        single_sided=True,
    )
    lo, hi = vrlib.world_bounds(objs)
    if abs((lo.z + hi.z) / 2) > 1e-4:
        raise RuntimeError(f"airship centre pivot drifted: z bounds {lo.z:.5f}..{hi.z:.5f}")

    scene = bpy.context.scene
    ground_z = -22.0
    scene["vr_review_ground_z"] = ground_z
    scene["vr_review_figure"] = (0.0, -float(hi.y) - 1.0, ground_z)
    scene["vr_review_turn"] = (0.0, 0.0, -4.0, 300.0, 14.0, 90.0)
    scene["vr_closeup_upper"] = (2.0, -1.0, 4.0, 65.0, 10.0, 28.0)
    scene["vr_closeup_base"] = (-17.5, 0.0, 2.5, 205.0, 14.0, 26.0)
