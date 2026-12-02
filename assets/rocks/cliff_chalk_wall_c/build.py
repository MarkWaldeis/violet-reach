"""Kalkstein-Klippenwand C (cliff_chalk_wall_c) — Trellis-2-Pilot.

Generische Trellis-Aufbereitung über tools/blender/vrtrellis.py: Roh-Hash und Katalog
prüfen, KTX2/Quantisierung temporär umwandeln, nur LOD0 importieren und die duplizierten
LOD1/2-Material-/Textursets verwerfen, auf die Katalogmaße 34,00 × 33,06 × 30,00 m
normalisieren und dabei die vorhandene Einbettung min_z = -0,301 m bewahren.  Es wird
bewusst kein zusätzlicher burial_skirt erzeugt und keine Cliff-Silhouette oder Schichtfront
abgeflacht: horizontale Sedimentbänke, Überhänge und Bruchzonen bleiben unverändert
reviewbar.  Die BaseColor bleibt in diesem Piloten unverändert (kein Delighting/Grading);
das Materialfinish begrenzt sich auf Rauheit ≥ 0,68, Metall 0,0, keine Emission und
einseitige Flächen.
"""
import os

import vrtrellis

ASSET_DIR = os.path.dirname(os.path.abspath(__file__))


def build():
    vrtrellis.prepare(
        ASSET_DIR,
        size_m=(34.0, 33.06, 30.0),
        min_z=-0.301,
        yaw_deg=0.0,
        loose_fraction=0.002,
        roughness_min=0.68,
        metallic=0.0,
        target_hex=None,
        grade_strength=0.0,
        delight=False,
        single_sided=True,
    )
