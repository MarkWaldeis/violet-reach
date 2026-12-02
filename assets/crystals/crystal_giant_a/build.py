"""Violetter Riesenkristall A (crystal_giant_a) — Trellis-2-Pilot.

Generische Trellis-Aufbereitung über tools/blender/vrtrellis.py: Roh-Hash und Katalog
prüfen, KTX2/Quantisierung temporär umwandeln, nur LOD0 importieren und die duplizierten
LOD1/2-Material-/Textursets verwerfen, auf die Katalogmaße 6,31 × 6,57 × 10,04 m
normalisieren und dabei die vorhandene Einbettung min_z = -0,15 m bewahren.  Die Rohdatei
enthält eine komplett schwarze Emissionstextur; vrtrellis entfernt deren Emissionseingang
und setzt die Stärke auf 0, was hier zusätzlich als Build-Invariante geprüft wird.  Es wird
bewusst nicht gegradet und nicht delightet: Dieselbe Textur/dasselbe Material trägt sowohl
die violetten Kristallfacetten als auch den hellen Steinsockel, und die texturgesteuerte
Roughness erhält diesen beabsichtigten Kontrast.  Nur eine konservative Untergrenze von
0,25 verhindert spiegelnde Nullwerte; Metall bleibt 0,0.
"""
import os

import bpy
import vrtrellis

ASSET_DIR = os.path.dirname(os.path.abspath(__file__))


def _assert_emission_neutral(objs):
    problems = []
    for obj in objs:
        for mat in obj.data.materials:
            bsdf = mat.node_tree.nodes.get("Principled BSDF") if mat and mat.node_tree else None
            if bsdf is None:
                continue
            socket = bsdf.inputs.get("Emission Color") or bsdf.inputs.get("Emission")
            if socket is not None and socket.is_linked:
                problems.append(mat.name + ": emission input is still linked")
            strength = bsdf.inputs.get("Emission Strength")
            if strength is not None and abs(float(strength.default_value)) > 1e-7:
                problems.append(mat.name + ": emission strength is not zero")
    if problems:
        raise RuntimeError("crystal emission audit failed: " + "; ".join(problems))


def build():
    objs = vrtrellis.prepare(
        ASSET_DIR,
        size_m=(6.31, 6.57, 10.04),
        min_z=-0.15,
        yaw_deg=0.0,
        loose_fraction=0.002,
        roughness_min=0.25,
        metallic=0.0,
        target_hex=None,
        grade_strength=0.0,
        delight=False,
        single_sided=True,
    )
    _assert_emission_neutral(objs)
