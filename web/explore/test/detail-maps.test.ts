import assert from "node:assert/strict";
import test from "node:test";
import {
  BoxGeometry, DataTexture, DoubleSide, Mesh, MeshPhysicalMaterial, PerspectiveCamera, Scene, WebGPURenderer, MeshPhysicalNodeMaterial, MeshStandardMaterial,
  MeshStandardNodeMaterial, RGBAFormat, UnsignedByteType,
} from "three/webgpu";
import { float, vec3, vec4 } from "three/tsl";
import {
  applyAssetDetailMap, DETAIL_CLASS_TUNING, detailClassForMaterial, detailMapsTestHooks, detailTuningForAsset,
  MINERAL_WEATHERING, mineralWeathering, prepareDetailMapsForAssets, STONE_GRIME, STONE_NEAR_NOISE, stoneGrime,
  stoneNearNoiseWeight,
} from "../src/detail-maps.ts";

function detailTexture(rgba: [number, number, number, number]): DataTexture {
  const tex = new DataTexture(new Uint8Array(rgba), 1, 1, RGBAFormat, UnsignedByteType);
  tex.needsUpdate = true;
  return tex;
}

function makeLoadedDetail(tileM = 1, roughCenter = 0.5) {
  return {
    tileM,
    normalTex: detailTexture([128, 128, 128, 255]),
    roughCenter,
  };
}

function registerDetailAsset(assetId: string, cls: string, tileM = 1, roughCenter = 0.5): void {
  detailMapsTestHooks.registerAssetClass(assetId, cls);
  detailMapsTestHooks.registerDetailClass(cls, makeLoadedDetail(tileM, roughCenter));
}

function nodeGraphNodes(root: unknown): object[] {
  if (!root || typeof root !== "object") return [];
  const seen = new Set<object>();
  const stack: object[] = [root];
  while (stack.length && seen.size < 1000) {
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

function nodeGraphContains(root: unknown, needle: unknown): boolean {
  return nodeGraphNodes(root).includes(needle as object);
}

function nodeGraphHasAlphaSplit(root: unknown): boolean {
  return nodeGraphNodes(root).some((node) => {
    const split = node as { isSplitNode?: boolean; components?: string };
    return split.isSplitNode === true && (split.components === "a" || split.components === "w");
  });
}

test("detail-maps resolves safely in Node without browser fetch and preserves base material", async () => {
  await prepareDetailMapsForAssets(["boulder_chalk_a", "ruin_wall_a", "trunk_acacia_a"]);
  const base = new MeshStandardMaterial({ alphaTest: 0.5, roughness: 0.85 });
  const result = applyAssetDetailMap(base, "boulder_chalk_a");
  assert.equal(result, base);
  assert.equal(result.alphaTest, 0.5);
});

test("mixed foliage assets skip leaf detail and use bark detail on woody primitives", () => {
  assert.equal(detailClassForMaterial("foliage", "V3_mat_foliage_tree_meadow_oak"), undefined);
  assert.equal(detailClassForMaterial("foliage", "tree_oak_a_LOD1_foliage"), undefined);
  assert.equal(detailClassForMaterial("foliage", "V3_mat_bark_tree_meadow_oak"), "bark");
  assert.equal(detailClassForMaterial("foliage", "trunk_acacia_wood"), "bark");
  assert.equal(detailClassForMaterial("bark", "Material_0"), "bark");
  assert.equal(detailClassForMaterial(undefined, "V3_mat_bark_tree_meadow_oak"), undefined);
});

test("detail patch clones once per base material/class, preserves alpha/PBR flags and never mutates the base", () => {
  detailMapsTestHooks.reset();
  registerDetailAsset("unit_rock", "rock_chalk", 1, 0.85);

  const albedoMap = detailTexture([200, 180, 160, 128]);
  const base = new MeshStandardMaterial({ alphaTest: 0.5, roughness: 0.85, opacity: 0.72, transparent: true });
  base.map = albedoMap;
  base.depthWrite = false;
  base.depthTest = false;
  base.alphaHash = true;
  base.colorWrite = false;
  base.alphaToCoverage = true;
  base.side = DoubleSide;
  const baseColorHex = base.color.getHex();

  const detailed = applyAssetDetailMap(base, "unit_rock");
  assert.notEqual(detailed, base);
  assert.ok(detailed instanceof MeshStandardNodeMaterial);
  assert.equal(detailed.alphaTest, 0.5);
  assert.equal(detailed.depthWrite, false);
  assert.equal(detailed.depthTest, false);
  assert.equal(detailed.opacity, 0.72);
  assert.equal(detailed.alphaHash, true);
  assert.equal(detailed.colorWrite, false);
  assert.equal(detailed.alphaToCoverage, true);
  assert.equal(detailed.side, DoubleSide);
  assert.equal((detailed as MeshStandardNodeMaterial).map, albedoMap);
  assert.ok((detailed as MeshStandardNodeMaterial).colorNode, "detail patch installs a diffuse modulation node");
  assert.ok(nodeGraphHasAlphaSplit((detailed as MeshStandardNodeMaterial).colorNode), "diffuse modulation carries the original alpha channel");

  assert.equal(base.color.getHex(), baseColorHex);
  assert.equal(base.roughness, 0.85);
  assert.equal(base.opacity, 0.72);
  assert.equal(base.map, albedoMap);
  assert.equal(applyAssetDetailMap(base, "unit_rock"), detailed);

  const otherBase = new MeshStandardMaterial({ roughness: 0.85 });
  assert.notEqual(applyAssetDetailMap(otherBase, "unit_rock"), detailed);
  detailMapsTestHooks.reset();
});

test("patched-material cache is keyed by detail class as well as base material", () => {
  detailMapsTestHooks.reset();
  detailMapsTestHooks.registerAssetClass("unit_rock", "rock_chalk");
  detailMapsTestHooks.registerAssetClass("unit_stone", "stone_white");
  detailMapsTestHooks.registerDetailClass("rock_chalk", makeLoadedDetail(0.6, 0.9));
  detailMapsTestHooks.registerDetailClass("stone_white", makeLoadedDetail(0.5, 0.78));

  const base = new MeshStandardMaterial({ roughness: 0.8 });
  const rockDetail = applyAssetDetailMap(base, "unit_rock");
  assert.notEqual(rockDetail, base);
  assert.equal(applyAssetDetailMap(base, "unit_rock"), rockDetail);

  const stoneDetail = applyAssetDetailMap(base, "unit_stone");
  assert.notEqual(stoneDetail, base);
  assert.notEqual(stoneDetail, rockDetail);
  assert.equal(applyAssetDetailMap(base, "unit_stone"), stoneDetail);
  assert.equal(applyAssetDetailMap(base, "unit_rock"), rockDetail);
  detailMapsTestHooks.reset();
});

test("mixed foliage bark is patched while leaf materials keep their unmodified alpha material", () => {
  detailMapsTestHooks.reset();
  detailMapsTestHooks.registerAssetClass("unit_tree", "foliage");
  detailMapsTestHooks.registerDetailClass("bark", makeLoadedDetail(0.6, 0.9));

  const base = new MeshStandardMaterial({ roughness: 0.8 });
  base.name = "V3_mat_foliage_tree_meadow_oak";
  assert.equal(applyAssetDetailMap(base, "unit_tree"), base);

  base.name = "V3_mat_bark_tree_meadow_oak";
  const barkDetail = applyAssetDetailMap(base, "unit_tree");
  assert.notEqual(barkDetail, base);
  assert.equal(applyAssetDetailMap(base, "unit_tree"), barkDetail);
  detailMapsTestHooks.reset();
});

test("flattened standard crystal exports become physical and use selective vein emission", () => {
  detailMapsTestHooks.reset();
  registerDetailAsset("unit_crystal_flat", "crystal", 0.4, 0.25);

  const base = new MeshStandardMaterial({ roughness: 0.24 });
  base.emissive.setRGB(0.8, 0.4, 1.0);
  const detailed = applyAssetDetailMap(base, "unit_crystal_flat");
  assert.ok(detailed instanceof MeshPhysicalNodeMaterial);
  const physical = detailed as MeshPhysicalNodeMaterial;
  assert.equal(physical.clearcoat, 0.55);
  assert.equal(physical.clearcoatRoughness, 0.08);
  assert.equal(physical.ior, 1.6);
  for (const channel of ["r", "g", "b"] as const) {
    assert.ok(Math.abs(physical.emissive[channel] - base.emissive[channel] * 0.16) < 1e-6);
  }
  assert.ok(physical.emissiveNode, "crystal emission must be a selective node graph rather than a flat wash");
  assert.equal(base.emissive.r, 0.8);
  assert.equal(base.emissive.g, 0.4);
  assert.equal(base.emissive.b, 1.0);
  detailMapsTestHooks.reset();
});

test("physical crystal materials keep transmission and clearcoat in a physical node clone", () => {
  detailMapsTestHooks.reset();
  registerDetailAsset("unit_crystal", "crystal", 0.4, 0.25);

  const base = new MeshPhysicalMaterial({ roughness: 0.24, transmission: 0.42, clearcoat: 0.35, clearcoatRoughness: 0.18, ior: 1.48 });
  const detailed = applyAssetDetailMap(base, "unit_crystal");
  assert.ok(detailed instanceof MeshPhysicalNodeMaterial);
  assert.equal((detailed as MeshPhysicalNodeMaterial).transmission, 0.42);
  assert.equal((detailed as MeshPhysicalNodeMaterial).clearcoat, 0.35);
  assert.equal((detailed as MeshPhysicalNodeMaterial).clearcoatRoughness, 0.18);
  assert.equal((detailed as MeshPhysicalNodeMaterial).ior, 1.48);
  assert.equal(base.transmission, 0.42);
  assert.equal(base.clearcoat, 0.35);
  detailMapsTestHooks.reset();
});

test("existing node material color, roughness and normal graphs are composed rather than discarded", () => {
  detailMapsTestHooks.reset();
  registerDetailAsset("unit_monument", "stone_white", 0.5, 0.78);

  const base = new MeshStandardNodeMaterial({ roughness: 0.66 });
  const originalColorNode = vec4(0.8, 0.72, 0.6, 0.64);
  const originalRoughnessNode = float(0.66);
  const originalNormalNode = vec3(0.1, 0.2, 0.9).normalize();
  base.colorNode = originalColorNode;
  base.roughnessNode = originalRoughnessNode;
  base.normalNode = originalNormalNode;

  const detailed = applyAssetDetailMap(base, "unit_monument") as MeshStandardNodeMaterial;
  assert.notEqual(detailed, base);
  assert.notEqual(detailed.colorNode, originalColorNode);
  assert.notEqual(detailed.roughnessNode, originalRoughnessNode);
  assert.notEqual(detailed.normalNode, originalNormalNode);
  assert.ok(nodeGraphHasAlphaSplit(detailed.colorNode), "detailed color keeps an explicit alpha split");
  assert.ok(nodeGraphContains(detailed.colorNode, originalColorNode), "detailed color keeps the original diffuse/alpha node");
  assert.ok(nodeGraphContains(detailed.roughnessNode, originalRoughnessNode), "detailed roughness keeps the original roughness node");
  assert.ok(nodeGraphContains(detailed.normalNode, originalNormalNode), "detailed normal keeps the original normal node");

  assert.equal(base.colorNode, originalColorNode);
  assert.equal(base.roughnessNode, originalRoughnessNode);
  assert.equal(base.normalNode, originalNormalNode);
  assert.equal(applyAssetDetailMap(base, "unit_monument"), detailed);
  detailMapsTestHooks.reset();
});

test("rib crown receives an asset-local large-scale mineral tuning without changing ordinary white stone", () => {
  const crown = detailTuningForAsset("monument_rib_crown_a", "stone_white");
  const ordinary = detailTuningForAsset("column_white_a", "stone_white");
  assert.equal(crown.noiseTileM, 8.0);
  assert.equal(crown.albedoNoise, 0.14);
  assert.equal(crown.noiseFadeEndM, 700);
  assert.equal(crown.noiseGain, 8.0);
  assert.equal(ordinary, DETAIL_CLASS_TUNING.stone_white);
  assert.ok(crown.albedoNoise <= 0.14, "even the crown exception remains a mineral tint variation, not paint");
  assert.ok(Object.isFrozen(crown));

  detailMapsTestHooks.reset();
  detailMapsTestHooks.registerAssetClass("monument_rib_crown_a", "stone_white");
  detailMapsTestHooks.registerAssetClass("column_white_a", "stone_white");
  detailMapsTestHooks.registerDetailClass("stone_white", makeLoadedDetail(0.5, 0.78));
  const base = new MeshStandardMaterial({ roughness: 0.66 });
  const crownDetail = applyAssetDetailMap(base, "monument_rib_crown_a");
  const ordinaryDetail = applyAssetDetailMap(base, "column_white_a");
  assert.notEqual(crownDetail, ordinaryDetail, "asset-specific tuning must not share the class-only cached material");
  detailMapsTestHooks.reset();
});

test("per-class detail tuning stays bounded, subtle on organic materials and strong enough on mineral focus classes", () => {
  const classes = ["stone_white", "rock_chalk", "sandstone", "crystal", "bark", "foliage"] as const;
  for (const cls of classes) {
    const tuning = DETAIL_CLASS_TUNING[cls];
    assert.ok(tuning, `${cls} has explicit tuning`);
    for (const value of Object.values(tuning)) assert.ok(Number.isFinite(value), `${cls} tuning is finite`);
    assert.ok(tuning.microNormal > 0 && tuning.microNormal <= 0.56, `${cls} micro normal remains physical`);
    assert.ok(tuning.macroNormal >= 0 && tuning.macroNormal <= 0.30, `${cls} macro normal remains bounded`);
    assert.ok(tuning.albedoMicro >= 0 && tuning.albedoMicro <= 0.04, `${cls} micro albedo stays subtle`);
    assert.ok(tuning.albedoNoise >= 0 && tuning.albedoNoise <= 0.080, `${cls} noise albedo stays bounded`);
    assert.ok(tuning.roughness > 0 && tuning.roughness <= 0.055, `${cls} roughness stays matte/bounded`);
    assert.ok(tuning.macroTileM >= 1 && tuning.macroTileM <= 6, `${cls} macro scale is a coarse world scale`);
    assert.ok(tuning.noiseTileM >= 1 && tuning.noiseTileM <= 15, `${cls} noise scale is bounded`);
    assert.ok(tuning.noiseFadeEndM >= tuning.macroTileM * 28 || tuning.albedoNoise === 0, `${cls} large albedo noise outlives the coarse normal octave`);
    assert.ok(tuning.noiseFadeEndM <= 600, `${cls} noise fade remains bounded`);
    assert.ok(Object.isFrozen(tuning), `${cls} tuning is immutable`);
  }

  assert.ok(DETAIL_CLASS_TUNING.rock_chalk.microNormal >= 0.30);
  assert.ok(DETAIL_CLASS_TUNING.stone_white.microNormal >= 0.28);
  assert.ok(DETAIL_CLASS_TUNING.sandstone.microNormal >= 0.28);
  assert.ok(DETAIL_CLASS_TUNING.rock_chalk.macroNormal > DETAIL_CLASS_TUNING.stone_white.macroNormal);
  assert.equal(DETAIL_CLASS_TUNING.foliage.macroNormal, 0);
  assert.equal(DETAIL_CLASS_TUNING.bark.macroNormal, 0);
  assert.equal(DETAIL_CLASS_TUNING.foliage.albedoNoise, 0);
  assert.equal(DETAIL_CLASS_TUNING.bark.albedoNoise, 0);
  assert.ok(DETAIL_CLASS_TUNING.foliage.albedoMicro <= 0.008);
  assert.ok(DETAIL_CLASS_TUNING.bark.albedoMicro <= 0.012);
  assert.ok(DETAIL_CLASS_TUNING.crystal.roughness <= 0.025);
});

test("mineral weathering uses the configured fine period plus a ~20 m broad phase on all stone classes", () => {
  const { warps, fine, broad, broadRatio } = MINERAL_WEATHERING;
  const length = (d: readonly number[]) => Math.hypot(d[0], d[1], d[2]);
  for (const d of [...warps, ...fine, broad]) assert.ok(Math.abs(length(d) - 1) < 2e-3, "unit wave directions keep the intended periods");
  assert.ok(Math.abs(fine[0][3] + fine[1][3] + broad[3] - 1) < 1e-9);
  assert.ok(Math.abs(DETAIL_CLASS_TUNING.stone_white.noiseTileM * broadRatio - 20) < 1e-9);
  for (const cls of ["stone_white", "rock_chalk", "sandstone"]) assert.ok(DETAIL_CLASS_TUNING[cls].albedoNoise > 0);
  const tileM = DETAIL_CLASS_TUNING.stone_white.noiseTileM;
  // Structure function: the field must decorrelate within half a 7 m period, not over ~50 m.
  let seed = 7;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const structure = (r: number) => {
    let sum = 0;
    for (let i = 0; i < 4000; i++) {
      const x = rnd() * 2000, y = 150 + rnd() * 120, z = rnd() * 2000;
      const u = rnd() * 2 - 1, a = rnd() * Math.PI * 2, s = Math.sqrt(1 - u * u);
      const f = mineralWeathering(x, y, z, tileM);
      assert.ok(Math.abs(f) <= 1);
      sum += (mineralWeathering(x + r * s * Math.cos(a), y + r * u, z + r * s * Math.sin(a), tileM) - f) ** 2;
    }
    return sum / 4000;
  };
  const far = structure(200), half = structure(tileM / 2), broadHalf = structure(10), tiny = structure(0.25);
  assert.ok(half > 0.45 * far, `fine phase decorrelates within ${tileM / 2} m: ${half} vs ${far}`);
  assert.ok(broadHalf > half, `broad phase adds variation beyond the fine period: ${broadHalf} vs ${half}`);
  assert.ok(tiny < 0.05 * far, `field stays smooth below a metre: ${tiny}`);
});

test("chalk and sandstone receive the cheap weathering field (3D noise is near-only)", () => {
  detailMapsTestHooks.reset();
  detailMapsTestHooks.registerAssetClass("unit_chalk", "rock_chalk");
  detailMapsTestHooks.registerDetailClass("rock_chalk", makeLoadedDetail(0.5, 0.78));
  const base = new MeshStandardMaterial({ roughness: 0.66 });
  const plain = applyAssetDetailMap(base, "unit_chalk") as MeshStandardNodeMaterial;
  const based = applyAssetDetailMap(base, "unit_chalk", 0.55) as MeshStandardNodeMaterial;
  assert.notEqual(plain, based);
  assert.equal(applyAssetDetailMap(base, "unit_chalk", 0.55), based);
  const methods = (root: unknown) => nodeGraphNodes(root).map((node) => (node as { method?: string }).method);
  assert.ok(methods(plain.colorNode).includes("sin"), "chalk colour carries the trig weathering field");
  assert.ok(!methods(base.colorNode).includes("sin"));
  detailMapsTestHooks.reset();
});

/** Compiles a material to WGSL with a canvas-less stub renderer (no GPU device needed). */
function fragmentWGSL(material: MeshStandardNodeMaterial): string {
  const canvas = { style: {}, addEventListener() {}, removeEventListener() {}, getContext: () => null, width: 1, height: 1 };
  const renderer = new WebGPURenderer({ canvas: canvas as never }) as unknown as Record<string, unknown> & { backend: Record<string, unknown> };
  renderer._initialized = true;
  renderer.hasFeature = renderer.backend.hasFeature = () => false;
  const mesh = new Mesh(new BoxGeometry(), material);
  const scene = new Scene().add(mesh);
  const builder = (renderer.backend.createNodeBuilder as (o: unknown, r: unknown) => Record<string, unknown> & { build(): void })(mesh, renderer);
  Object.assign(builder, { scene, camera: new PerspectiveCamera(), material });
  builder.build();
  return builder.fragmentShader as string;
}

test("stone_white and chalk evaluate MaterialX noise only inside a real WGSL distance branch", () => {
  const { fadeStartM, endM, tileM, amplitude, gain } = STONE_NEAR_NOISE;
  assert.ok(fadeStartM >= 30 && fadeStartM < endM && endM >= 60 && endM <= 80);
  assert.ok(gain > 1 && gain < 4);
  for (const cls of ["stone_white", "rock_chalk"]) {
    assert.ok(tileM[cls] > 1 && tileM[cls] < DETAIL_CLASS_TUNING[cls].noiseTileM, `${cls}: finer than the trig field`);
    assert.ok(amplitude[cls] > 0.02 && amplitude[cls] <= 0.06, `${cls}: moderate amplitude`);
  }
  assert.equal(stoneNearNoiseWeight(0), 1);
  assert.equal(stoneNearNoiseWeight(fadeStartM), 1);
  assert.equal(stoneNearNoiseWeight(endM), 0);
  assert.ok(stoneNearNoiseWeight((fadeStartM + endM) / 2) > 0.4 && stoneNearNoiseWeight((fadeStartM + endM) / 2) < 0.6);

  detailMapsTestHooks.reset();
  for (const [id, cls] of [["unit_stone", "stone_white"], ["unit_chalk", "rock_chalk"], ["unit_sand", "sandstone"]]) registerDetailAsset(id, cls, 0.6, 0.8);
  for (const id of ["unit_stone", "unit_chalk"]) {
    const wgsl = fragmentWGSL(applyAssetDetailMap(new MeshStandardMaterial(), id) as MeshStandardNodeMaterial);
    const branch = wgsl.search(new RegExp(String.raw`if \( \( \w+ < ${endM}\.0 \) \) \{`));
    const call = wgsl.indexOf("mx_perlin_noise_float", wgsl.indexOf("fn main"));
    assert.ok(branch > 0, `${id}: distance if-block present`);
    assert.ok(call > branch && call < wgsl.indexOf("}", branch), `${id}: noise call sits inside the if-block`);
  }
  const sand = fragmentWGSL(applyAssetDetailMap(new MeshStandardMaterial(), "unit_sand") as MeshStandardNodeMaterial);
  assert.ok(!sand.includes("mx_perlin_noise_float"), "sandstone stays on the cheap field only");
  detailMapsTestHooks.reset();
});

test("stone grime tint stays moderate, neutral-warm, darkens vertical runoff and ledge undersides only", () => {
  const lum = (c: readonly number[]) => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
  const g = STONE_GRIME;
  const worstDark = (1 - g.broadAmp * lum(g.broadWarm)) * (1 - g.grimeMax * (1 - lum(g.grimeTint)));
  assert.ok(worstDark > 0.85 && worstDark < 0.92, `max darkening ${worstDark}`);
  assert.ok(1 + g.broadAmp * lum(g.broadWarm) < 1.06, "broad brightening stays small");
  assert.ok(g.grimeTint[0] >= g.grimeTint[1] && g.grimeTint[1] >= g.grimeTint[2], "grime is warm, not green/blue");
  assert.ok(g.grimeTint[0] - g.grimeTint[2] < 0.16, "grime stays near-neutral");
  let flatMax = 0, wallMax = 0, wallMin = 1, underMax = 0, broadMin = 1, broadMax = -1;
  for (let i = 0; i < 4000; i++) {
    const x = (i * 7.31) % 120, y = (i * 2.17) % 40, z = (i * 3.77) % 90;
    flatMax = Math.max(flatMax, stoneGrime(x, y, z, 1).grime);
    const wall = stoneGrime(x, y, z, 0);
    wallMax = Math.max(wallMax, wall.grime); wallMin = Math.min(wallMin, wall.grime);
    underMax = Math.max(underMax, stoneGrime(x, y, z, -1).grime);
    broadMin = Math.min(broadMin, wall.broad); broadMax = Math.max(broadMax, wall.broad);
  }
  assert.equal(flatMax, 0, "tops stay clean");
  assert.ok(wallMax > 0.45 && wallMin < 0.02, `walls carry discrete streaks: ${wallMin}..${wallMax}`);
  assert.ok(underMax >= g.underside - 1e-9 && underMax <= g.grimeMax, "ledge undersides darkened, capped");
  assert.ok(broadMin < -0.6 && broadMax > 0.6 && broadMin >= -1 && broadMax <= 1, "broad drift spans the slab scale");
  // Streaks are long vertically and narrow horizontally: one streak width apart decorrelates, 1 m down does not.
  let dH = 0, dV = 0;
  for (let i = 0; i < 400; i++) {
    const x = i * 0.913, z = i * 0.377, y = 3 + (i % 7);
    dH += Math.abs(stoneGrime(x, y, z, 0).grime - stoneGrime(x + g.streakTileM / 2 * 0.8, y, z + g.streakTileM / 2 * 0.6, 0).grime);
    dV += Math.abs(stoneGrime(x, y, z, 0).grime - stoneGrime(x, y - 0.25, z, 0).grime);
  }
  assert.ok(dH > 3 * dV, `streaks run vertically: horizontal ${dH} vs vertical ${dV}`);
});
