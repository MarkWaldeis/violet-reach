"""Shared review-sheet scene override helpers.  Runs inside Blender's Python."""
import math


def ground_z(scene, source_lo, has_context):
    """Return the review ground-plane Z honouring ``scene['vr_review_ground_z']``.

    Historically the sheet ground sat at z=0 unless environmental context objects were
    present, in which case it dropped just below the source bounds.  Centre-pivoted
    floating assets need the same drop without adding fake context geometry, so builds may
    pin an explicit finite ``vr_review_ground_z`` scene value.
    """
    override = scene.get("vr_review_ground_z")
    if override is not None:
        value = float(override)
        if not math.isfinite(value):
            raise ValueError("vr_review_ground_z must be finite")
        return value
    return min(float(source_lo.z), 0.0) - 0.02 if has_context else 0.0
