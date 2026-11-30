import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { ACESFilmicToneMapping, AgXToneMapping, EquirectangularReflectionMapping, HemisphereLight, NeutralToneMapping, Scene } from "three/webgpu";

const hooks = registerHooks({
  load(url, context, nextLoad) {
    if (!url.endsWith(".json?raw")) return nextLoad(url, context);
    const raw = readFileSync(new URL(url.replace(/\?raw$/, "")), "utf8");
    return { format: "module", shortCircuit: true, source: `export default ${JSON.stringify(raw)};` };
  },
});
const {
  AERIAL_PERSPECTIVE, DEFAULT_ATMOSPHERE_TUNING, DEFAULT_SHADOWS, ENVIRONMENT_INTENSITY,
  HEMISPHERE_INTENSITY, SUN_INTENSITY, aerialFogCap, aerialFogFactor, integratedHeightFactor,
  midpointHeightFactor, setupAtmosphere, sunDirection, sunForwardPhase, totalAerialFogFactor,
  valleyMistFactor,
} = await import("../src/atmosphere.ts");
const { BLOOM_SETTINGS, DEFAULT_EXPOSURE, GODRAY_SETTINGS, resolvePostConfig, resolveToneMapping } = await import("../src/post-processing.ts");
const { QUALITY } = await import("../src/quality.ts");
hooks.deregister();

test("coloured ambient: cool sky fill above, warm ground bounce below, warm lower sun", () => {
  const scene = new Scene();
  const { sun } = setupAtmosphere(scene);
  const fills = scene.children.filter((light): light is HemisphereLight => light instanceof HemisphereLight);
  assert.equal(fills.length, 1);
  const fill = fills[0];
  assert.ok(fill.color.b > fill.color.r, "sky fill should be cool");
  assert.ok(fill.groundColor.r > fill.groundColor.b * 1.1, "ground bounce should be warm");
  assert.ok(sun.color.r > sun.color.b * 1.15, "sun should be golden");
  const elevation = Math.asin(sunDirection.y) * 180 / Math.PI;
  assert.ok(elevation > 28 && elevation < 34, `sun elevation ${elevation}`);
  // Azimuth stays on the G2 backlight bookmark (yaw 0.735 rad).
  assert.ok(Math.abs(Math.atan2(-sunDirection.x, -sunDirection.z) - 0.735) < 0.01);
  assert.ok(fill.color.b > 0.4);
  assert.ok(fill.intensity > 0 && fill.intensity <= 0.6);
  assert.equal(fill.intensity, HEMISPHERE_INTENSITY);
  assert.equal(DEFAULT_SHADOWS.shadowCascades, 4);
  assert.equal(sun.intensity, SUN_INTENSITY);
  assert.ok(sun.intensity >= 4.5);
  assert.ok(scene.environment);
  assert.equal(scene.environment.mapping, EquirectangularReflectionMapping);
  assert.equal(scene.environmentIntensity, ENVIRONMENT_INTENSITY);
  assert.ok(scene.environmentIntensity > 0 && scene.environmentIntensity <= 0.85);
});

test("atmosphere tuning scales direct sun and coloured fill independently for QA ablations", () => {
  const scene = new Scene();
  const { sun } = setupAtmosphere(scene, DEFAULT_SHADOWS, { sunScale: 1.2, fillScale: 0.8 });
  const fill = scene.children.find((light): light is HemisphereLight => light instanceof HemisphereLight)!;
  assert.ok(Math.abs(sun.intensity - SUN_INTENSITY * 1.2) < 1e-9);
  assert.ok(Math.abs(fill.intensity - HEMISPHERE_INTENSITY * 0.8) < 1e-9);
  assert.ok(Math.abs(scene.environmentIntensity - ENVIRONMENT_INTENSITY * 0.8) < 1e-9);
  assert.deepEqual(DEFAULT_ATMOSPHERE_TUNING, {
    integratedHeight: true,
    aerialScale: 1,
    valleyMistScale: 1,
    sunForwardScale: 1,
    hazeSeparation: 1,
    sunScale: 1,
    fillScale: 1,
  });
});

test("post-processing tiers and URL switches resolve deterministically", () => {
  const q = (s: string) => new URLSearchParams(s);
  assert.equal(resolvePostConfig(QUALITY.low, q("")).enabled, false);
  const med = resolvePostConfig(QUALITY.medium, q(""));
  assert.equal(med.enabled, true);
  assert.equal(med.ao, false);
  assert.equal(med.bloom, true);
  assert.equal(med.godrays, false);
  assert.equal(med.grade, true);
  assert.equal(med.vignette, true);

  const high = resolvePostConfig(QUALITY.high, q(""));
  assert.equal(high.enabled, true);
  assert.equal(high.ao, true);
  assert.equal(high.aoResolutionScale, 0.5);
  assert.equal(high.bloom, true);
  assert.equal(high.godrays, true);
  assert.equal(high.grade, true);
  assert.equal(high.vignette, true);

  const ultra = resolvePostConfig(QUALITY.ultra, q(""));
  assert.equal(ultra.aoResolutionScale, 0.75);
  assert.equal(high.bloomStrength, BLOOM_SETTINGS.strength);
  assert.equal(high.bloomRadius, BLOOM_SETTINGS.radius);
  assert.equal(high.bloomThreshold, BLOOM_SETTINGS.threshold);
  assert.equal(high.godrayStrength, GODRAY_SETTINGS.strength);
  assert.equal(high.godrayExtent, GODRAY_SETTINGS.radialExtent);
  assert.equal(high.godrayLength, GODRAY_SETTINGS.rayLength);
  const tunedPost = resolvePostConfig(QUALITY.high, q("bloomstrength=0.34&bloomradius=0.45&bloomthreshold=1.05&godraystrength=0.8&godrayextent=0.66&godraylength=0.38"));
  assert.equal(tunedPost.bloomStrength, 0.34);
  assert.equal(tunedPost.bloomRadius, 0.45);
  assert.equal(tunedPost.bloomThreshold, 1.05);
  assert.equal(tunedPost.godrayStrength, 0.8);
  assert.equal(tunedPost.godrayExtent, 0.66);
  assert.equal(tunedPost.godrayLength, 0.38);
  for (const bad of ["bloomstrength=1.6", "bloomradius=-0.1", "bloomthreshold=2.1", "godraystrength=2.1", "godrayextent=0.19", "godraylength=1.01", "bloomstrength=abc"]) {
    assert.throws(() => resolvePostConfig(QUALITY.high, q(bad)), /bloom|godray/);
  }

  assert.equal(resolvePostConfig(QUALITY.high, q("post=0")).enabled, false);
  assert.equal(resolvePostConfig(QUALITY.high, q("ao=0&bloom=0&godrays=0&grade=0&vignette=0")).enabled, false);
  assert.equal(resolvePostConfig(QUALITY.high, q("ao=0")).ao, false);

  const tmDefault = resolveToneMapping(q(""));
  assert.equal(tmDefault.name, "aces");
  assert.equal(tmDefault.toneMapping, ACESFilmicToneMapping);
  assert.equal(tmDefault.exposure, DEFAULT_EXPOSURE);
  assert.equal(resolveToneMapping(q("tonemapping=neutral&exposure=1.15")).toneMapping, NeutralToneMapping);
  assert.equal(resolveToneMapping(q("tonemapping=AGX&exposure=1.05")).toneMapping, AgXToneMapping);
  assert.throws(() => resolveToneMapping(q("tonemapping=reinhard")), /tonemapping/);
  assert.throws(() => resolveToneMapping(q("exposure=0")), /exposure/);
});

test("aerial perspective keeps the foreground crisp and fades distant low terrain toward the sky", () => {
  // Walk-level foreground (gate/pillars within ~100 m) stays untouched.
  assert.equal(aerialFogFactor(60, 182, 182), 0);
  assert.equal(aerialFogFactor(AERIAL_PERSPECTIVE.startM, 200, 190), 0);
  // Midground gets a light veil, far ridges a clear lift toward the haze colour.
  const mid = aerialFogFactor(400, 210, 190);
  const ridge = aerialFogFactor(2000, 210, 450);
  const farHigh = aerialFogFactor(6000, 550, 700);
  const farLow = aerialFogFactor(6000, 550, 180);
  assert.ok(mid > 0.05 && mid < 0.2, `mid ${mid}`);
  assert.ok(ridge > 0.3 && ridge < 0.5, `ridge ${ridge}`);
  assert.ok(farHigh <= aerialFogCap(700) && farHigh > 0.42, `farHigh ${farHigh}`);
  assert.equal(farLow, AERIAL_PERSPECTIVE.maxFog);
  assert.ok(farLow > farHigh, "height-dependent ceiling must separate low haze from high ridges");
  // Height falloff: the same distance through a low valley is hazier than along high ground.
  assert.ok(aerialFogFactor(1500, 190, 185) > aerialFogFactor(1500, 700, 700));
  // Monotonic in distance for a fixed endpoint height.
  let previous = 0;
  for (let d = 0; d <= 8000; d += 250) {
    const value = aerialFogFactor(d, 300, 300);
    assert.ok(value >= previous);
    previous = value;
  }
});

test("integrated exponential height mirror matches its series expansion and remains A/B comparable", () => {
  // Horizontal rays are exactly the old exponential term; sloping high-to-low rays use the
  // convex exponential mean, which is always at least the midpoint value.
  assert.ok(Math.abs(integratedHeightFactor(700, 700) - midpointHeightFactor(700, 700)) < 1e-12);
  assert.ok(integratedHeightFactor(530, 180) > midpointHeightFactor(530, 180));
  const x = (0 - 350) * 0.5 / AERIAL_PERSPECTIVE.falloffM;
  const x2 = x * x;
  const expected = Math.exp(-(350 / 2) / AERIAL_PERSPECTIVE.falloffM) * (1 + x2 / 6 + x2 * x2 / 120);
  assert.ok(Math.abs(integratedHeightFactor(530, 180) - expected) < 1e-12);
  const integrated = aerialFogFactor(1500, 530, 180, { integratedHeight: true });
  const midpoint = aerialFogFactor(1500, 530, 180, { integratedHeight: false });
  assert.ok(integrated > midpoint, `integrated ${integrated} should exceed midpoint ${midpoint}`);
  assert.equal(aerialFogFactor(1500, 530, 180, { aerialScale: 0 }), 0);
  assert.ok(aerialFogCap(700) < aerialFogCap(180));
  assert.equal(aerialFogCap(700, 0), AERIAL_PERSPECTIVE.maxFog);
});

test("valley mist is a grazing low-layer effect and the combined CPU mirror respects the fog cap", () => {
  const horizontal = valleyMistFactor(2200, 180, -0.05);
  const h1Like = valleyMistFactor(2200, 180, -0.54);
  const steep = valleyMistFactor(2200, 180, -0.8);
  assert.ok(Math.abs(horizontal - AERIAL_PERSPECTIVE.valleyMist) < 1e-9, `horizontal ${horizontal}`);
  assert.ok(h1Like > 0 && h1Like < horizontal * 0.45, `H1-like ${h1Like}`);
  assert.equal(steep, 0);
  assert.equal(valleyMistFactor(2200, 230, 0), 0);
  const total = totalAerialFogFactor(3000, 530, 180, -0.54);
  assert.ok(total <= AERIAL_PERSPECTIVE.maxFog && total >= aerialFogFactor(3000, 530, 180), `total ${total}`);
});

test("sun-forward phase is normalised, broad forward-peaked and much weaker anti-sun", () => {
  assert.equal(sunForwardPhase(1), 1);
  assert.ok(sunForwardPhase(0.5) > 0.24 && sunForwardPhase(0.5) < 0.34);
  assert.ok(sunForwardPhase(0) > 0.1 && sunForwardPhase(0) < 0.17);
  assert.ok(sunForwardPhase(-1) > 0.025 && sunForwardPhase(-1) < 0.08);
  assert.ok(sunForwardPhase(1) / sunForwardPhase(-1) > 15);
});

test("scene fog is a custom aerial-perspective node", () => {
  const scene = new Scene();
  setupAtmosphere(scene);
  assert.ok(scene.fogNode);
  assert.ok(scene.backgroundNode);
});
