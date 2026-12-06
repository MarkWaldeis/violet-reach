import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  ensureServer,
  launchChrome,
  openApp,
  runDir,
  validateBackend,
} from "./lib.mjs";

const outDir = runDir("player-flight-qa");
const checks = [];
function check(name, ok, detail = "") {
  checks.push({ name, ok, detail });
  if (!ok) console.error(`FAIL ${name}: ${detail}`);
  else console.log(`PASS ${name}${detail ? ` (${detail})` : ""}`);
}

console.log(`Live WebGPU Player & Flight QA → ${outDir}`);
const server = await ensureServer();
const { browser, context } = await launchChrome();
const report = { outDir, backend: null, adapter: null, checks, flightPerf: null, farFlightPerf: null, errors: [] };

let exitCode = 0;
try {
  const { page, errors } = await openApp(context, { quality: "high" }, { timeout: 180_000, label: "player-spawn" });
  const stats0 = await page.evaluate(() => window.__vr.stats());
  const backendCheck = validateBackend(stats0, false);
  report.backend = stats0.backend;
  report.adapter = stats0.adapter;
  check("WebGPU AMD backend", backendCheck.valid, backendCheck.valid ? backendCheck.label : backendCheck.reason);
  if (!backendCheck.valid) throw new Error(backendCheck.reason);

  await page.waitForFunction(() => window.__vr?.player?.ready === true, null, { timeout: 60_000 });
  // Let initial equip animation settle cleanly
  await page.waitForTimeout(1600);

  let pState = await page.evaluate(() => window.__vr.player.state());
  check("spawned on foot with rifle", !pState.inAircraft && pState.player?.weaponVisible === true, `ammo=${pState.player?.ammo}`);
  const spawnDist = Math.hypot(
    pState.player.position[0] - pState.aircraft.position[0],
    pState.player.position[2] - pState.aircraft.position[2],
  );
  check("transporter visible near spawn", spawnDist > 6 && spawnDist < 22 && pState.aircraft.state === "grounded", `dist=${spawnDist.toFixed(1)}m`);
  await page.screenshot({ path: join(outDir, "01_spawn.png") });

  // Unarmed toggle + brief walk to show unarmed hands swinging
  await page.evaluate(() => window.__vr.player.setUnarmed(true));
  await page.waitForTimeout(850);
  await page.evaluate(() => window.__vr.player.setKeys(["KeyW"]));
  await page.waitForTimeout(350);
  pState = await page.evaluate(() => window.__vr.player.state());
  check("unarmed hands mode hides weapon", pState.player.unarmedMode === true && pState.player.weaponVisible === false);
  await page.screenshot({ path: join(outDir, "02_unarmed.png") });
  await page.evaluate(() => window.__vr.player.setKeys([]));

  // Re-equip & fire (reset spawn pose first so we face the Transporter)
  await page.evaluate(() => {
    window.__vr.player.teleport(432, 1518, -1.66, -0.02);
    window.__vr.player.setUnarmed(false);
  });
  await page.waitForTimeout(1500);
  const fired = await page.evaluate(() => window.__vr.player.fire());
  await page.waitForTimeout(80);
  await page.screenshot({ path: join(outDir, "03_fire.png") });
  pState = await page.evaluate(() => window.__vr.player.state());
  check("pulse rifle fires and consumes ammo", fired === true && pState.player.ammo === 23, `ammo=${pState.player.ammo}`);

  const reloaded = await page.evaluate(() => window.__vr.player.reload());
  check("reload starts", reloaded === true);

  // Walk close to aircraft and enter
  await page.evaluate(() => {
    const a = window.__vr.player.state().aircraft.position;
    window.__vr.player.teleport(a[0] - 5.0, a[2] - 1.0, -1.2, 0);
  });
  await page.waitForTimeout(150);
  const promptText = await page.locator("#interact-prompt").textContent();
  check("interact prompt shown near aircraft", /Transporter/i.test(promptText ?? ""), promptText ?? "");
  const entered = await page.evaluate(() => window.__vr.player.enterAircraft());
  check("entered aircraft", entered === true);
  await page.waitForTimeout(1200);
  pState = await page.evaluate(() => window.__vr.player.state());
  check("camera blended to third-person", pState.inAircraft === true && pState.cameraBlend > 0.85, `blend=${pState.cameraBlend.toFixed(2)}`);
  await page.screenshot({ path: join(outDir, "04_entered.png") });

  // Takeoff
  const takeoffOk = await page.evaluate(() => window.__vr.player.startTakeoff());
  check("takeoff starts", takeoffOk === true);
  await page.waitForTimeout(1600);
  await page.screenshot({ path: join(outDir, "05_takeoff.png") });
  await page.waitForTimeout(2100);
  pState = await page.evaluate(() => window.__vr.player.state());
  check("flight state active after takeoff", pState.aircraft.state === "flying" && (pState.aircraft.agl ?? 0) > 4, `agl=${pState.aircraft.agl?.toFixed(1)}m`);

  // Measure active boosted & banked flight performance over 4 seconds
  await page.evaluate(() => {
    window.__vr.player.setKeys(["KeyW", "ShiftLeft", "KeyA"]);
  });
  const perfRecords = await page.evaluate(() => new Promise((resolve) => {
    const out = [];
    const t0 = performance.now();
    window.__vr.drive((now, last) => {
      if (last && now - t0 > 350) out.push({ frameMs: last.frameMs, cpuMs: last.cpuMs, triangles: last.triangles, drawCalls: last.drawCalls });
      if (now - t0 > 4000) {
        window.__vr.drive(null);
        resolve(out);
      }
    });
  }));
  await page.screenshot({ path: join(outDir, "06_flight_bank.png") });
  await page.evaluate(() => window.__vr.player.setKeys([]));

  pState = await page.evaluate(() => window.__vr.player.state());
  const times = perfRecords.map((r) => r.frameMs).sort((a, b) => a - b);
  const meanMs = times.reduce((a, b) => a + b, 0) / Math.max(1, times.length);
  const worst1 = times.slice(-Math.max(1, Math.ceil(times.length * 0.01)));
  const perfSummary = {
    frames: perfRecords.length,
    fpsMean: Math.round((1000 / meanMs) * 100) / 100,
    fps1Low: Math.round((1000 / (worst1.reduce((a, b) => a + b, 0) / worst1.length)) * 100) / 100,
    longestFrameMs: Math.round((times.at(-1) ?? 0) * 100) / 100,
    drawCallsMax: Math.max(...perfRecords.map((r) => r.drawCalls)),
    trianglesMax: Math.max(...perfRecords.map((r) => r.triangles)),
  };
  report.flightPerf = perfSummary;
  check("flight achieves high speed & bank", pState.aircraft.speed > 55 && Math.abs(pState.aircraft.roll) > 0.08, `speed=${pState.aircraft.speed.toFixed(1)}m/s roll=${pState.aircraft.roll.toFixed(2)}`);
  check("flight performance smooth (>= 55 FPS, < 50ms spike)", perfSummary.fpsMean >= 55 && perfSummary.longestFrameMs < 50, JSON.stringify(perfSummary));

  // Fly far out of the Spiegelsee slice (near Dornengang / open plains around x=-1600, z=2200)
  await page.evaluate(() => {
    window.__vr.player.teleportAircraft(-1600, 340, 2200, 0.35);
    window.__vr.player.setKeys(["KeyW"]);
  });
  await page.waitForTimeout(2500);
  await page.evaluate(() => window.__vr.player.setKeys([]));
  await page.waitForTimeout(800);
  pState = await page.evaluate(() => window.__vr.player.state());
  const farStats = await page.evaluate(() => window.__vr.stats());
  report.farFlightPerf = { fps: Math.round(farStats.fps * 10) / 10, triangles: farStats.triangles, drawCalls: farStats.drawCalls, terrain: farStats.terrain };
  check("far map terrain streams cleanly outside slice", farStats.terrain.loaded > 0 && pState.aircraft.agl !== null, `pos=${pState.aircraft.position.map((v) => Math.round(v))} agl=${pState.aircraft.agl?.toFixed(1)}`);
  await page.screenshot({ path: join(outDir, "07_flight_far_map.png") });

  // Teleport low over dry, flat Dornengang Statue Valley (-2285, 3175, h=275.4m) to test landing & walking far outside spawn
  await page.evaluate(() => {
    window.__vr.player.teleportAircraft(-2285, 290, 3175, -2.85);
  });
  await page.waitForFunction(() => {
    const s = window.__vr.player.state();
    return s.aircraft.agl !== null && window.__vr.stats().terrain.pending === 0;
  }, null, { timeout: 30_000 });
  await page.waitForTimeout(500);
  const landOk = await page.evaluate(() => window.__vr.player.startLanding(false));
  check("landing accepted on dry flat terrain elsewhere", landOk === true, JSON.stringify(await page.evaluate(() => window.__vr.player.state().aircraft)));
  await page.waitForTimeout(3600);
  pState = await page.evaluate(() => window.__vr.player.state());
  check("landed cleanly on ground", pState.aircraft.state === "grounded" && (pState.aircraft.agl ?? 99) < 0.8, `state=${pState.aircraft.state} agl=${pState.aircraft.agl?.toFixed(2)}`);
  await page.screenshot({ path: join(outDir, "08_landed_elsewhere.png") });

  // Exit and walk on foot at the new landing site
  const exited = await page.evaluate(() => window.__vr.player.exitAircraft());
  check("exited aircraft cleanly", exited === true);
  await page.waitForTimeout(1100);
  const beforeWalk = await page.evaluate(() => window.__vr.player.state().player.position);
  await page.evaluate(() => window.__vr.player.setKeys(["KeyW"]));
  await page.waitForTimeout(900);
  await page.evaluate(() => window.__vr.player.setKeys([]));
  pState = await page.evaluate(() => window.__vr.player.state());
  const walkedDist = Math.hypot(pState.player.position[0] - beforeWalk[0], pState.player.position[2] - beforeWalk[2]);
  check("walking works seamlessly after landing", !pState.inAircraft && walkedDist > 2.5, `walked=${walkedDist.toFixed(1)}m`);
  await page.screenshot({ path: join(outDir, "09_walk_elsewhere.png") });

  report.errors = errors;
  check("no browser console/page errors", errors.length === 0, errors.join(" | "));
  await page.close();
} catch (error) {
  exitCode = 1;
  report.errors.push(String(error?.message ?? error));
  console.error("QA error:", error);
} finally {
  writeFileSync(join(outDir, "report.json"), JSON.stringify(report, null, 2) + "\n");
  await browser.close();
  await server.stop();
}

const allPassed = checks.length > 0 && checks.every((c) => c.ok);
if (!allPassed) exitCode = 1;
console.log(allPassed ? "ALL PLAYER & FLIGHT QA CHECKS PASSED" : "SOME CHECKS FAILED");
process.exit(exitCode);
