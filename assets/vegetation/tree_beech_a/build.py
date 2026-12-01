"""tree_beech_a â€” Meshy R11 real-tree reconstruction reduced to game LOD0."""
import os

import vrmeshytree

TREE_CONFIG = {
    "asset_id": "tree_beech_a",
    "asset_dir": os.path.dirname(os.path.abspath(__file__)),
    "target_size_m": tuple([11.0, 12.0, 11.0]),
    "expected_z_min": -0.65,
    "horizontal_scale_xy": (1.14, 1.15),
    "seed": 9101,
    "leaf_sprite_sources": [
        "beech/beech_leaf2_v04.png",
        "beech/beech_leaf2_v07.png",
        "beech/beech_leaf2_v01.png",
        "beech/beech_leaf2_v06.png",
    ],
    "wood_triangles": 4000,
    "card_triangles": 7000,
    "texture_size": 2048,
    "atlas_size": 2048,
    "orientation": "outward",
    "leaf_bake_cell_m": 0.045,
    "canopy_min_z": 4.0,
    "wood_voxel_m": 0.0,
    "alpha_cutoff": 0.34,
    "foliage_target": "#748157",
    "foliage_strength": 0.85,
    "foliage_translucency": 0.18,
    "bark_target": "#5C5950",
    "bark_strength": 0.55,
    "bark_detail_style": "beech",
    "trunk_root_flare": 0.45,
    "trunk_mid_clamp_r": 0.34,
    "wood_prune_below_z": 4.0,
    "wood_prune_radius": 0.50,
    "wood_low_sat_max": 0.34,
    "bark_translucency": 0.02,
    "bark_normal_strength": 1.0,
    "wood_fill_hole_max_sides": 40,
    "bark_fill_black": True,
    "bark_fill_threshold": 0.08,
}


def build():
    vrmeshytree.build_tree(TREE_CONFIG)
