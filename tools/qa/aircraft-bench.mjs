// Real aircraft flight benchmark: the player boards the Transporter, takes off and an autopilot flies a fixed
// waypoint route with real key input (W/Shift/A/D/Space/C) across the 8 km map at boost speed, including low passes.
//   node tools/qa/aircraft-bench.mjs [--run <name>] [--quality high] [--uhd] [--extra "a=1&b=2"] [--route full|short] [--profile] [--heap all|live] [--trace] [--timeout <s>]
// --trace writes a Chrome trace (toplevel/gpu/viz) of the flight, --profile writes a CPU profile, --heap all: sampling allocation profile incl. collected objects (allocation churn); live: retained allocations only.
// Writes <run>/aircraft-bench.json (per-frame records, per-leg summaries, worst frames with CPU breakdown, long tasks).
// Exit codes: 0 ok, 1 error, 3 invalid backend, 4 smoothness target missed.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { ensureServer, launchChrome, measureDisplay, openApp, parseArgs, parseExtraQuery, runDir, timestamp, validateBackend } from "./lib.mjs";

const args = parseArgs(process.argv.slice(2), { run: "value", quality: "value", uhd: "flag", extra: "value", route: "value", profile: "flag", heap: "value", trace: "flag", timeout: "value" });
const quality = args.quality ?? "high";
const run = args.run ?? `aircraft-${timestamp()}`;
const timeout = Number(args.timeout ?? 240) * 1000;
const dir = runDir(run);

// Target for "smooth 60 fps" on the 60 Hz monitor (stricter than perf-budget.json's generic route budget).
const TARGET = { fpsMean: 59.5, fps1Low: 55, longestFrameMs: 34, over25ms: 0.005 };

// x/z world metres, agl target metres above ground/water, boost flag. Leg i flies from waypoint i-1 to waypoint i.
// A `hover: <s>` leg releases the throttle (coast below 20 m/s, where grass streaming resumes) and holds height.
const ROUTES = {
  full: [
    { x: 1800, z: 1000, agl: 45, boost: true, label: "Ost, mittlere Höhe" },
    { x: 2600, z: -600, agl: 140, boost: true, label: "Nordost hoch" },
    { x: 1000, z: -1800, agl: 22, boost: true, label: "Tiefflug Nord" },
    { x: -800, z: -600, agl: 220, boost: true, label: "Steigflug West" },
    { x: -1600, z: 1200, agl: 28, boost: true, label: "Tiefflug Südwest" },
    { x: -500, z: 2600, agl: 70, boost: true, label: "Süd mittel" },
    { x: 445, z: 1521, agl: 25, boost: false, label: "Rückflug Spiegelsee Cruise" },
    { hover: 10, agl: 18, label: "Ausrollen + Schweben (Gras aktiv)" },
  ],
  short: [
    { x: 1800, z: 1000, agl: 45, boost: true, label: "Ost, mittlere Höhe" },
    { x: 1000, z: -200, agl: 22, boost: true, label: "Tiefflug Nord" },
    { x: 445, z: 1521, agl: 30, boost: false, label: "Rückflug Cruise" },
    { hover: 8, agl: 18, label: "Ausrollen + Schweben (Gras aktiv)" },
  ],
};
const waypoints = ROUTES[args.route ?? "full"];
if (!waypoints) throw new Error(`Unbekannte Route ${args.route}`);

const sum = (a) => a.reduce((x, y) => x + y, 0);
const mean = (a) => (a.length ? sum(a) / a.length : 0);
const r2 = (n) => Math.round(n * 100) / 100;
function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const i = (sorted.length - 1) * p, lo = Math.floor(i), hi = Math.ceil(i);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (i - lo);
}
function summarise(records) {
  const times = records.map((r) => r.frameMs);
  const sorted = [...times].sort((a, b) => a - b);
  const worst = sorted.slice(-Math.max(1, Math.ceil(sorted.length * 0.01)));
  const field = (k) => records.map((r) => r[k] ?? 0);
  const cpuSorted = field("cpuMs").sort((a, b) => a - b);
  return {
    frames: records.length,
    seconds: r2(sum(times) / 1000),
    fpsMean: r2(1000 / mean(times)),
    fps1Low: r2(1000 / mean(worst)),
    longestFrameMs: r2(sorted.at(-1) ?? 0),
    frameMs: { p50: r2(percentile(sorted, 0.5)), p95: r2(percentile(sorted, 0.95)), p99: r2(percentile(sorted, 0.99)) },
    framesOver: { ">20ms": times.filter((t) => t > 20).length, ">25ms": times.filter((t) => t > 25).length, ">34ms": times.filter((t) => t > 34).length, ">50ms": times.filter((t) => t > 50).length },
    cpuMs: { mean: r2(mean(cpuSorted)), p95: r2(percentile(cpuSorted, 0.95)), p99: r2(percentile(cpuSorted, 0.99)), max: r2(cpuSorted.at(-1) ?? 0) },
    breakdownMean: Object.fromEntries(["terrainMs", "grassMs", "farvegMs", "assetsMs", "renderMs", "playerMs"].map((k) => [k, r2(mean(field(k)))])),
    breakdownP99: Object.fromEntries(["terrainMs", "grassMs", "farvegMs", "assetsMs", "renderMs", "playerMs"].map((k) => [k, r2(percentile(field(k).sort((a, b) => a - b), 0.99))])),
    triangles: { max: Math.max(...field("triangles")), mean: Math.round(mean(field("triangles"))) },
    drawCalls: { max: Math.max(...field("drawCalls")), mean: r2(mean(field("drawCalls"))) },
  };
}

console.log(`Flugzeug-Messlauf ${run} (${quality}, Route ${args.route ?? "full"}) → ${dir}`);
const server = await ensureServer();
const { browser, context } = await launchChrome({ uhd: args.uhd });
const report = { run, created: new Date().toISOString(), quality, extra: args.extra ?? "", route: args.route ?? "full", target: TARGET, valid: null, renderer: null, summary: null, legs: [], worstFrames: [], longTasks: [], errors: [], verdict: null };
let exitCode = 0;
try {
  const { page, errors } = await openApp(context, { ...parseExtraQuery(args.extra ?? ""), quality, hud: 0, player: 1 }, { ready: false, timeout, label: "aircraft-bench" });
  const stats0 = await page.evaluate(() => window.__vr.stats());
  Object.assign(report, await measureDisplay(page, args.uhd));
  console.log(`${report.drawingBuffer} (${report.viewport}, DPR ${report.deviceScaleFactor})`);
  const verdict = validateBackend(stats0, false);
  Object.assign(report, { valid: verdict.valid, renderer: verdict.valid ? verdict.label : `UNGÜLTIG: ${verdict.reason}`, textureBytes: stats0.textureBytes });
  if (!verdict.valid) throw Object.assign(new Error(`Lauf UNGÜLTIG: ${verdict.reason}`), { invalid: true });
  // Player mode never reaches __vr.ready (idle camera motion); wait for the player and complete terrain instead.
  await page.waitForFunction(() => window.__vr?.player?.ready === true && window.__vr.stats().terrain.complete && window.__vr.stats().load?.stage2Complete !== undefined, null, { timeout, polling: 250 });
  await page.waitForTimeout(3000);

  // Board directly (the walk-to-aircraft path is covered by player-flight-qa.mjs), take off, climb to the first leg height.
  await page.evaluate(() => {
    const a = window.__vr.player.state().aircraft.position;
    window.__vr.player.teleport(a[0] - 5.0, a[2] - 1.0, -1.2, 0);
  });
  await page.waitForTimeout(200);
  if (!(await page.evaluate(() => window.__vr.player.enterAircraft()))) throw new Error("Einsteigen fehlgeschlagen");
  await page.waitForTimeout(1300);
  if (!(await page.evaluate(() => window.__vr.player.startTakeoff()))) throw new Error("Start fehlgeschlagen");
  await page.waitForFunction(() => window.__vr.player.state().aircraft.state === "flying", null, { timeout: 15_000 });

  let cdp = null;
  if (args.trace) await browser.startTracing(page, { path: join(dir, "aircraft.trace.json"), categories: ["toplevel", "gpu", "viz", "disabled-by-default-gpu.service", "v8.gc", "devtools.timeline"] });
  if (args.profile || args.heap) cdp = await context.newCDPSession(page);
  if (args.heap) {
    await cdp.send("HeapProfiler.enable");
    await cdp.send("HeapProfiler.collectGarbage");
    report.heapBefore = await page.evaluate(() => performance.memory?.usedJSHeapSize ?? null);
    await cdp.send("HeapProfiler.startSampling", { samplingInterval: args.heap === "all" ? 262144 : 65536, includeObjectsCollectedByMajorGC: args.heap === "all", includeObjectsCollectedByMinorGC: args.heap === "all" });
  }
  if (args.profile) {
    await cdp.send("Profiler.enable");
    await cdp.send("Profiler.setSamplingInterval", { interval: 200 });
    await cdp.send("Profiler.start");
  }

  const result = await page.evaluate((route) => new Promise((resolve) => {
    const vr = window.__vr, player = vr.player;
    const records = [], longTasks = [];
    let observer = null;
    try {
      observer = new PerformanceObserver((list) => { for (const e of list.getEntries()) longTasks.push({ start: e.startTime, ms: e.duration }); });
      observer.observe({ type: "longtask", buffered: false });
    } catch { /* longtask unsupported */ }
    let leg = 0, frame = 0, keys = [], legT0;
    const t0 = performance.now();
    const legStart = [0];
    let snap = player.state().aircraft;
    vr.drive((now, last) => {
      frame++;
      if (last && frame > 2) records.push({ ...last, leg, x: snap.position[0], y: snap.position[1], z: snap.position[2], speed: snap.speed, agl: snap.agl, heapMB: (performance.memory?.usedJSHeapSize ?? 0) / 1048576 });
      if (frame % 2 === 0) snap = player.state().aircraft;
      const wp = route[leg];
      legT0 ??= now;
      const dx = (wp.x ?? snap.position[0]) - snap.position[0], dz = (wp.z ?? snap.position[2]) - snap.position[2];
      const dist = Math.hypot(dx, dz);
      const legDone = wp.hover ? now - legT0 > wp.hover * 1000 : dist < 90;
      if (legDone || now - t0 > 300_000) {
        legT0 = now;
        leg++;
        legStart.push(records.length);
        if (leg >= route.length || now - t0 > 300_000) {
          vr.drive(null);
          player.setKeys([]);
          observer?.disconnect();
          resolve({ records, longTasks, legStart, t0, timedOut: now - t0 > 300_000 });
          return;
        }
      }
      // Aircraft forward = (-sin yaw, -cos yaw) → desired yaw = atan2(-dx, -dz); A turns left (+yaw).
      const desiredYaw = Math.atan2(-dx, -dz);
      let dYaw = desiredYaw - snap.yaw;
      dYaw = Math.atan2(Math.sin(dYaw), Math.cos(dYaw));
      const next = wp.hover ? [] : ["KeyW"];
      if (wp.boost) next.push("ShiftLeft");
      if (!wp.hover && dYaw > 0.06) next.push("KeyA");
      else if (!wp.hover && dYaw < -0.06) next.push("KeyD");
      const agl = snap.agl ?? wp.agl;
      if (agl < wp.agl - 6) next.push("Space");
      else if (agl > wp.agl + 10) next.push("KeyC");
      const key = next.join(",");
      if (key !== keys.join(",")) { keys = next; player.setKeys(next); }
    });
  }), waypoints);

  if (args.trace) { await browser.stopTracing(); report.trace = join(dir, "aircraft.trace.json"); }
  if (args.heap) {
    const { profile } = await cdp.send("HeapProfiler.stopSampling");
    writeFileSync(join(dir, "aircraft.heapprofile"), JSON.stringify(profile));
    report.heapProfile = join(dir, "aircraft.heapprofile");
    report.heapAfter = await page.evaluate(() => performance.memory?.usedJSHeapSize ?? null);
  }
  if (args.profile) {
    const { profile } = await cdp.send("Profiler.stop");
    writeFileSync(join(dir, "aircraft.cpuprofile"), JSON.stringify(profile));
    report.profile = join(dir, "aircraft.cpuprofile");
  }

  const { records, longTasks, legStart } = result;
  const buildLog = await page.evaluate(() => window.__vrBuildLog ?? null);
  const keyLog = await page.evaluate(() => window.__vrKeyLog ?? null);
  const keyTransitions = await page.evaluate(() => window.__vrKeyTransitions ?? null);
  if (keyTransitions) report.keyTransitions = keyTransitions.map((e) => ({ ...e, at: Math.round(e.at - result.t0) }));
  if (keyLog) report.keyLog = keyLog.map((e) => ({ ...e, at: Math.round(e.at - result.t0) }));
  if (buildLog) report.buildLog = buildLog.map((e) => ({ ...e, flight: e.at >= result.t0, at: Math.round(e.at - result.t0) }));
  report.timedOut = result.timedOut;
  report.summary = summarise(records);
  report.legs = waypoints.map((wp, i) => ({ leg: i, label: wp.label, ...summarise(records.slice(legStart[i], legStart[i + 1] ?? records.length)) }));
  report.worstFrames = [...records].sort((a, b) => b.frameMs - a.frameMs).slice(0, 25).map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, typeof v === "number" ? r2(v) : v])));
  report.longTasks = { count: longTasks.length, totalMs: r2(sum(longTasks.map((t) => t.ms))), maxMs: r2(Math.max(0, ...longTasks.map((t) => t.ms))), top: longTasks.sort((a, b) => b.ms - a.ms).slice(0, 15).map((t) => ({ start: r2(t.start - result.t0), ms: r2(t.ms) })) };
  report.records = records.map((r) => [r2(r.frameMs), r2(r.cpuMs), r2(r.terrainMs ?? 0), r2(r.grassMs ?? 0), r2(r.farvegMs ?? 0), r2(r.assetsMs ?? 0), r2(r.renderMs ?? 0), r.leg, Math.round(r.x), Math.round(r.y), Math.round(r.z), r2(r.speed), r.agl === null ? null : Math.round(r.agl), r.triangles, r.drawCalls, r2(r.heapMB)]);
  report.recordColumns = ["frameMs", "cpuMs", "terrainMs", "grassMs", "farvegMs", "assetsMs", "renderMs", "leg", "x", "y", "z", "speed", "agl", "triangles", "drawCalls", "heapMB"];
  report.errors = errors;
  await page.screenshot({ path: join(dir, "aircraft-end.png") });
  await page.close();

  const s = report.summary;
  const misses = [];
  if (s.fpsMean < TARGET.fpsMean) misses.push(`fpsMean ${s.fpsMean} < ${TARGET.fpsMean}`);
  if (s.fps1Low < TARGET.fps1Low) misses.push(`fps1Low ${s.fps1Low} < ${TARGET.fps1Low}`);
  if (s.longestFrameMs >= TARGET.longestFrameMs) misses.push(`longestFrameMs ${s.longestFrameMs} ≥ ${TARGET.longestFrameMs}`);
  if (s.framesOver[">25ms"] > s.frames * TARGET.over25ms) misses.push(`Frames >25ms ${s.framesOver[">25ms"]} > ${(s.frames * TARGET.over25ms).toFixed(1)}`);
  if (errors.length) misses.push(`Konsolenfehler: ${errors.slice(0, 3).join(" | ")}`);
  report.verdict = misses.length ? { ok: false, misses } : { ok: true };

  console.log(`\nGesamt: ${s.frames} Frames/${s.seconds}s  Ø ${s.fpsMean} FPS  1%-Low ${s.fps1Low}  max ${s.longestFrameMs} ms  >20/25/34/50 ms: ${s.framesOver[">20ms"]}/${s.framesOver[">25ms"]}/${s.framesOver[">34ms"]}/${s.framesOver[">50ms"]}  CPU Ø ${s.cpuMs.mean} p99 ${s.cpuMs.p99} ms  Dreiecke max ${s.triangles.max}  Draws max ${s.drawCalls.max}`);
  console.log(`  Ø-Aufteilung ${JSON.stringify(s.breakdownMean)}  p99 ${JSON.stringify(s.breakdownP99)}`);
  for (const l of report.legs) console.log(`  Leg ${l.leg} ${l.label.padEnd(28)} ${l.seconds}s Ø ${l.fpsMean} 1%-Low ${l.fps1Low} max ${l.longestFrameMs} >25ms ${l.framesOver[">25ms"]} CPU p99 ${l.cpuMs.p99}`);
  console.log(`  Long Tasks: ${report.longTasks.count}, Σ ${report.longTasks.totalMs} ms, max ${report.longTasks.maxMs} ms`);
  console.log(report.verdict.ok ? "ZIEL ERREICHT" : `ZIEL VERFEHLT: ${report.verdict.misses.join("; ")}`);
  if (!report.verdict.ok) exitCode = 4;
} catch (error) {
  report.errors.push(String(error?.message ?? error));
  console.error(error?.message ?? error);
  exitCode = error?.invalid ? 3 : 1;
} finally {
  writeFileSync(join(dir, "aircraft-bench.json"), JSON.stringify(report) + "\n");
  await browser.close();
  await server.stop();
}
process.exit(exitCode);
