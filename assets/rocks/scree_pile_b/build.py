"""Kreide-Schutthalde B (scree_pile_b) — Trellis-2-T1.

Generische Trellis-Aufbereitung über tools/blender/vrtrellis.py: Roh-Hash und Katalog
prüfen, KTX2/Quantisierung temporär umwandeln, nur LOD0 importieren und die duplizierten
LOD1/2-Material-/Textursets verwerfen, auf die Katalogmaße 4,42 × 5,00 × 1,72 m
normalisieren und dabei die vorhandene Einbettung min_z = -0,30 m bewahren.  Es wird
bewusst kein zusätzlicher burial_skirt erzeugt: die breite Schutthalde verzahnt sich
bereits mit dem Boden und hat einen beabsichtigten unterirdischen Sockelbereich.  Die
BaseColor bleibt unverändert (kein Delighting/Grading); das Materialfinish begrenzt sich
auf Rauheit ≥ 0,68, Metall 0,0, keine Emission und einseitige Flächen, damit die Trellis-
Textur unabhängig reviewbar ist.
"""
import os

import vrtrellis

ASSET_DIR = os.path.dirname(os.path.abspath(__file__))


def build():
    vrtrellis.prepare(
        ASSET_DIR,
        size_m=(4.42, 5.00, 1.72),
        min_z=-0.30,
        yaw_deg=0.0,
        loose_fraction=0.002,
        roughness_min=0.68,
        metallic=0.0,
        target_hex=None,
        grade_strength=0.0,
        delight=False,
        single_sided=True,
    )
