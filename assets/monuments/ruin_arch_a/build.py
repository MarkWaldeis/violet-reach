"""Ruinenbogen A (ruin_arch_a) — Trellis-2-Pilot.

Generische Trellis-Aufbereitung über tools/blender/vrtrellis.py: Roh-Hash und Katalog
prüfen, KTX2/Quantisierung temporär umwandeln, nur LOD0 importieren und die duplizierten
LOD1/2-Material-/Textursets verwerfen, auf die Katalogmaße 7,99 × 2,04 × 6,94 m
normalisieren und dabei die vorhandene Einbettung min_z = -0,20 m bewahren.  Es wird
bewusst kein zusätzlicher burial_skirt erzeugt und die Bogenöffnung nicht meshseitig
verändert.  Die BaseColor wird nur konservativ Richtung monument_white #E8DABE gegradet
(Stärke 0,22), ohne Delighting, damit Fugen, Bruchkanten und die eingebaute Schattierung
des Steins erhalten bleiben.  Materialfinish: Rauheit ≥ 0,58, Metall 0,0, keine Emission,
einseitige Flächen.
"""
import os

import vrtrellis

ASSET_DIR = os.path.dirname(os.path.abspath(__file__))


def build():
    vrtrellis.prepare(
        ASSET_DIR,
        size_m=(7.99, 2.04, 6.94),
        min_z=-0.20,
        yaw_deg=0.0,
        loose_fraction=0.002,
        roughness_min=0.58,
        metallic=0.0,
        target_hex="#E8DABE",
        grade_strength=0.22,
        delight=False,
        single_sided=True,
    )
