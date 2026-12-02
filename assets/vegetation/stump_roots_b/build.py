"""Baumstumpf mit Wurzelanlauf B (stump_roots_b) — Trellis-2-Pilot.

Generische Trellis-Aufbereitung über tools/blender/vrtrellis.py: Roh-Hash und Katalog
prüfen, KTX2/Quantisierung temporär umwandeln, nur LOD0 importieren und die duplizierten
LOD1/2-Material-/Textursets verwerfen, auf die Katalogmaße 1,44 × 1,34 × 1,27 m
normalisieren und dabei die vorhandene Einbettung min_z = -0,35 m bewahren.  Der
vorhandene unterirdische Wurzel-/Sockelbereich wird nicht durch einen zusätzlichen
burial_skirt ersetzt.  Die BaseColor bleibt in diesem ersten Piloten unverändert (kein
Delighting/Grading); das Materialfinish begrenzt sich auf Rauheit ≥ 0,75, Metall 0,0,
keine Emission und einseitige Flächen, damit Wurzelform, Bruchkrone und Trellis-Textur
unabhängig reviewbar bleiben.
"""
import os

import vrtrellis

ASSET_DIR = os.path.dirname(os.path.abspath(__file__))


def build():
    vrtrellis.prepare(
        ASSET_DIR,
        size_m=(1.44, 1.34, 1.27),
        min_z=-0.35,
        yaw_deg=0.0,
        loose_fraction=0.002,
        roughness_min=0.75,
        metallic=0.0,
        target_hex=None,
        grade_strength=0.0,
        delight=False,
        single_sided=True,
    )
