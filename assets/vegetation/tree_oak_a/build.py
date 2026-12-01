"""Wiesen-Eiche A â€” Meshy R11 real-leaf reconstruction reduced to game LOD0."""
import os

import vrmeshytree

TREE_CONFIG = {
    "asset_id": "tree_oak_a",
    "asset_dir": os.path.dirname(os.path.abspath(__file__)),
    "target_size_m": (11.0, 12.0, 11.0),
    "expected_z_min": -0.65,
    "horizontal_scale_xy": (1.0, 1.25),
    "seed": 9101,
    "leaf_sprite_sources": [
        "oak/oak_leaf2_v04.png",
        "oak/oak_leaf2_v08.png",
        "oak/oak_leaf2_v05.png",
        "oak/oak_leaf2_v01.png",
    ],
    "wood_triangles": 4000,
    "card_triangles": 7000,
    "texture_size": 2048,
    "atlas_size": 2048,
    "orientation": "outward",
    "leaf_bake_cell_m": 0.045,
    "canopy_min_z": 2.4,
    "wood_voxel_m": 0.0,
    "alpha_cutoff": 0.34,
    "foliage_target": "#696F44",
    "foliage_strength": 0.20,
    "foliage_translucency": 0.22,
    "wood_fill_hole_max_sides": 40,
    "wood_low_sat_max": 0.14,
    "bark_fill_black": True,
    "bark_fill_threshold": 0.08,
    "bark_target": "meshy",
    "bark_strength": 0.08,
    "bark_translucency": 0.088,
}


def build():
    vrmeshytree.build_tree(TREE_CONFIG)
