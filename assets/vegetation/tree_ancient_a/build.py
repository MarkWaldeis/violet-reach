"""tree_ancient_a — Meshy R11 real-tree reconstruction reduced to game LOD0."""
import os

import vrmeshytree

TREE_CONFIG = {
    "asset_id": "tree_ancient_a",
    "asset_dir": os.path.dirname(os.path.abspath(__file__)),
    "target_size_m": tuple([12.0, 13.0, 11.0]),
    "expected_z_min": -0.65,
    "seed": 9101,
    "leaf_sprite_sources": [
        "ancient/ancient_leaf2_v08.png",
        "ancient/ancient_leaf2_v01.png",
        "ancient/ancient_leaf2_v02.png",
        "ancient/ancient_leaf2_v03.png",
    ],
    "wood_triangles": 4800,
    "card_triangles": 7000,
    "texture_size": 2048,
    "atlas_size": 2048,
    "orientation": "outward",
    "leaf_bake_cell_m": 0.045,
    "canopy_min_z": 2.2,
    "wood_voxel_m": 0.0,
    "alpha_cutoff": 0.34,
    "foliage_target": "#696F44",
    "foliage_strength": 0.20,
    "foliage_translucency": 0.18,
    "bark_target": "meshy",
    "bark_strength": 0.08,
    "bark_translucency": 0.088,
    "wood_fill_hole_max_sides": 40,
    "wood_low_sat_max": 0.14,
    "bark_bake_extrusion": 0.075,
    "bark_fill_black": True,
    "bark_fill_threshold": 0.09,
}


def build():
    vrmeshytree.build_tree(TREE_CONFIG)
