// Focused live QA for the Transporter VFX: boards the aircraft, captures takeoff/boost/landing
// moments and verifies the numeric window.__vr.player.vfxStats() contract alongside visible screenshots.
//   node tools/qa/aircraft-vfx-qa.mjs [--run <name>] [--quality high] [--extra "a=1&b=2"] [--timeout <s>]
// Exit codes: 0 all checks passed, 1 error/check failed, 3 invalid backend.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  ensureServer,
  launchChrome,
  openApp,
  parseArgs,
  parseExtraQuery,
  runDir,
  timestamp,
  validateBackend,
} from "./lib.mjs";

const args = parseArgs(process.argv.slice(2), { run: "value", quality: "value", extra: "value", timeout: "value", orbit: "flag" });
const quality = args.quality ?? "high";
const run = args.run ?? `aircraft-vfx-${timestamp()}`;
const timeout = Number(args.timeout ?? 240) * 1000;
const outDir = runDir(run);
const checks = [];

function check(name, ok, detail = "") {
  checks.push({ name, ok, detail });
  if (ok) console.log(`PASS ${name}${detail ? ` (${detail})` : ""}`);
  else console.error(`FAIL ${name}: ${detail}`);
}

function mean(values) {
  return values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0;
}

console.log(`Transporter-VFX-QA ${run} (${quality}) → ${outDir}`);
const server = await ensureServer();
const { browser, context } = await launchChrome();
const report = {
  run,
  created: new Date().toISOString(),
  quality,
  extra: args.extra ?? "",
  backend: null,
  adapter: null,
  checks,
  samples: {},
  flightPerf: null,
  errors: [],
};

let exitCode = 0;
try {
  const resources = [];
  context.on("response", (response) => {
    if (response.ok() && response.url().endsWith("/player/flight-fx.glb")) resources.push(new URL(response.url()).pathname);
  });
  const { page, errors } = await openApp(
    context,
    { ...parseExtraQuery(args.extra ?? ""), quality, hud: 0, player: 1 },
    { ready: false, timeout, label: "aircraft-vfx-qa" },
  );
  const stats0 = await page.evaluate(() => window.__vr.stats());
  const backendCheck = validateBackend(stats0, false);
  report.backend = stats0.backend;
  report.adapter = stats0.adapter;
  check("WebGPU AMD backend", backendCheck.valid, backendCheck.valid ? backendCheck.label : backendCheck.reason);
  if (!backendCheck.valid) throw Object.assign(new Error(backendCheck.reason), { invalid: true });

  await page.waitForFunction(
    () => window.__vr?.player?.ready === true && window.__vr.stats().terrain.complete && window.__vr.stats().load?.stage2Complete !== undefined,
    null,
    { timeout, polling: 250 },
  );
  await page.waitForTimeout(1200);

  const sampleVfx = async (label) => {
    const sample = await page.evaluate(() => ({
      aircraft: window.__vr.player.state().aircraft,
      vfx: window.__vr.player.vfxStats?.() ?? null,
    }));
    report.samples[label] = sample;
    return sample;
  };
  const shot = async (name) => page.screenshot({ path: join(outDir, `${name}.png`) });
  const keys = (...codes) => page.evaluate((k) => window.__vr.player.setKeys(k), codes);
  const turnView = async (x, y) => {
    if (!args.orbit) return;
    await page.evaluate(([dx, dy]) => document.querySelector("canvas").dispatchEvent(
      new MouseEvent("mousemove", { bubbles: true, movementX: dx, movementY: dy }),
    ), [x, y]);
  };
  const waitState = (state) => page.waitForFunction((s) => window.__vr.player.state().aircraft.state === s, state, { timeout: 15_000 });

  const hasVfxProbe = await page.evaluate(() => typeof window.__vr.player.vfxStats === "function");
  check("vfxStats probe exists", hasVfxProbe);
  if (!hasVfxProbe) throw new Error("window.__vr.player.vfxStats fehlt — Integration unvollständig");

  // Board the aircraft and establish the idle/ground baseline.
  await page.evaluate(() => {
    const a = window.__vr.player.state().aircraft.position;
    window.__vr.player.teleport(a[0] - 5.0, a[2] - 1.0, -1.2, 0);
  });
  await page.waitForTimeout(200);
  await page.keyboard.press("e");
  check("entered aircraft", await page.evaluate(() => window.__vr.player.state().inAircraft));
  if (args.orbit) {
    await page.mouse.move(760, 435);
    await page.mouse.down({ button: "right" });
    await turnView(178, 32);
  }
  await page.waitForTimeout(1300);
  const idle = await sampleVfx("01_grounded_idle");
  check("grounded idle VFX restrained", idle.vfx && idle.vfx.thrusterIntensity < 0.35, JSON.stringify(idle.vfx));
  check("grounded idle emits no dust", idle.vfx && idle.vfx.activeDust === 0 && idle.vfx.dustIntensity < 0.05, `dust=${idle.vfx?.activeDust}/${idle.vfx?.dustIntensity?.toFixed(3)}`);
  report.resources = resources;
  check("Blender plasma and downwash plates loaded", resources.includes("/player/flight-fx.glb"), JSON.stringify(resources));
  await shot("01_grounded_idle");

  // Takeoff: flame and low-altitude downwash/dust must be visible while the aircraft is still in the dust zone.
  await page.keyboard.press("Space");
  check("short Space triggers takeoff", await page.evaluate(() => window.__vr.player.state().aircraft.state === "takingOff"));
  await page.waitForTimeout(1150);
  const takeoff = await sampleVfx("02_takeoff_downwash");
  check(
    "takeoff thruster active",
    takeoff.vfx && takeoff.vfx.thrusterIntensity > 0.35,
    `thruster=${takeoff.vfx?.thrusterIntensity?.toFixed(2)}`,
  );
  check(
    "takeoff downwash dust active",
    takeoff.vfx && (takeoff.vfx.activeDust > 0 || takeoff.vfx.dustIntensity > 0.12),
    `dust=${takeoff.vfx?.activeDust}/${takeoff.vfx?.dustIntensity?.toFixed(2)}`,
  );
  check("takeoff burst counted exactly once", takeoff.vfx && takeoff.vfx.takeoffBursts === 1, `bursts=${takeoff.vfx?.takeoffBursts}`);
  await shot("02_takeoff_downwash");

  await waitState("flying");
  await turnView(-343, -60);
  await page.waitForTimeout(250);
  const hover = await sampleVfx("02b_hover");
  check("vertical hover, no forward drift", hover.aircraft.speed < 0.05 && hover.vfx?.portDown > 0.93 && hover.vfx.starboardDown > 0.93);
  await shot("02b_hover");
  await keys("KeyW");
  await page.waitForTimeout(675);
  await shot("02b_vector");
  await turnView(-149, 45);
  await page.waitForTimeout(1050);
  const cruise = await sampleVfx("02c_cruise");
  check("both nozzles vector aft", cruise.vfx && Math.abs(cruise.vfx.portDown) < 0.4 && Math.abs(cruise.vfx.starboardDown) < 0.4);
  await shot("02c_cruise");
  await keys("KeyW", "ShiftLeft");
  await turnView(125, -24);
  await page.waitForTimeout(1560);
  const straight = await sampleVfx("02d_boost");
  check("boost extends the jets and leaves two trails", straight.vfx?.activeTrail === 2 && straight.vfx.jetLength > cruise.vfx.jetLength * 1.25);
  await shot("02d_boost");

  // Boosted, banked flight: trail/smoke emission plus a short real-frame performance sample.
  await turnView(328, 42);
  await keys("KeyW", "ShiftLeft", "KeyA", "Space");
  const perfRecords = await page.evaluate(() => new Promise((resolve) => {
    const out = [];
    const t0 = performance.now();
    window.__vr.drive((now, last) => {
      if (last && now - t0 > 350) out.push({ frameMs: last.frameMs, cpuMs: last.cpuMs, triangles: last.triangles, drawCalls: last.drawCalls });
      if (now - t0 > 3600) {
        window.__vr.drive(null);
        resolve(out);
      }
    });
  }));
  const boost = await sampleVfx("03_boost_flight");
  check("boost reaches aircraft speed", boost.aircraft.speed > 40, `speed=${boost.aircraft.speed.toFixed(1)}m/s`);
  check(
    "boost flame strong",
    boost.vfx && boost.vfx.thrusterIntensity > 0.55,
    `thruster=${boost.vfx?.thrusterIntensity?.toFixed(2)}`,
  );
  check(
    "flight smoke/trail active",
    boost.vfx && (boost.vfx.activeSmoke > 0 || boost.vfx.activeTrail > 0 || boost.vfx.trailIntensity > 0.15),
    `smoke=${boost.vfx?.activeSmoke} trail=${boost.vfx?.activeTrail}/${boost.vfx?.trailIntensity?.toFixed(2)}`,
  );
  await shot("03_boost_flight");
  check("bank and climb", boost.aircraft.roll > 0.35 && boost.aircraft.verticalSpeed > 12);
  await keys("KeyS");
  await page.waitForTimeout(870);
  await shot("03b_braking");
  await keys();

  const times = perfRecords.map((r) => r.frameMs).sort((a, b) => a - b);
  const worst1 = times.slice(-Math.max(1, Math.ceil(times.length * 0.01)));
  report.flightPerf = {
    frames: perfRecords.length,
    fpsMean: Math.round((1000 / mean(times)) * 100) / 100,
    fps1Low: Math.round((1000 / mean(worst1)) * 100) / 100,
    longestFrameMs: Math.round((times.at(-1) ?? 0) * 100) / 100,
    drawCallsMax: Math.max(0, ...perfRecords.map((r) => r.drawCalls)),
    trianglesMax: Math.max(0, ...perfRecords.map((r) => r.triangles)),
  };
  check(
    "short VFX flight perf remains smooth",
    report.flightPerf.fpsMean >= 55 && report.flightPerf.longestFrameMs < 50,
    JSON.stringify(report.flightPerf),
  );

  // Spiegelsee has a known water plane at 180 m. Descend onto it and attempt a normal landing.
  if (args.orbit) await page.mouse.up({ button: "right" });
  await page.evaluate(() => window.__vr.player.teleportAircraft(742, 187, 1770, -0.5));
  if (args.orbit) await page.mouse.down({ button: "right" });
  await turnView(-188, 40);
  await page.waitForTimeout(1100);
  await keys("KeyC");
  await page.waitForTimeout(1650);
  await keys();
  const lake = await sampleVfx("03c_lake");
  const lakeLanding = await page.evaluate(() => window.__vr.player.startLanding());
  check("water clearance and landing veto", !lakeLanding && lake.aircraft.state === "flying" && lake.aircraft.position[1] > 180.9
    && Math.abs(lake.aircraft.position[1] - lake.aircraft.agl - 180) < 0.05, `y=${lake.aircraft.position[1].toFixed(2)} agl=${lake.aircraft.agl?.toFixed(2)}`);
  check("spray only over lake", lake.vfx.activeDust === 0 && lake.vfx.activeSpray > 0,
    `spray=${lake.vfx.activeSpray} dust=${lake.vfx.activeDust}`);
  await shot("03c_lake");
  if (args.orbit) await page.mouse.up({ button: "right" });

  // Move to the known dry flat Statue Valley landing site used by player-flight QA.
  await page.evaluate(() => {
    window.__vr.player.teleportAircraft(-2285, 290, 3175, -2.85);
  });
  await page.waitForFunction(() => {
    const s = window.__vr.player.state();
    return s.aircraft.agl !== null && window.__vr.stats().terrain.pending === 0;
  }, null, { timeout });
  if (args.orbit) await page.mouse.down({ button: "right" });
  await turnView(264, 37);
  await page.waitForTimeout(400);
  const landOk = await page.evaluate(() => window.__vr.player.startLanding(false));
  check("landing accepted at dry flat site", landOk === true, JSON.stringify(await page.evaluate(() => window.__vr.player.state().aircraft)));
  await page.waitForTimeout(2240);
  const landing = await sampleVfx("04_landing_downwash");
  check(
    "landing downwash dust active",
    landing.vfx && (landing.vfx.activeDust > 0 || landing.vfx.dustIntensity > 0.10),
    `dust=${landing.vfx?.activeDust}/${landing.vfx?.dustIntensity?.toFixed(2)}`,
  );
  await shot("04_landing_downwash");
  await page.waitForFunction(() => window.__vr.player.vfxStats().landingBursts > 0, null, { timeout: 5000 });
  await page.waitForTimeout(160);
  await shot("04b_contact");

  await page.waitForFunction(() => window.__vr.player.state().aircraft.state === "grounded", null, { timeout: 8000 });
  await page.waitForTimeout(450);
  const landed = await sampleVfx("05_landed_settling");
  check("landing burst counted exactly once", landed.vfx && landed.vfx.landingBursts === 1, `bursts=${landed.vfx?.landingBursts}`);
  check("landed state reached", landed.aircraft.state === "grounded" && (landed.aircraft.agl ?? 99) < 0.9, `agl=${landed.aircraft.agl?.toFixed(2)}`);
  await shot("05_landed_settling");

  await page.waitForTimeout(2300);
  const settled = await sampleVfx("06_settled");
  check(
    "VFX settles instead of hard persistent emission",
    settled.vfx && settled.vfx.thrusterIntensity <= Math.max(0.35, (landed.vfx?.thrusterIntensity ?? 1) * 0.75),
    `thruster ${landed.vfx?.thrusterIntensity?.toFixed(2)}→${settled.vfx?.thrusterIntensity?.toFixed(2)}`,
  );
  check(
    "settled dust emission stops",
    settled.vfx && settled.vfx.activeDust <= 2 && settled.vfx.dustIntensity < 0.05,
    `dust=${settled.vfx?.activeDust}/${settled.vfx?.dustIntensity?.toFixed(3)}`,
  );
  await shot("06_settled");

  if (args.orbit) await page.mouse.up({ button: "right" });
  await page.keyboard.press("e");
  check("exit after landing", await page.evaluate(() => !window.__vr.player.state().inAircraft));
  await page.waitForTimeout(600);
  await page.keyboard.press("e");
  check("re-board", await page.evaluate(() => window.__vr.player.state().inAircraft));
  await page.setViewportSize({ width: 660, height: 920 });
  await page.keyboard.press("Space");
  await waitState("flying");
  await shot("07_narrow_hover");
  await keys("Space");
  await page.waitForFunction(() => window.__vr.player.state().aircraft.agl >= 27);
  await keys("KeyC");
  await page.waitForFunction(() => window.__vr.player.state().aircraft.verticalSpeed < -12);
  const approach = await page.evaluate(() => new Promise((resolve) => {
    const vr = window.__vr;
    let last = Infinity, maxRise = 0, low = Infinity;
    const start = performance.now();
    vr.drive((now) => {
      const a = vr.player.state().aircraft;
      low = Math.min(low, a.agl);
      maxRise = Math.max(maxRise, a.position[1] - last);
      last = a.position[1];
      if (a.state === "landing") vr.player.setKeys(["KeyW", "Space"]);
      if (a.state === "grounded" || now - start > 9500) {
        vr.drive(null);
        resolve({ maxRise, low, state: a.state });
      }
    });
  }));
  await page.waitForTimeout(600);
  const second = await sampleVfx("08_repeat");
  check("manual descent flares without rebound", approach.maxRise < 0.01 && approach.low >= -0.01 && approach.state === "grounded", JSON.stringify(approach));
  check("held controls cannot relaunch", second.aircraft.state === "grounded" && second.vfx.takeoffBursts === 2 && second.vfx.landingBursts === 2);
  await keys();
  await shot("08_narrow_landed");
  await page.close();

  // Kill-switch contract: the same app boot with ?noaircraftvfx=1 must expose
  // the probe but return null instead of a half-initialised system.
  const disabledOpen = await openApp(
    context,
    { ...parseExtraQuery(args.extra ?? ""), quality, hud: 0, player: 1, noaircraftvfx: 1 },
    { ready: false, timeout, label: "aircraft-vfx-disabled" },
  );
  await disabledOpen.page.waitForFunction(() => window.__vr?.player?.ready === true, null, { timeout, polling: 250 });
  report.disabledVfxStats = await disabledOpen.page.evaluate(() => window.__vr.player.vfxStats?.() ?? null);
  check("noaircraftvfx disables vfxStats payload", report.disabledVfxStats === null, JSON.stringify(report.disabledVfxStats));
  errors.push(...disabledOpen.errors.map((entry) => `noaircraftvfx: ${entry}`));
  await disabledOpen.page.close();

  report.errors = errors;
  check("no browser console/page errors", errors.length === 0, errors.slice(0, 4).join(" | "));
} catch (error) {
  exitCode = error?.invalid ? 3 : 1;
  report.errors.push(String(error?.message ?? error));
  console.error("QA error:", error?.message ?? error);
} finally {
  writeFileSync(join(outDir, "aircraft-vfx-qa.json"), JSON.stringify(report, null, 2) + "\n");
  await browser.close();
  await server.stop();
}

const allPassed = exitCode === 0 && checks.length > 0 && checks.every((c) => c.ok);
if (!allPassed && exitCode === 0) exitCode = 1;
console.log(allPassed ? "ALL AIRCRAFT VFX QA CHECKS PASSED" : "SOME AIRCRAFT VFX QA CHECKS FAILED");
process.exit(exitCode);
