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
const { AERIAL_PERSPECTIVE, DEFAULT_SHADOWS, aerialFogFactor, setupAtmosphere, sunDirection } = await import("../src/atmosphere.ts");
const { DEFAULT_EXPOSURE, resolvePostConfig, resolveToneMapping } = await import("../src/post-processing.ts");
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
  assert.equal(DEFAULT_SHADOWS.shadowCascades, 4);
  assert.ok(sun.intensity >= 3.5);
  assert.ok(scene.environment);
  assert.equal(scene.environment.mapping, EquirectangularReflectionMapping);
  assert.ok(scene.environmentIntensity > 0 && scene.environmentIntensity <= 0.85);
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
  const far = aerialFogFactor(6000, 550, 700);
  assert.ok(mid > 0.05 && mid < 0.2, `mid ${mid}`);
  assert.ok(ridge > 0.3 && ridge < 0.56, `ridge ${ridge}`);
  assert.ok(far <= AERIAL_PERSPECTIVE.maxFog && far > 0.45, `far ${far}`);
  // Height falloff: the same distance through a low valley is hazier than along high ground.
  assert.ok(aerialFogFactor(1500, 190, 185) > aerialFogFactor(1500, 700, 700));
  // Monotonic in distance.
  let previous = 0;
  for (let d = 0; d <= 8000; d += 250) {
    const value = aerialFogFactor(d, 300, 300);
    assert.ok(value >= previous);
    previous = value;
  }
});

test("scene fog is a custom aerial-perspective node", () => {
  const scene = new Scene();
  setupAtmosphere(scene);
  assert.ok(scene.fogNode);
  assert.ok(scene.backgroundNode);
});
