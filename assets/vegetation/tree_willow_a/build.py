"""tree_willow_a â€” Meshy R11 real-tree reconstruction reduced to game LOD0."""
import os

import vrmeshytree

TREE_CONFIG = {
    "asset_id": "tree_willow_a",
    "asset_dir": os.path.dirname(os.path.abspath(__file__)),
    "target_size_m": tuple([9.0, 9.0, 8.0]),
    "expected_z_min": -0.65,
    "horizontal_scale_xy": (1.3, 1.3),
    "seed": 9101,
    "leaf_sprite_sources": [
        "willow/willow_leaf2_v04.png",
        "willow/willow_leaf2_v03.png",
        "willow/willow_leaf2_v07.png",
        "willow/willow_leaf2_v01.png",
    ],
    "wood_triangles": 3400,
    "card_triangles": 6500,
    "texture_size": 2048,
    "atlas_size": 2048,
    "orientation": "cascade",
    "leaf_bake_cell_m": 0.045,
    "canopy_min_z": 0.3,
    "wood_voxel_m": 0.0,
    "alpha_cutoff": 0.34,
    "foliage_target": "#89916F",
    "foliage_strength": 0.35,
    "sprite_ratio_max": 1.35,
    "foliage_translucency": 0.20,
    "lod_colour_shade": [1.04, 1.04, 1.02],
    "lod_planes": 2,
    "lod_vertical_planes": True,
    "bark_target": "meshy",
    "bark_strength": 0.08,
    "bark_translucency": 0.088,
    "wood_fill_hole_max_sides": 40,
    "wood_low_sat_max": 0.18,
    "bark_fill_black": True,
    "bark_fill_threshold": 0.09,
}


def build():
    vrmeshytree.build_tree(TREE_CONFIG)
