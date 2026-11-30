import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { reflector } from "three/tsl";
import { selectWater } from "../src/hydrology.ts";
import { surfaceData } from "../src/surface-data.ts";

const hooks = registerHooks({
  load(url, context, nextLoad) {
    if (!url.endsWith(".json?raw")) return nextLoad(url, context);
    const raw = readFileSync(new URL(url.replace(/\?raw$/, "")), "utf8");
    return { format: "module", shortCircuit: true, source: `export default ${JSON.stringify(raw)};` };
  },
});
const {
  WATER_REFLECTION_COVERAGE,
  WATER_REFLECTION_DISTORTION,
  WATER_REFLECTION_PASS,
  WATER_REFLECTION_MAX_SCALE,
  WATER_REFLECTION_PREFILTER,
  WATER_REFLECTION_SWELL_SCATTER,
  waterReflectionSwellScatterGain,
  waterReflectionTargetSize,
  WATER_SHORE_TUNING,
  WATER_DEPTH_TINT,
  WATER_DEPTH_BREAKUP,
  WATER_REFLECTION_FLOOR,
  waterDepthBreakupOffset,
  waterReflectionFloorScale,
  waterReflectionPrefilterRadius,
  WATER_SHADOW,
  waterReceivedShadow,
  WATER_FOAM_LINE,
  WATER_SPECULAR,
  WATER_CONTACT_SHELF,
  waterContactShelfDepth,
  waterDepthTintWeights,
  waterDepthFade,
  waterEdgeFade,
  waterFoamBreakupGate,
  waterFoamPatchGate,
  waterMaterial,
  waterReflectionDistanceScale,
  waterReflectionDistortionScale,
  waterReflectionNormalScale,
  waterReflectionViewScale,
  waterReflectionWaveZone,
} = await import("../src/water.ts");
hooks.deregister();

function shaderScalarConstants(root: unknown) {
  const seen = new Set<object>();
  const walk = (value: unknown) => {
    if (!value || typeof value !== "object" || seen.has(value)) return;
    seen.add(value);
    for (const [key, child] of Object.entries(value)) {
      if (key === "parents") continue;
      if (Array.isArray(child)) for (const entry of child) walk(entry);
      else if (child && typeof child === "object" && (child as { isNode?: boolean }).isNode) walk(child);
    }
  };
  walk(root);
  return new Set([...seen]
    .filter((node) => node.constructor?.name === "ConstNode" && typeof (node as { value?: unknown }).value === "number")
    .map((node) => (node as { value: number }).value));
}

async function testSurface() {
  const bounds = { minX: 0, minZ: 0, maxX: 16, maxZ: 16 };
  const region = selectWater({
    lakes: [{ name: "Lake", water_y: 10, outline: [[2, 2], [14, 2], [14, 14], [2, 14]] }],
    rivers: [],
  }, bounds);
  const surface = await surfaceData(region, {
    bounds,
    centre: { x: 8, z: 8 },
    paths: [],
    spawn: { fly: { x: 8, z: 8, yaw: 0 }, walk: { x: 8, z: 8, yaw: 0 } },
  }, { preloadHeights: async () => {}, fullHeightAt: () => 8 } as never);
  return surface;
}

test("planar reflection pass stays single, bounded and mipmapped; tuning ranges are valid", () => {
  assert.deepEqual(WATER_REFLECTION_PASS, { resolutionScale: 0.20, bounces: false, generateMipmaps: true, depth: true });
  assert.ok(WATER_REFLECTION_PASS.resolutionScale <= WATER_REFLECTION_MAX_SCALE && WATER_REFLECTION_MAX_SCALE <= 0.33);
  const rt = waterReflectionTargetSize(1920, 1080);
  assert.deepEqual(rt, { width: 384, height: 216 });
  assert.ok(rt.width * rt.height <= 1920 * 1080 * WATER_REFLECTION_MAX_SCALE ** 2 + 1, "Planar-RT bleibt unter der festen Obergrenze");
  assert.equal(waterReflectionTargetSize(1920, 1080, 0.15).width * waterReflectionTargetSize(1920, 1080, 0.15).height, 46656);
  // Prefilter radius in screen px shrinks with the larger target but still spans > half a texel.
  const { texelOffset, centerWeight } = WATER_REFLECTION_PREFILTER;
  assert.ok(texelOffset >= 0.5 && texelOffset < 0.78);
  assert.ok(texelOffset / WATER_REFLECTION_PASS.resolutionScale < 0.78 / 0.15, "weniger Bildschirm-Blur als vorher");
  assert.ok(centerWeight > 0.2 && centerWeight < 0.6);
  assert.equal(WATER_REFLECTION_PREFILTER.rotationJitter, 1, "Kreuz rotiert pro Pixel über den vollen Winkel");
  assert.ok(WATER_REFLECTION_PREFILTER.centreJitter > 0 && WATER_REFLECTION_PREFILTER.centreJitter < 0.5, "Zentrums-Dither bleibt unter einem halben Texel");
  assert.ok(WATER_REFLECTION_DISTORTION.distanceFarM > WATER_REFLECTION_DISTORTION.distanceNearM);
  assert.ok(WATER_REFLECTION_DISTORTION.steepViewEnd > WATER_REFLECTION_DISTORTION.steepViewStart);
  assert.ok(WATER_REFLECTION_DISTORTION.shoreFadeDepthM > WATER_REFLECTION_DISTORTION.shoreFullDepthM);
  assert.ok(WATER_REFLECTION_DISTORTION.distanceFloor > 0 && WATER_REFLECTION_DISTORTION.distanceFloor < 0.5);
  assert.ok(WATER_REFLECTION_DISTORTION.calmNormalScale < WATER_REFLECTION_DISTORTION.roughNormalScale);
  assert.ok(WATER_REFLECTION_DISTORTION.uvScaleX < 0.18 && WATER_REFLECTION_DISTORTION.uvScaleY < 0.30);
  assert.ok(WATER_REFLECTION_SWELL_SCATTER.distanceEndM > WATER_REFLECTION_SWELL_SCATTER.distanceStartM);
  assert.ok(WATER_REFLECTION_SWELL_SCATTER.farSwellFadeEndM > WATER_REFLECTION_SWELL_SCATTER.farSwellFadeStartM);
  assert.ok(WATER_REFLECTION_SWELL_SCATTER.farSwellFadeStartM >= WATER_REFLECTION_SWELL_SCATTER.distanceEndM);
  assert.ok(WATER_REFLECTION_SWELL_SCATTER.swellGainCalm > WATER_REFLECTION_SWELL_SCATTER.swellGainBreeze);
  assert.ok(WATER_REFLECTION_SWELL_SCATTER.swellGainCalm <= 1.2, "Longswell-Streuung bleibt begrenzt");
  assert.ok(WATER_REFLECTION_COVERAGE.skyDepthEnd > WATER_REFLECTION_COVERAGE.skyDepthStart);
  assert.ok(WATER_REFLECTION_COVERAGE.objectBlendCalm > WATER_REFLECTION_COVERAGE.skyBlendCalm);
  assert.ok(WATER_REFLECTION_COVERAGE.objectBlendBreeze > WATER_REFLECTION_COVERAGE.skyBlendBreeze);
  assert.ok(WATER_REFLECTION_COVERAGE.objectBrightnessBoost > 1 && WATER_REFLECTION_COVERAGE.objectBrightnessBoost < 1.3);
});

test("reflection distortion is distance/view filtered but keeps shallow and ruffled water livelier", () => {
  for (const [d, viewElevation, depth, breeze] of [
    [20, 0.10, 4, 0],
    [180, 0.35, 4, 0.5],
    [500, 0.75, 0.4, 1],
  ]) {
    const scale = waterReflectionDistortionScale(d, viewElevation, depth, breeze);
    assert.ok(scale > 0 && scale <= WATER_REFLECTION_DISTORTION.roughNormalScale + 1e-9, `Scale bounded: ${scale}`);
  }

  assert.equal(waterReflectionDistanceScale(0), 1);
  assert.equal(waterReflectionDistanceScale(WATER_REFLECTION_DISTORTION.distanceFarM), WATER_REFLECTION_DISTORTION.distanceFloor);
  assert.ok(waterReflectionDistanceScale(80) > waterReflectionDistanceScale(220));
  assert.ok(waterReflectionDistanceScale(220) > waterReflectionDistanceScale(500));

  assert.equal(waterReflectionViewScale(0), 1);
  assert.ok(waterReflectionViewScale(0.15) > waterReflectionViewScale(0.65));
  assert.equal(waterReflectionViewScale(WATER_REFLECTION_DISTORTION.steepViewEnd), WATER_REFLECTION_DISTORTION.steepViewFloor);

  const calmDeep = waterReflectionNormalScale(4, 0);
  const breezyDeep = waterReflectionNormalScale(4, 1);
  const shallowCalm = waterReflectionNormalScale(0.1, 0);
  assert.equal(calmDeep, WATER_REFLECTION_DISTORTION.calmNormalScale);
  assert.ok(breezyDeep > calmDeep, "Windrausche bricht stärker als eine ruhige Seemitte");
  assert.ok(shallowCalm > calmDeep, "Flache Uferzone bricht stärker als tiefe Seemitte");
  assert.equal(waterReflectionWaveZone(0, 0), 1);
  assert.equal(waterReflectionWaveZone(WATER_REFLECTION_DISTORTION.shoreFadeDepthM, 0), 0);

  const calmLegacyRatio = WATER_REFLECTION_DISTORTION.uvScaleY * calmDeep / 0.30;
  const roughLegacyRatio = WATER_REFLECTION_DISTORTION.uvScaleY * WATER_REFLECTION_DISTORTION.roughNormalScale / 0.30;
  assert.ok(calmLegacyRatio < 0.32, `ruhige Seemitte <= ca. ein Drittel der alten Y-Verzerrung: ${calmLegacyRatio}`);
  assert.ok(roughLegacyRatio < 0.58, `selbst Ufer/Wellenzone bleibt deutlich unter der alten ungefilterten Verzerrung: ${roughLegacyRatio}`);

  // Lead-Audit-Szenarien: F2 bleibt sichtbar bewegt, H1/F1-Fernsicht wird dagegen kohärent;
  // bei gleichem Abstand bleibt die flache Uferzone spürbar unruhiger als die tiefe Seemitte.
  const nearCalm = waterReflectionDistortionScale(20, 0.15, 4, 0);
  const f2Mid = waterReflectionDistortionScale(180, 0.25, 4, 0.5);
  const h1Far = waterReflectionDistortionScale(600, 0.55, 4, 0.5);
  const f2Shore = waterReflectionDistortionScale(180, 0.25, 0.3, 0.5);
  assert.ok(f2Mid < nearCalm * 0.85, `F2-Distanz muss gedämpft sein: ${f2Mid} vs ${nearCalm}`);
  assert.ok(h1Far < 0.15, `H1-Fernsicht muss kohärent bleiben: ${h1Far}`);
  assert.ok(f2Shore > f2Mid * 1.25, `Uferzone muss stärker brechen als Seemitte: ${f2Shore} vs ${f2Mid}`);
});

test("reflection-only swell scatter is strongest for mirror-calm far water and bounded in breeze", () => {
  assert.equal(waterReflectionSwellScatterGain(0), WATER_REFLECTION_SWELL_SCATTER.swellGainCalm);
  assert.equal(waterReflectionSwellScatterGain(1), WATER_REFLECTION_SWELL_SCATTER.swellGainBreeze);
  assert.ok(waterReflectionSwellScatterGain(0.5) < waterReflectionSwellScatterGain(0));
  assert.ok(waterReflectionSwellScatterGain(0.5) > waterReflectionSwellScatterGain(1));
  assert.ok(waterReflectionSwellScatterGain(0) <= 1.2, "kein unkontrollierter Spiegelungs-Jitter");
  assert.ok(WATER_REFLECTION_SWELL_SCATTER.farSwellFadeEndM <= 700, "lange Wellen klingen vor der Horizontebene ab");
});

test("shore edge and foam gates are soft, bounded and no longer continuous by construction", () => {
  assert.equal(waterEdgeFade(0), 0);
  assert.equal(waterEdgeFade(WATER_SHORE_TUNING.edgeFadeWidthM), 1);
  assert.ok(waterEdgeFade(0.35) > 0 && waterEdgeFade(0.35) < 1);
  assert.ok(waterEdgeFade(0.35) < waterEdgeFade(0.9));
  assert.ok(WATER_SHORE_TUNING.edgeFadeWidthM >= 0.6 && WATER_SHORE_TUNING.edgeFadeWidthM <= 2.6);
  assert.equal(waterDepthFade(0), 0);
  assert.equal(waterDepthFade(WATER_SHORE_TUNING.depthFadeWidthM), 1);
  assert.ok(waterDepthFade(0.5) < 1, "Flachwasser bleibt sichtbar transparent statt einer harten Türkiskante");
  assert.ok(WATER_SHORE_TUNING.depthFadeWidthM > 0.5 && WATER_SHORE_TUNING.depthFadeWidthM <= 1.0);

  assert.equal(waterFoamBreakupGate(WATER_SHORE_TUNING.foamBreakupLow), 0);
  assert.equal(waterFoamBreakupGate(WATER_SHORE_TUNING.foamBreakupHigh), 1);
  assert.equal(waterFoamPatchGate(WATER_SHORE_TUNING.foamPatchLow), 0);
  assert.equal(waterFoamPatchGate(WATER_SHORE_TUNING.foamPatchHigh), 1);
  assert.ok(waterFoamBreakupGate(0.60) > 0 && waterFoamBreakupGate(0.60) < 1);
  assert.ok(waterFoamPatchGate(0.55) > 0 && waterFoamPatchGate(0.55) < 1);
  assert.ok(WATER_SHORE_TUNING.foamContactPeak < 0.78, "Kontaktsaum bleibt unter der früheren Durchgangskontur");
  assert.ok(WATER_SHORE_TUNING.foamMax < 0.88, "Schaumspitzen bleiben unter dem alten harten Maximum");
  assert.ok(WATER_SHORE_TUNING.foamSwashBase < 0.38, "Swash-Taler dürfen wirklich auslaufen");
});

test("water material with planar reflection constructs a clamped distortion UV node without a browser", async () => {
  const surface = await testSurface();
  const reflection = reflector(WATER_REFLECTION_PASS);
  const water = waterMaterial(surface, reflection, 10.03);

  assert.ok(water.maskNode);
  assert.ok(water.opacityNode);
  assert.ok(water.normalNode);
  assert.ok(water.emissiveNode);
  assert.ok(reflection.uvNode, "Planarreflexion behält eine explizite UV");
  const reflectionDepth = reflection.getDepthNode() as unknown as { uvNode?: unknown };
  assert.equal(reflectionDepth.uvNode, reflection.uvNode, "Tiefen- und Farbsample der Planarreflexion teilen exakt dieselbe verzerrte UV");
  assert.equal((reflection.uvNode as { constructor?: { name?: string } }).constructor?.name, "MathNode");
  assert.equal((reflection.uvNode as { method?: string }).method, "clamp");
  assert.ok((reflection.uvNode as { aNode?: unknown }).aNode, "geclamppte UV enthält den verzerrten Sample-Ausdruck");

  // Guard against regressions to the old unfiltered constant multiplier: the exact exported
  // attenuation coefficients must be baked into the reflection-UV graph itself.
  const constants = shaderScalarConstants(reflection.uvNode);
  for (const expected of [
    WATER_REFLECTION_DISTORTION.uvScaleX,
    WATER_REFLECTION_DISTORTION.uvScaleY,
    WATER_REFLECTION_DISTORTION.distanceNearM,
    WATER_REFLECTION_DISTORTION.distanceFarM,
    WATER_REFLECTION_DISTORTION.distanceFloor,
    WATER_REFLECTION_DISTORTION.steepViewFloor,
    WATER_REFLECTION_DISTORTION.calmNormalScale,
    WATER_REFLECTION_DISTORTION.roughNormalScale,
    WATER_REFLECTION_DISTORTION.breezeAgitation,
    WATER_REFLECTION_SWELL_SCATTER.swellGainCalm,
    WATER_REFLECTION_SWELL_SCATTER.swellGainBreeze,
    WATER_REFLECTION_SWELL_SCATTER.distanceStartM,
    WATER_REFLECTION_SWELL_SCATTER.distanceEndM,
    WATER_REFLECTION_SWELL_SCATTER.farSwellFadeStartM,
    WATER_REFLECTION_SWELL_SCATTER.farSwellFadeEndM,
  ]) assert.ok(constants.has(expected), `Reflexions-UV-Graph enthält Tuningkonstante ${expected}`);

  const reflectionConstants = shaderScalarConstants(water.emissiveNode);
  for (const expected of [
    WATER_REFLECTION_COVERAGE.skyDepthStart,
    WATER_REFLECTION_COVERAGE.skyDepthEnd,
    WATER_REFLECTION_COVERAGE.skyBlendCalm,
    WATER_REFLECTION_COVERAGE.skyBlendBreeze,
    WATER_REFLECTION_COVERAGE.objectBlendCalm,
    WATER_REFLECTION_COVERAGE.objectBlendBreeze,
    WATER_REFLECTION_COVERAGE.objectBrightnessBoost,
  ]) assert.ok(reflectionConstants.has(expected), `Reflexionsmischung enthält Coverage-Konstante ${expected}`);

  water.dispose();
  surface.map.dispose();
});

test("reflscatter=0 removes the reflection-only swell gain nodes as a clean diagnostic", async () => {
  const surface = await testSurface();
  const reflection = reflector(WATER_REFLECTION_PASS);
  const water = waterMaterial(surface, reflection, 10.03, undefined, 0);
  assert.ok(reflection.uvNode);
  const constants = shaderScalarConstants(reflection.uvNode);
  assert.equal(constants.has(WATER_REFLECTION_SWELL_SCATTER.swellGainCalm), false, "ruhiger Swell-Gain bleibt unverbunden");
  assert.equal(constants.has(WATER_REFLECTION_SWELL_SCATTER.swellGainBreeze), false, "Brisen-Swell-Gain bleibt unverbunden");
  const normalConstants = shaderScalarConstants(water.normalNode);
  assert.equal(normalConstants.has(WATER_REFLECTION_SWELL_SCATTER.farSwellFadeStartM), false, "diagnostischer Aus-Zustand stellt den alten Fern-Swell-Fade wieder her");
  assert.equal(normalConstants.has(WATER_REFLECTION_SWELL_SCATTER.farSwellFadeEndM), false, "keine erweiterte 620-m-Swell-Reichweite im Aus-Zustand");
  water.dispose();
  surface.map.dispose();
});

test("depth tint ramps from luminous shallow turquoise to a cooler, darker blue body", async () => {
  const { Color, SRGBColorSpace } = await import("three/webgpu");
  const hsl = (hex: string) => new Color(hex).getHSL({ h: 0, s: 0, l: 0 }, SRGBColorSpace);
  const shallow = hsl(WATER_DEPTH_TINT.shallowHex), mid = hsl(WATER_DEPTH_TINT.midHex), deep = hsl(WATER_DEPTH_TINT.deepHex);
  assert.ok(shallow.l > mid.l && mid.l > deep.l, "Helligkeit nimmt mit der Tiefe ab");
  assert.ok(deep.h > shallow.h, "Tiefe kippt von Türkis Richtung Blau");
  assert.ok(shallow.s < 0.45, "kein karibisches Neon");
  const [m0, d0] = waterDepthTintWeights(0.1);
  const [m1] = waterDepthTintWeights(1.0);
  const [m4, d4] = waterDepthTintWeights(4.0);
  assert.ok(m0 < 0.1 && d0 === 0, "Flachwasser bleibt türkis");
  assert.ok(m1 > m0 && m1 < 1, "Schelf geht kontinuierlich in Petrol über");
  assert.ok(m4 === 1 && d4 > 0.8, "tiefer See erreicht den blauen Körper");
});

test("hero shoal contact shelf replaces the 4-6 m terrain depth near the island waterline", () => {
  // Island (strength 1.0) over 4.6 m terrain: tread zone becomes clear shallows, then rejoins terrain depth.
  const atContour = waterContactShelfDepth(4.6, 0.2, 1.0);
  const onTread = waterContactShelfDepth(4.6, 4.0, 1.0);
  const beyond = waterContactShelfDepth(4.6, WATER_CONTACT_SHELF.fadeEndM, 1.0);
  assert.ok(atContour < 0.2, `Kontaktlinie flach (${atContour})`);
  assert.ok(onTread > atContour && onTread < 1.2, `Terrasse bleibt Flachwasser (${onTread})`);
  assert.equal(beyond, 4.6, "ausserhalb des Schelfs gilt wieder die Terrain-Tiefe");
  // Weak contacts (bridge 0.68, gate 0.72) and absent contacts keep the terrain depth.
  assert.equal(waterContactShelfDepth(4.6, 1.0, 0.68), 4.6);
  assert.equal(waterContactShelfDepth(4.6, 1.0, 0), 4.6);
  // Never deeper than the terrain.
  assert.equal(waterContactShelfDepth(0.05, 3.0, 1.0), 0.05);
});

test("sun specular has a broad path lobe plus tight sparkles and a steeper Fresnel ceiling", async () => {
  assert.ok(WATER_SPECULAR.sparklePower > WATER_SPECULAR.pathPower * 4, "Glitzer deutlich enger als der Sonnenpfad");
  assert.ok(WATER_SPECULAR.pathGain < WATER_SPECULAR.sparkleGain / 4, "breiter Pfad bleibt gedämpft (kein Bloom-Teppich)");
  assert.ok(WATER_SPECULAR.reflMax > 0.46 && WATER_SPECULAR.reflMax <= 0.7, "Grazing-Spiegel stärker als vorher, aber begrenzt");
  assert.ok(WATER_SPECULAR.fresnelGainCalm > WATER_SPECULAR.fresnelGainBreeze);
  assert.ok(WATER_SPECULAR.rippleA1 <= 0.06 && WATER_SPECULAR.rippleA2 <= 0.045, "Kleinwellen bleiben unterhalb der Kachel-Sichtbarkeit");
  const surface = await testSurface();
  const water = waterMaterial(surface, undefined, 10.03);
  const constants = shaderScalarConstants(water.emissiveNode);
  for (const expected of [WATER_SPECULAR.sparklePower, WATER_SPECULAR.pathPower, WATER_SPECULAR.pathGain, WATER_SPECULAR.reflMax]) {
    assert.ok(constants.has(expected), `Emissive-Graph enthält ${expected}`);
  }
  water.dispose();
  surface.map.dispose();
});

test("waterline foam line is thin, broken, pixel-aware and the contact foam band is narrowed", async () => {
  assert.ok(WATER_FOAM_LINE.contactBandM <= 2.0, "Kontakt-Schaum kein 4 m breiter Milchring mehr");
  assert.ok(WATER_FOAM_LINE.minDepthM < WATER_FOAM_LINE.maxDepthM && WATER_FOAM_LINE.maxDepthM <= 0.6);
  assert.ok(WATER_FOAM_LINE.breakupLow > 0 && WATER_FOAM_LINE.gapLow > 0, "Linie bricht wirklich auf (echte Nullbereiche)");
  assert.ok(WATER_FOAM_LINE.farFloor < 0.5, "Luftbild: Linie gedämpft, keine Vektor-Kontur");
  assert.ok(WATER_FOAM_LINE.lakeStrength <= WATER_SHORE_TUNING.foamMax + 0.1);
  const surface = await testSurface();
  const water = waterMaterial(surface, undefined, 10.03);
  const constants = shaderScalarConstants(water.colorNode);
  for (const expected of [WATER_FOAM_LINE.pixelWidth, WATER_FOAM_LINE.swashHz, WATER_FOAM_LINE.breakupHigh]) {
    assert.ok(constants.has(expected), `Farb-Graph enthält Schaumlinien-Konstante ${expected}`);
  }
  water.dispose();
  surface.map.dispose();
});

test("water softens received shadows: lifted umbra and wave-displaced shadow lookup", async () => {
  assert.equal(waterReceivedShadow(1), 1);
  assert.equal(waterReceivedShadow(0), WATER_SHADOW.floor);
  assert.ok(WATER_SHADOW.floor >= 0.4 && WATER_SHADOW.floor <= 0.7, "Schatten bleibt lesbar, aber nicht hart schwarz");
  assert.ok(WATER_SHADOW.waveOffsetM > 0 && WATER_SHADOW.waveOffsetM <= 8, "Wellen-Versatz bleibt im Dezimeterbereich (normalXZ ~0.05)");
  const surface = await testSurface();
  const water = waterMaterial(surface, undefined, 10.03);
  assert.ok(water.receivedShadowNode, "receivedShadowNode gesetzt");
  assert.ok(water.receivedShadowPositionNode, "receivedShadowPositionNode gesetzt");
  water.dispose();
  surface.map.dispose();
});

test("distant reflection diffusion has a narrow QA experiment without changing production defaults", () => {
  const source = readFileSync(new URL("../src/water.ts", import.meta.url), "utf8");
  assert.match(source, /refldiffuse/);
  assert.match(source, /reflectionDistanceFloor = qaParams\?\.has\("refldiffuse"\) \? 0\.52 : WATER_REFLECTION_DISTORTION\.distanceFloor/);
  assert.equal(WATER_REFLECTION_DISTORTION.distanceFloor, 0.24);
  assert.equal(WATER_REFLECTION_DISTORTION.steepViewFloor, 0.58);
});

test("shallow optical-depth breakup is organic, depth windowed and A/B disabled by construction", () => {
  assert.equal(waterDepthBreakupOffset(0, 0.8, 1), 0, "exact waterline stays unchanged");
  const shallow = waterDepthBreakupOffset(0.5, 1, 1);
  const deep = waterDepthBreakupOffset(4, 1, 1);
  assert.ok(Math.abs(shallow) > 0.03, `visible shelf variation: ${shallow}`);
  assert.equal(deep, 0, "deep water remains spatially calm");
  assert.notEqual(waterDepthBreakupOffset(0.5, 0.2, -1), shallow, "cluster/ripple signs modulate both ways");
  for (const depth of [0.05, 0.2, 0.8, 1.6, 3.2]) {
    assert.ok(Math.abs(waterDepthBreakupOffset(depth, 1, 1)) <= WATER_DEPTH_BREAKUP.clusterAmountM / 2 + WATER_DEPTH_BREAKUP.rippleAmountM + 1e-9);
  }
});

test("steep-view reflection floor and adaptive reflection prefilter are bounded CPU mirrors", () => {
  assert.equal(waterReflectionFloorScale(0), 1);
  assert.equal(waterReflectionFloorScale(WATER_REFLECTION_FLOOR.steepViewEnd), WATER_REFLECTION_FLOOR.steepViewScale);
  assert.ok(waterReflectionFloorScale(0.35) < 1 && waterReflectionFloorScale(0.35) > WATER_REFLECTION_FLOOR.steepViewScale);
  assert.ok(WATER_REFLECTION_FLOOR.steepViewScale > 0.2 && WATER_REFLECTION_FLOOR.steepViewScale < 0.6);

  assert.equal(waterReflectionPrefilterRadius(20, 0.1), WATER_REFLECTION_PREFILTER.texelOffset);
  const aerial = waterReflectionPrefilterRadius(500, 0.8);
  assert.ok(aerial > WATER_REFLECTION_PREFILTER.texelOffset * 1.3, `aerial target gets additional filtering: ${aerial}`);
  assert.ok(aerial < 1.0, "adaptive radius remains under one reflected texel");
  assert.ok(waterReflectionPrefilterRadius(500, 0.1) < aerial, "steepness gates the wider aerial filter");
});
