import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  Color, DataTexture, DoubleSide, MeshPhysicalMaterial, MeshPhysicalNodeMaterial,
  MeshStandardMaterial, RGBAFormat, UnsignedByteType,
} from "three/webgpu";
import {
  applyTreeFoliageMaterial, canopyDepthMaterial, configureFoliageTextureFiltering, evaluateFoliageBacklight,
  evaluateFoliageWindOffset, evaluateMipAlphaCutoff, FOLIAGE_TEXTURE_ANISOTROPY,
  TREE_FOLIAGE_TUNING, treeFoliageSpeciesForAsset, treeFoliageTuningForAsset,
} from "../src/foliage-material.ts";

function dummyTex(): DataTexture {
  const tex = new DataTexture(new Uint8Array([120, 160, 80, 255]), 1, 1, RGBAFormat, UnsignedByteType);
  tex.needsUpdate = true;
  return tex;
}

function nodeGraphNodes(root: unknown): object[] {
  if (!root || typeof root !== "object") return [];
  const seen = new Set<object>();
  const stack: object[] = [root];
  while (stack.length && seen.size < 1500) {
    const current = stack.pop()!;
    if (seen.has(current)) continue;
    seen.add(current);
    for (const value of Object.values(current)) {
      if (!value || typeof value !== "object") continue;
      if (Array.isArray(value)) {
        for (const item of value) {
          if (item && typeof item === "object") stack.push(item);
        }
      } else {
        stack.push(value);
      }
    }
  }
  return [...seen];
}

test("species mapping identifies all four tree species and ignores non-tree assets", () => {
  assert.equal(treeFoliageSpeciesForAsset("tree_oak_a"), "oak");
  assert.equal(treeFoliageSpeciesForAsset("tree_beech_a"), "beech");
  assert.equal(treeFoliageSpeciesForAsset("tree_willow_a"), "willow");
  assert.equal(treeFoliageSpeciesForAsset("tree_ancient_a"), "ancient");
  assert.equal(treeFoliageSpeciesForAsset("bush_lush_a"), null);
  assert.equal(treeFoliageSpeciesForAsset("fern_lush_a"), null);
  assert.equal(treeFoliageSpeciesForAsset("gate_white_a"), null);
  for (const species of ["oak", "beech", "willow", "ancient"] as const) {
    const tuning = TREE_FOLIAGE_TUNING[species];
    assert.ok(Object.isFrozen(tuning));
    assert.ok(tuning.albedoGround.every((c) => c >= 0.64 && c <= 0.85), "albedo grounding keeps sunlit crowns rich forest green");
    assert.ok(tuning.sssStrength >= 0.28 && tuning.sssStrength <= 0.44);
    assert.ok(tuning.sssTint[1] > tuning.sssTint[0] && tuning.sssTint[2] <= 0.20, "chlorophyll tint stays green-gold, not beige");
    assert.ok(tuning.frontRoughness[0] >= 0.72 && tuning.frontRoughness[0] < tuning.backRoughness[0], "satin-matte upper leaf cuticle is sleeker than matte underside");
    assert.ok(tuning.specularIntensity >= 0.12 && tuning.specularIntensity <= 0.26, "bounded physical specular prevents Fresnel whiteout");
    assert.ok(tuning.envMapIntensity >= 0.15 && tuning.envMapIntensity <= 0.25);
    assert.ok(tuning.minNormalViewDot >= 0.38 && tuning.minNormalViewDot <= 0.55);
  }
  assert.equal(TREE_FOLIAGE_TUNING.willow.hangingCurtain, true);
  assert.equal(TREE_FOLIAGE_TUNING.oak.hangingCurtain, false);
});

test("tree foliage patch clones deterministically, configures anisotropy, preserves alpha, and avoids vertexColor when absent", () => {
  const albedo = dummyTex();
  const normal = dummyTex();
  const base = new MeshPhysicalMaterial({
    alphaTest: 0.34,
    roughness: 0.94,
    side: DoubleSide,
    emissive: new Color(0.22, 0.22, 0.22),
    emissiveIntensity: 1,
  });
  base.map = albedo;
  base.normalMap = normal;
  base.emissiveMap = albedo;

  const lod0NoVC = applyTreeFoliageMaterial(base, "tree_oak_a", { lodLevel: 0, hasVertexColor: false }) as MeshPhysicalNodeMaterial;
  assert.notEqual(lod0NoVC, base);
  assert.ok(lod0NoVC instanceof MeshPhysicalNodeMaterial, "physical node material enables damped F90 specularIntensity");
  assert.equal(applyTreeFoliageMaterial(base, "tree_oak_a", { lodLevel: 0, hasVertexColor: false }), lod0NoVC, "cached per config");
  assert.equal(albedo.anisotropy, FOLIAGE_TEXTURE_ANISOTROPY);
  assert.equal(normal.anisotropy, FOLIAGE_TEXTURE_ANISOTROPY);
  assert.equal(lod0NoVC.alphaTest, 0.34);
  assert.equal(lod0NoVC.alphaHash, false, "never enables noisy alphaHash stipple");
  assert.equal(lod0NoVC.side, DoubleSide);
  assert.equal(lod0NoVC.vertexColors, false);
  assert.equal(lod0NoVC.emissiveMap, null, "baked flat emissiveMap cleared");
  assert.equal(lod0NoVC.emissive.r, 0);
  assert.ok(lod0NoVC.specularIntensityNode, "backface/frontface specularIntensityNode suppresses grazing glare");
  assert.ok(lod0NoVC.colorNode && lod0NoVC.normalNode && lod0NoVC.roughnessNode && lod0NoVC.emissiveNode && lod0NoVC.alphaTestNode);
  assert.ok(lod0NoVC.positionNode, "LOD0 receives gentle wind node");

  // Confirm no VertexColorNode is referenced when geometry lacks COLOR_0 (prevents WebGPU missing-attribute validation error).
  for (const root of [lod0NoVC.positionNode, lod0NoVC.colorNode, lod0NoVC.emissiveNode, lod0NoVC.normalNode]) {
    const hasVCNode = nodeGraphNodes(root).some((n) => (n as { isVertexColorNode?: boolean }).isVertexColorNode === true);
    assert.equal(hasVCNode, false, "shader without COLOR_0 must not reference VertexColorNode");
  }

  // With COLOR_0 present, shader enables vertexColors and wires crown AO into emissive/wind.
  const lod0WithVC = applyTreeFoliageMaterial(base, "tree_oak_a", { lodLevel: 0, hasVertexColor: true }) as MeshPhysicalNodeMaterial;
  assert.notEqual(lod0WithVC, lod0NoVC);
  assert.equal(lod0WithVC.vertexColors, true);
  assert.ok(nodeGraphNodes(lod0WithVC.emissiveNode).some((n) => (n as { isVertexColorNode?: boolean }).isVertexColorNode === true));

  // A different cutout or wind pose in the depth pass would punch holes in the sky behind moving leaves.
  const depth = canopyDepthMaterial(lod0WithVC);
  assert.equal(depth.colorWrite, false);
  assert.equal(depth.depthWrite, true);
  assert.equal(depth.map, lod0WithVC.map);
  assert.equal(depth.vertexColors, lod0WithVC.vertexColors);
  assert.equal(depth.positionNode, lod0WithVC.positionNode);
  assert.equal(depth.alphaTestNode, lod0WithVC.alphaTestNode);
  depth.dispose();

  // LOD2/LOD3 omit per-vertex wind for performance while keeping smooth lighting & mip alpha.
  const lod2 = applyTreeFoliageMaterial(base, "tree_oak_a", { lodLevel: 2, hasVertexColor: true }) as MeshPhysicalNodeMaterial;
  assert.equal(lod2.positionNode, null);
  assert.ok(lod2.emissiveNode && lod2.alphaTestNode);

  // Non-tree materials pass through untouched.
  const rock = new MeshStandardMaterial({ roughness: 0.8 });
  assert.equal(applyTreeFoliageMaterial(rock, "boulder_chalk_a"), rock);
  // Base material was not mutated (except texture anisotropy).
  assert.equal(base.emissive.r, 0.22);
  assert.equal(base.roughness, 0.94);
});

test("configureFoliageTextureFiltering raises anisotropy cleanly without downgrading higher values", () => {
  const mat = new MeshStandardMaterial();
  mat.map = dummyTex();
  mat.normalMap = dummyTex();
  mat.normalMap.anisotropy = 8;
  configureFoliageTextureFiltering(mat, 4);
  assert.equal(mat.map.anisotropy, 4);
  assert.equal(mat.normalMap.anisotropy, 8);
});

test("mip-coverage alpha cutoff preserves authored close-up threshold and relaxes gently at distance", () => {
  const close = evaluateMipAlphaCutoff(0.38, 0.8, 0.095);
  const mid = evaluateMipAlphaCutoff(0.38, 4.0, 0.095);
  const far = evaluateMipAlphaCutoff(0.38, 16.0, 0.095);
  assert.equal(close, 0.38);
  assert.ok(mid < close && mid > 0.28, `mid cutoff ${mid}`);
  assert.ok(far < mid && far >= 0.14, `far cutoff ${far}`);
});

test("foliage wind is identically zero at frozen time=0 and stays gently bounded when animated", () => {
  for (const species of ["oak", "beech", "willow", "ancient"] as const) {
    const tuning = TREE_FOLIAGE_TUNING[species];
    const frozen = evaluateFoliageWindOffset([232, 195, 1527], [3.2, 7.5, -2.1], 0.9, 0, tuning);
    assert.deepEqual(frozen, [0, 0, 0], `${species} must have exact zero displacement at worldTime=0`);

    let maxDisp = 0;
    for (let t = 0.2; t <= 12; t += 0.37) {
      const d = evaluateFoliageWindOffset([232, 195, 1527], [3.2, 7.5, -2.1], 1.0, t, tuning);
      maxDisp = Math.max(maxDisp, Math.hypot(d[0], d[1], d[2]));
    }
    assert.ok(maxDisp > 0.01 && maxDisp < 0.28, `${species} wind displacement stays organic: ${maxDisp}`);
  }
  // Trunk base stays anchored on broadleaf trees.
  const baseDisp = evaluateFoliageWindOffset([232, 195, 1527], [0.2, 1.0, 0.2], 0.2, 3.5, TREE_FOLIAGE_TUNING.oak);
  assert.deepEqual(baseDisp, [0, 0, 0]);
});

test("physical SSS backlight glows warm green-gold in contre-jour and avoids blown-out beige", () => {
  const tuning = treeFoliageTuningForAsset("tree_oak_a")!;
  const leafAlbedo = [0.10, 0.15, 0.04] as const;
  const towardSun = [-0.5690634, 0.5284160, -0.6300345] as const;
  const awayFromSun = [0.5690634, -0.5284160, 0.6300345] as const;
  const shadedNormal = [0.4, 0.3, 0.86] as const;

  const backlitOuter = evaluateFoliageBacklight(leafAlbedo, towardSun, shadedNormal, 1.0, tuning);
  const backlitInner = evaluateFoliageBacklight(leafAlbedo, towardSun, shadedNormal, 0.0, tuning);
  const frontlitView = evaluateFoliageBacklight(leafAlbedo, awayFromSun, shadedNormal, 1.0, tuning);

  assert.ok(backlitOuter[1] > backlitOuter[0] && backlitOuter[0] > backlitOuter[2] * 3, `backlit colour stays chlorophyll green-gold: ${backlitOuter}`);
  assert.ok(backlitOuter[1] > backlitInner[1] * 2, "outer backlit leaves glow clearly brighter than deep shaded interior");
  assert.ok(backlitOuter[1] > frontlitView[1] * 3, "contre-jour backlight is strongly view-toward-sun directional");
  assert.ok(backlitOuter[1] < 0.30, "backlight stays well below ACES beige/white clipping");
});

test("instance-assets wires tree foliage shader and keeps legacy canopy-resample off by default", () => {
  const source = readFileSync(new URL("../src/instance-assets.ts", import.meta.url), "utf8");
  assert.match(source, /applyTreeFoliageMaterial/);
  assert.match(source, /CANOPY_RESAMPLE_ENABLED = CANOPY_RESAMPLE_PARAM !== null && qaFlag/);
});
