// Objective startup timing for Violet Reach.
//   node tools/qa/loadtime.mjs [--port 5197] [--runs 2] [--query "quality=high"] [--outdir <dir>]
//
// The key measurement rule is that navigation never gates milestone observation: page.goto only
// waits for commit, while status/ready waiters run concurrently with module loading and rendering.
// Exact milestones are read back from an injected Performance/MutationObserver probe and converted
// to external wall-clock time through performance.timeOrigin.
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { EXPLORE, REPO, SHOTS, VIEWPORT, parseArgs, timestamp, validateBackend } from "./lib.mjs";
import {
  LOADTIME_SCHEMA,
  loadProbeInit,
  analyseCpuProfile,
  analyseMainThreadWindow,
  analyseModuleGraph,
  analyseResources,
  buildModuleGraph,
  decomposeVisibleTime,
  inferMainModuleStartMs,
  normaliseResourceEntry,
  roundMs,
  summariseLoadRuns,
  summariseLongTasks,
  summariseNumbers,
  temporalResourceCriticalPath,
} from "./loadtime-core.mjs";

const USAGE = `Startladezeit objektiv messen (eigener Vite-Server, Standard-Port 5197)

Usage:
  node tools/qa/loadtime.mjs [Optionen]

Optionen:
  --runs <n>             Anzahl Seitenläufe in einem Browser/Serverprozess (Standard 2)
  --port <n>             Vite-Port (Standard 5197, strikt getrennt von QA-Capture :5198)
  --query <query>        Zusätzliche App-Query, z. B. "quality=high" oder "nograss=1"
  --outdir <dir>         Ausgabeordner für loadtime-<zeit>.json und latest.json
                         (Standard: %USERPROFILE%\\devin-screenshots\\violet-reach\\loadtime)
  --timeout <s>          Timeout je Milestone/Navigation (Standard 300)
  --server-timeout <s>   Timeout für den Vite-/World-Content-Serverstart (Standard 60)
  --reuse-server         bereits antwortenden Server auf --port verwenden statt zu failen
  --no-ready             nach status.hidden aufhören (schnelle Iteration; ready bleibt null)
  --no-critical-path     Vite-Modulgraph nicht erneut vom Server lesen
  --userdir <dir>        persistentes Chrome-Profil (Shadercache über Prozessgrenzen behalten)
  --profile <file>       optional Chrome-CPU-Profil schreiben; relativ zu --outdir, {run} erlaubt
  --dump <dir>           optional WGSL-Shaderdump; relativ zu --outdir, {run} erlaubt
  --help                 diese Hilfe

Wichtige Zeitbasen:
  wallMs.statusHidden           externer Wallclock ab page.goto bis zum synchronen Setter status.hidden=true
  wallMs.statusHiddenObserved   Mutation-Observer-Zustellung (nach blockierenden Main-thread-Tasks)
  wallMs.statusHiddenNextFrame  erster späterer rAF, der hidden sieht (konservativer Sichtbarkeitsproxy)
  wallMs.serverStartTo*         Milestones ab Spawn des eigenen Vite-Servers (inkl. Server/Browser)
  internalLoad.visibleTotalMs   unverändertes internes visibleTotal aus __vr.stats().load
  pageMs.inferredMainModuleStart  statusHidden(page) - visibleTotal; approximiert main.ts-Start
`;

const opts = parseArgs(process.argv.slice(2), {
  help: "flag",
  dump: "value",
  port: "value",
  runs: "value",
  query: "value",
  profile: "value",
  userdir: "value",
  outdir: "value",
  timeout: "value",
  "server-timeout": "value",
  "reuse-server": "flag",
  "no-ready": "flag",
  "no-critical-path": "flag",
});
if (opts.help) {
  console.log(USAGE);
  process.exit(0);
}

const port = Number(opts.port ?? 5197);
if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new Error(`--port muss ein gültiger Port sein: ${opts.port}`);
const origin = `http://127.0.0.1:${port}`;
const runs = Number(opts.runs ?? 2);
if (!Number.isInteger(runs) || runs < 1 || runs > 50) throw new Error(`--runs muss eine Ganzzahl 1..50 sein: ${opts.runs}`);
const timeoutMs = Math.max(1, Number(opts.timeout ?? 300)) * 1000;
const serverTimeoutMs = Math.max(1, Number(opts["server-timeout"] ?? 60)) * 1000;
const query = String(opts.query ?? "").replace(/^\?/, "");
const outdir = resolve(opts.outdir ?? join(SHOTS, "loadtime"));
mkdirSync(outdir, { recursive: true });
const includeReady = !opts["no-ready"];
const includeCriticalPath = !opts["no-critical-path"];

const iso = (epoch) => Number.isFinite(epoch) ? new Date(epoch).toISOString() : null;
const tail = (text, max = 8000) => text.length <= max ? text : `…${text.slice(-max)}`;

async function probeServer(url, timeout = 1500) {
  const started = Date.now();
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(timeout) });
    return { ok: response.ok, status: response.status, ms: Date.now() - started };
  } catch {
    return { ok: false, status: null, ms: Date.now() - started };
  }
}

/** Starts a measured Vite server or explicitly reuses one; readiness is the real /slice.json gate path. */
async function startMeasuredServer() {
  const probeUrl = `${origin}/slice.json`;
  const existing = await probeServer(probeUrl, 750);
  if (existing.ok) {
    if (!opts["reuse-server"]) {
      throw new Error(`${probeUrl} antwortet bereits. Nutze --reuse-server für warme Servermessung oder einen freien --port.`);
    }
    return {
      port, origin, probeUrl, reused: true, startedByTool: false,
      spawnedAtEpoch: null, readyAtEpoch: Date.now(), startupMs: null, probeMs: roundMs(existing.ms),
      outputTail: "", stop: async () => {},
    };
  }

  const spawnedAtEpoch = Date.now();
  const child = spawn(process.execPath, [join(EXPLORE, "node_modules/vite/bin/vite.js"), "--port", String(port), "--strictPort", "--host", "127.0.0.1"], {
    cwd: EXPLORE,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    env: { ...process.env, VR_GATE_CACHE_MS: process.env.VR_GATE_CACHE_MS ?? "30000" },
  });
  let output = "";
  child.stdout.on("data", (chunk) => { output += chunk; });
  child.stderr.on("data", (chunk) => { output += chunk; });
  const exited = new Promise((resolvePromise) => child.once("exit", resolvePromise));
  const deadline = Date.now() + serverTimeoutMs;
  let readyAtEpoch = null;
  let lastProbe = null;
  while (!readyAtEpoch) {
    lastProbe = await probeServer(probeUrl, 1500);
    if (lastProbe.ok) readyAtEpoch = Date.now();
    if (!readyAtEpoch) {
      if (child.exitCode !== null) throw new Error(`Vite-Server beendet (Port ${port} belegt?):\n${output}`);
      if (Date.now() > deadline) {
        child.kill();
        throw new Error(`Vite-Server/World-Gate antwortet nicht nach ${Math.round(serverTimeoutMs / 1000)} s:\n${output}`);
      }
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 150));
    }
  }
  return {
    port, origin, probeUrl, reused: false, startedByTool: true,
    spawnedAtEpoch, readyAtEpoch, startupMs: roundMs(readyAtEpoch - spawnedAtEpoch), probeMs: roundMs(lastProbe?.ms),
    outputTail: tail(output),
    stop: async () => {
      if (child.exitCode !== null) return;
      if (process.platform === "win32") spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
      else child.kill();
      await Promise.race([exited, new Promise((resolvePromise) => setTimeout(resolvePromise, 5000))]);
    },
  };
}

function browserLaunchOptions() {
  return {
    ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: "chrome" }),
    headless: false,
    args: [
      `--window-size=${VIEWPORT.width},${VIEWPORT.height}`, "--window-position=0,0",
      "--enable-unsafe-webgpu", "--ignore-gpu-blocklist", "--force-device-scale-factor=1",
      "--disable-background-timer-throttling", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows",
    ],
  };
}

async function launchMeasuredBrowser() {
  const started = Date.now();
  const { chromium } = createRequire(join(EXPLORE, "package.json"))("playwright");
  const launchArgs = browserLaunchOptions();
  if (opts.userdir) {
    const context = await chromium.launchPersistentContext(opts.userdir, { ...launchArgs, viewport: VIEWPORT, deviceScaleFactor: 1 });
    return {
      persistent: true,
      context,
      browser: null,
      launchedAtEpoch: Date.now(),
      launchMs: roundMs(Date.now() - started),
      newContext: async () => context,
      close: async () => context.close(),
    };
  }
  const browser = await chromium.launch(launchArgs);
  return {
    persistent: false,
    context: null,
    browser,
    launchedAtEpoch: Date.now(),
    launchMs: roundMs(Date.now() - started),
    newContext: async () => browser.newContext({ viewport: VIEWPORT, deviceScaleFactor: 1 }),
    close: async () => browser.close(),
  };
}

/** Injected before document scripts; all timestamps are on the page Performance timeline. */
function installLoadProbe(context) {
  return context.addInitScript(loadProbeInit);
}

function observeWallPromise(promise, startEpoch) {
  return promise.then(() => ({ ok: true, atEpoch: Date.now(), ms: roundMs(Date.now() - startEpoch), error: null }))
    .catch((error) => ({ ok: false, atEpoch: Date.now(), ms: roundMs(Date.now() - startEpoch), error: String(error?.message ?? error) }));
}

async function readCdpMetrics(cdp) {
  if (!cdp) return null;
  try {
    const { metrics } = await cdp.send("Performance.getMetrics");
    return Object.fromEntries(metrics.map((metric) => [metric.name, metric.value]));
  } catch {
    return null;
  }
}

function readPageTimingData(page) {
  return page.evaluate(() => {
    const nav = performance.getEntriesByType("navigation")[0];
    const navigation = nav ? {
      startTime: nav.startTime,
      duration: nav.duration,
      unloadEventStart: nav.unloadEventStart,
      unloadEventEnd: nav.unloadEventEnd,
      redirectStart: nav.redirectStart,
      redirectEnd: nav.redirectEnd,
      fetchStart: nav.fetchStart,
      domainLookupStart: nav.domainLookupStart,
      domainLookupEnd: nav.domainLookupEnd,
      connectStart: nav.connectStart,
      connectEnd: nav.connectEnd,
      requestStart: nav.requestStart,
      responseStart: nav.responseStart,
      responseEnd: nav.responseEnd,
      domInteractive: nav.domInteractive,
      domContentLoadedEventStart: nav.domContentLoadedEventStart,
      domContentLoadedEventEnd: nav.domContentLoadedEventEnd,
      domComplete: nav.domComplete,
      loadEventStart: nav.loadEventStart,
      loadEventEnd: nav.loadEventEnd,
      transferSize: nav.transferSize,
      encodedBodySize: nav.encodedBodySize,
      decodedBodySize: nav.decodedBodySize,
      type: nav.type,
    } : null;
    let stats = null;
    try {
      const full = window.__vr?.stats?.() ?? null;
      stats = full ? {
        backend: full.backend,
        adapter: full.adapter,
        quality: full.quality,
        ready: full.ready,
        stableFrames: full.stableFrames,
        frame: full.frame,
        triangles: full.triangles,
        drawCalls: full.drawCalls,
        terrain: full.terrain,
        assets: full.assets,
        grass: full.grass,
        farveg: full.farveg,
        reflection: full.reflection,
        camera: full.camera,
        load: full.load ?? null,
      } : null;
    } catch (error) {
      stats = { error: String(error?.message ?? error) };
    }
    return {
      timeOrigin: performance.timeOrigin,
      userAgent: navigator.userAgent,
      navigation,
      probe: window.__vrLoadProbe ?? null,
      legacyLoadLog: window.__loadLog ?? null,
      stats,
      pipelogCount: Array.isArray(window.__pipelog) ? window.__pipelog.length : 0,
      pipelog: window.__pipelog ?? null,
      resources: performance.getEntriesByType("resource").map((entry) => ({
        name: entry.name,
        initiatorType: entry.initiatorType,
        startTime: entry.startTime,
        duration: entry.duration,
        responseEnd: entry.responseEnd,
        transferSize: entry.transferSize,
        encodedBodySize: entry.encodedBodySize,
        decodedBodySize: entry.decodedBodySize,
        nextHopProtocol: entry.nextHopProtocol,
      })),
    };
  });
}

function numberedArtifactPath(value, runIndex, extensionless = false) {
  let path = value.includes("{run}") ? value.replaceAll("{run}", String(runIndex + 1)) : value;
  if (!value.includes("{run}") && runs > 1) {
    if (extensionless) path = `${path}-run${runIndex + 1}`;
    else {
      const dot = path.lastIndexOf(".");
      const slash = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
      path = dot > slash ? `${path.slice(0, dot)}-run${runIndex + 1}${path.slice(dot)}` : `${path}-run${runIndex + 1}`;
    }
  }
  return isAbsolute(path) ? path : resolve(outdir, path);
}

function writeJson(path, value, spaces = 2) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, spaces) + "\n");
}

function firstHiddenAt(probe) {
  if (Number.isFinite(probe?.statusHiddenAt)) return probe.statusHiddenAt;
  return probe?.statusEvents?.find((event) => event.hidden === true)?.t ?? null;
}

function paintTime(probe, name) {
  return probe?.paintEntries?.find((entry) => entry.name === name)?.startTime ?? null;
}

async function fetchModuleTextFactory(resources) {
  const observed = new Map();
  for (const resource of resources) if (!observed.has(resource.moduleKey)) observed.set(resource.moduleKey, resource);
  return async (key) => {
    const timing = observed.get(key);
    const url = timing?.url?.startsWith(origin) ? timing.url : new URL(key, origin).href;
    const response = await fetch(url, { signal: AbortSignal.timeout(10_000) });
    if (!response.ok) throw new Error(`${key}: HTTP ${response.status}`);
    return await response.text();
  };
}

async function measurePageRun({ runIndex, context, server, browserInfo }) {
  const page = await context.newPage();
  const errors = [];
  const consoleEntries = [];
  const network = { requestCount: 0, finishedCount: 0, failed: [], httpErrors: [] };
  const pushCapped = (list, item, cap = 40) => { if (list.length < cap) list.push(item); };
  page.on("pageerror", (error) => pushCapped(errors, String(error)));
  page.on("console", (message) => {
    const text = message.text();
    const entry = { type: message.type(), text: text.slice(0, 1000) };
    if (message.type() === "error" || message.type() === "warning") pushCapped(consoleEntries, entry);
    if (text.startsWith("[load]") || /valid|vertex buffer|WebGPU|GPU/i.test(text)) console.log(`  [${message.type()}] ${text.slice(0, 400)}`);
  });
  page.on("request", () => { network.requestCount++; });
  page.on("requestfinished", () => { network.finishedCount++; });
  page.on("requestfailed", (request) => pushCapped(network.failed, {
    url: request.url(), method: request.method(), resourceType: request.resourceType(), error: request.failure()?.errorText ?? null,
  }, 30));
  page.on("response", (response) => {
    if (response.status() >= 400) pushCapped(network.httpErrors, { url: response.url(), status: response.status() }, 30);
  });

  let cdp = null;
  let cdpAvailable = false;
  try {
    cdp = await context.newCDPSession(page);
    await cdp.send("Performance.enable");
    cdpAvailable = true;
  } catch (error) {
    pushCapped(errors, `CDP Performance nicht verfügbar: ${error?.message ?? error}`);
  }

  let profilerRunning = false;
  const profilePath = opts.profile ? numberedArtifactPath(opts.profile, runIndex) : null;
  if (cdp && profilePath) {
    try {
      await cdp.send("Profiler.enable");
      await cdp.send("Profiler.setSamplingInterval", { interval: 1000 });
      await cdp.send("Profiler.start");
      profilerRunning = true;
    } catch (error) {
      pushCapped(errors, `CPU-Profiler nicht gestartet: ${error?.message ?? error}`);
    }
  }

  const url = `${origin}/?${query}`;
  const gotoStartEpoch = Date.now();
  let commitEpoch = null;
  let responseStatus = null;
  try {
    const response = await page.goto(url, { waitUntil: "commit", timeout: timeoutMs });
    commitEpoch = Date.now();
    responseStatus = response?.status() ?? null;
  } catch (error) {
    throw new Error(`page.goto(commit) fehlgeschlagen: ${error?.message ?? error}`);
  }

  const metricsAtCommit = await readCdpMetrics(cdp);
  const hiddenObservationPromise = observeWallPromise(page.waitForFunction(
    () => document.querySelector("#status")?.hidden === true,
    null,
    { timeout: timeoutMs, polling: 25 },
  ), gotoStartEpoch);
  const hiddenMetricsPromise = hiddenObservationPromise.then(() => readCdpMetrics(cdp));
  const readyObservationPromise = includeReady
    ? observeWallPromise(page.waitForFunction(() => window.__vr?.ready === true, null, { timeout: timeoutMs, polling: 50 }), gotoStartEpoch)
    : Promise.resolve(null);
  const readyMetricsPromise = readyObservationPromise.then((observation) => observation ? readCdpMetrics(cdp) : null);
  const domContentLoadedPromise = observeWallPromise(page.waitForLoadState("domcontentloaded", { timeout: timeoutMs }), gotoStartEpoch);
  const loadEventPromise = observeWallPromise(page.waitForLoadState("load", { timeout: timeoutMs }), gotoStartEpoch);

  const [hiddenObservation, hiddenMetrics, readyObservation, readyMetrics, domContentLoadedObservation, loadObservation] = await Promise.all([
    hiddenObservationPromise,
    hiddenMetricsPromise,
    readyObservationPromise,
    readyMetricsPromise,
    domContentLoadedPromise,
    loadEventPromise,
  ]);

  let profileAnalysis = null;
  if (profilerRunning) {
    try {
      const { profile } = await cdp.send("Profiler.stop");
      profilerRunning = false;
      writeJson(profilePath, profile, 0);
      profileAnalysis = analyseCpuProfile(profile);
    } catch (error) {
      pushCapped(errors, `CPU-Profiler nicht gestoppt: ${error?.message ?? error}`);
    }
  }

  const pageData = await readPageTimingData(page).catch((error) => {
    pushCapped(errors, `Timing-Daten nicht lesbar: ${error?.message ?? error}`);
    return null;
  });
  const probe = pageData?.probe ?? null;
  const stats = pageData?.stats ?? null;
  const load = stats?.load ?? null;
  const timeOrigin = pageData?.timeOrigin ?? probe?.timeOrigin ?? null;
  const statusHiddenObservedPageMs = firstHiddenAt(probe);
  const statusHiddenSetPageMs = Number.isFinite(probe?.statusHiddenSetAt) ? probe.statusHiddenSetAt : statusHiddenObservedPageMs;
  const statusHiddenNextFramePageMs = Number.isFinite(probe?.statusHiddenNextFrameAt) ? probe.statusHiddenNextFrameAt : null;
  // Primary `statusHidden` is the synchronous property transition. The mutation/raf values are kept
  // separate because they also expose how long the first blocking render task delayed event-loop visibility.
  const statusHiddenPageMs = statusHiddenSetPageMs;
  const readyPageMs = Number.isFinite(probe?.readyAt) ? probe.readyAt : null;
  const visibleTotalMs = Number.isFinite(load?.visibleTotal) ? load.visibleTotal : null;
  const inferredMainModuleStartMs = inferMainModuleStartMs(statusHiddenPageMs, visibleTotalMs);
  const wallFromPage = (pageMs) => Number.isFinite(timeOrigin) && Number.isFinite(pageMs) ? roundMs(timeOrigin + pageMs - gotoStartEpoch) : null;
  const serverWallFromPage = (pageMs) => Number.isFinite(timeOrigin) && Number.isFinite(pageMs) && Number.isFinite(server.spawnedAtEpoch)
    ? roundMs(timeOrigin + pageMs - server.spawnedAtEpoch)
    : null;
  const statusHiddenWallMs = wallFromPage(statusHiddenPageMs);
  const statusHiddenObservedWallMs = wallFromPage(statusHiddenObservedPageMs);
  const statusHiddenNextFrameWallMs = wallFromPage(statusHiddenNextFramePageMs);
  const readyWallMs = wallFromPage(readyPageMs);
  const navigation = pageData?.navigation ?? null;
  const timeOriginAfterGotoStartMs = Number.isFinite(timeOrigin) ? roundMs(timeOrigin - gotoStartEpoch) : null;

  const normalisedResources = (pageData?.resources ?? []).map((entry) => normaliseResourceEntry(entry, origin));
  const resources = analyseResources(normalisedResources, origin);
  resources.criticalPaths = {
    toStatusHidden: temporalResourceCriticalPath(normalisedResources, statusHiddenPageMs ?? Infinity),
    toStatusHiddenNextFrame: temporalResourceCriticalPath(normalisedResources, statusHiddenNextFramePageMs ?? statusHiddenPageMs ?? Infinity),
    toReady: includeReady ? temporalResourceCriticalPath(normalisedResources, readyPageMs ?? Infinity) : null,
  };
  let moduleGraph = null;
  let moduleGraphError = null;
  if (includeCriticalPath) {
    try {
      const fetchText = await fetchModuleTextFactory(normalisedResources);
      const graph = await buildModuleGraph(fetchText, "/src/main.ts");
      moduleGraph = analyseModuleGraph(graph, normalisedResources);
    } catch (error) {
      moduleGraphError = String(error?.message ?? error);
    }
  }
  const mainModule = normalisedResources.find((entry) => entry.moduleKey === "/src/main.ts") ?? null;
  const longTasks = probe?.longTasks ?? [];
  const hiddenObservationMs = hiddenObservation?.ms ?? null;
  const readyObservationMs = readyObservation?.ms ?? null;
  const toStatusHidden = analyseMainThreadWindow({
    beforeMetrics: metricsAtCommit,
    afterMetrics: hiddenMetrics,
    longTasks,
    milestonePageMs: statusHiddenPageMs,
    wallMs: statusHiddenWallMs ?? hiddenObservationMs,
  });
  // CDP cannot be sampled synchronously inside the potentially blocked first render task. For this
  // transition report exact long-task overlap separately instead of pretending CDP boundaries are exact.
  const statusHiddenToObserved = Number.isFinite(statusHiddenPageMs) && Number.isFinite(statusHiddenObservedPageMs)
    ? {
      wallMs: Number.isFinite(statusHiddenWallMs) && Number.isFinite(statusHiddenObservedWallMs) ? roundMs(statusHiddenObservedWallMs - statusHiddenWallMs) : null,
      longTasks: summariseLongTasks(longTasks, statusHiddenObservedPageMs, statusHiddenPageMs),
      note: "Mutation delivery after the property setter; CDP metrics are not boundary-exact in a blocked render task.",
    }
    : null;
  const statusHiddenToNextFrame = Number.isFinite(statusHiddenPageMs) && Number.isFinite(statusHiddenNextFramePageMs)
    ? {
      wallMs: Number.isFinite(statusHiddenWallMs) && Number.isFinite(statusHiddenNextFrameWallMs) ? roundMs(statusHiddenNextFrameWallMs - statusHiddenWallMs) : null,
      longTasks: summariseLongTasks(longTasks, statusHiddenNextFramePageMs, statusHiddenPageMs),
      note: "First later rAF that can observe the hidden status; conservative visibility proxy.",
    }
    : null;
  const toStatusHiddenNextFrame = Number.isFinite(statusHiddenNextFramePageMs)
    ? analyseMainThreadWindow({
      beforeMetrics: metricsAtCommit,
      afterMetrics: hiddenMetrics,
      longTasks,
      milestonePageMs: statusHiddenNextFramePageMs,
      wallMs: statusHiddenNextFrameWallMs,
    })
    : null;
  const statusHiddenToReady = includeReady && Number.isFinite(statusHiddenPageMs) && Number.isFinite(readyPageMs)
    ? analyseMainThreadWindow({
      beforeMetrics: hiddenMetrics,
      afterMetrics: readyMetrics,
      longTasks,
      startPageMs: statusHiddenPageMs,
      milestonePageMs: readyPageMs,
      wallMs: Number.isFinite(statusHiddenWallMs) && Number.isFinite(readyWallMs) ? readyWallMs - statusHiddenWallMs : null,
    })
    : null;
  const toReady = includeReady ? analyseMainThreadWindow({
    beforeMetrics: metricsAtCommit,
    afterMetrics: readyMetrics,
    longTasks,
    milestonePageMs: readyPageMs,
    wallMs: readyWallMs ?? readyObservationMs,
  }) : null;
  const allLongTasks = summariseLongTasks(longTasks, readyPageMs ?? statusHiddenNextFramePageMs ?? statusHiddenObservedPageMs ?? statusHiddenPageMs ?? Infinity);

  let backend = null;
  if (stats && !stats.error) {
    backend = {
      backend: stats.backend ?? null,
      adapter: stats.adapter ?? null,
      validation: validateBackend(stats, false),
    };
  }

  let pipelogPath = null;
  if (pageData?.pipelogCount && pageData.pipelog) {
    pipelogPath = join(outdir, `pipelog-run${runIndex + 1}.json`);
    writeJson(pipelogPath, pageData.pipelog, 0);
  }

  const dumpDir = opts.dump ? numberedArtifactPath(opts.dump, runIndex, true) : null;
  let dump = null;
  if (dumpDir) {
    const shaders = await page.evaluate(() => {
      const pipelines = window.__renderer?._pipelines;
      if (!pipelines) return null;
      return { pipelines: pipelines.caches.size, vertex: [...pipelines.programs.vertex.keys()], fragment: [...pipelines.programs.fragment.keys()] };
    }).catch(() => null);
    if (shaders) {
      mkdirSync(dumpDir, { recursive: true });
      shaders.vertex.forEach((code, index) => writeFileSync(join(dumpDir, `v${String(index).padStart(3, "0")}.wgsl`), code));
      shaders.fragment.forEach((code, index) => writeFileSync(join(dumpDir, `f${String(index).padStart(3, "0")}.wgsl`), code));
      dump = { dir: dumpDir, pipelines: shaders.pipelines, vertexPrograms: shaders.vertex.length, fragmentPrograms: shaders.fragment.length };
    }
  }

  const decomposition = decomposeVisibleTime({
    timeOriginAfterGotoStartMs,
    inferredMainModuleStartMs,
    visibleTotalMs,
    statusHiddenWallMs,
  });
  const readyAfterMainModuleStartMs = Number.isFinite(readyPageMs) && Number.isFinite(inferredMainModuleStartMs)
    ? roundMs(readyPageMs - inferredMainModuleStartMs)
    : null;
  const ok = Number.isFinite(statusHiddenPageMs) && (!includeReady || Number.isFinite(readyPageMs));
  const result = {
    run: runIndex + 1,
    ok,
    url,
    responseStatus,
    errors,
    console: consoleEntries,
    network,
    clock: {
      gotoStartAt: iso(gotoStartEpoch),
      commitAt: iso(commitEpoch),
      timeOrigin: roundMs(timeOrigin),
      timeOriginAfterGotoStartMs,
      responseStatus,
    },
    wallMs: {
      commit: roundMs(commitEpoch - gotoStartEpoch),
      domContentLoadedDetected: domContentLoadedObservation?.ms ?? null,
      loadDetected: loadObservation?.ms ?? null,
      statusHiddenDetected: hiddenObservationMs,
      readyDetected: readyObservationMs,
      statusHidden: statusHiddenWallMs,
      statusHiddenObserved: statusHiddenObservedWallMs,
      statusHiddenNextFrame: statusHiddenNextFrameWallMs,
      ready: includeReady ? readyWallMs : null,
      serverStartToStatusHidden: serverWallFromPage(statusHiddenPageMs),
      serverStartToStatusHiddenObserved: serverWallFromPage(statusHiddenObservedPageMs),
      serverStartToStatusHiddenNextFrame: serverWallFromPage(statusHiddenNextFramePageMs),
      serverStartToReady: includeReady ? serverWallFromPage(readyPageMs) : null,
      serverReadyToGoto: Number.isFinite(server.readyAtEpoch) ? roundMs(gotoStartEpoch - server.readyAtEpoch) : null,
      browserReadyToGoto: Number.isFinite(browserInfo.launchedAtEpoch) ? roundMs(gotoStartEpoch - browserInfo.launchedAtEpoch) : null,
    },
    observations: {
      domContentLoaded: domContentLoadedObservation,
      load: loadObservation,
      statusHidden: hiddenObservation,
      ready: readyObservation,
    },
    pageMs: {
      navigation,
      timeOriginAfterGotoStart: timeOriginAfterGotoStartMs,
      mainModuleResponseEnd: mainModule ? roundMs(mainModule.responseEnd) : null,
      inferredMainModuleStart: inferredMainModuleStartMs,
      statusHidden: roundMs(statusHiddenPageMs),
      statusHiddenObserved: roundMs(statusHiddenObservedPageMs),
      statusHiddenNextFrame: roundMs(statusHiddenNextFramePageMs),
      ready: roundMs(readyPageMs),
      readyAfterMainModuleStart: readyAfterMainModuleStartMs,
      firstPaint: roundMs(paintTime(probe, "first-paint")),
      firstContentfulPaint: roundMs(paintTime(probe, "first-contentful-paint")),
    },
    decomposition,
    internalLoad: {
      visibleTotalMs,
      stage2CompleteMs: Number.isFinite(load?.stage2Complete) ? load.stage2Complete : null,
      stages: load,
    },
    backend,
    vite: {
      mainModuleResponseEndMs: mainModule ? roundMs(mainModule.responseEnd) : null,
      inferredMainModuleStartMs,
      moduleExecutionAfterCriticalResourcesMs: Number.isFinite(inferredMainModuleStartMs) && Number.isFinite(moduleGraph?.criticalEndMs)
        ? roundMs(inferredMainModuleStartMs - moduleGraph.criticalEndMs)
        : null,
      moduleResources: resources.viteModules,
      criticalPath: moduleGraph,
      criticalPathError: moduleGraphError,
    },
    resources,
    mainThread: {
      cdpAvailable,
      note: "TaskDuration ist kumulativ seit Sample am Navigation-Commit; waitingOrNonMainThreadMs ist kein reines Idle-Maß.",
      toStatusHidden,
      statusHiddenToObserved,
      statusHiddenToNextFrame,
      toStatusHiddenNextFrame,
      statusHiddenToReady,
      toReady,
      longTaskObserver: probe?.longTaskObserver === true,
      longTaskObserverError: probe?.longTaskObserverError ?? null,
      longTaskEntries: allLongTasks.entries,
      longTasksTruncated: allLongTasks.truncated,
    },
    statusEvents: (probe?.statusEvents ?? []).slice(0, 120).map((event) => ({ ...event, t: roundMs(event.t) })),
    statusPropertyEvents: (probe?.statusPropertyEvents ?? []).slice(0, 40).map((event) => ({ ...event, t: roundMs(event.t) })),
    statusHiddenSetterHook: probe?.statusHiddenSetterHook === true,
    statusHiddenSetterHookError: probe?.statusHiddenSetterHookError ?? null,
    probeEvents: (probe?.events ?? []).slice(0, 120).map((event) => ({ ...event, t: roundMs(event.t) })),
    legacyLoadLog: pageData?.legacyLoadLog ?? null,
    stats,
    artifacts: {
      profile: profilePath && profileAnalysis ? profilePath : profilePath,
      profileAnalysis,
      pipelog: pipelogPath,
      shaderDump: dump,
    },
  };

  const internalText = visibleTotalMs === null ? "—" : `${Math.round(visibleTotalMs)} ms`;
  console.log(`\nrun ${runIndex + 1}: status hidden external ${statusHiddenWallMs ?? "—"} ms, next-frame visibility proxy ${statusHiddenNextFrameWallMs ?? statusHiddenObservedWallMs ?? hiddenObservationMs ?? "—"} ms, internal visibleTotal ${internalText}, ready ${includeReady ? readyWallMs ?? readyObservationMs ?? "—" : "übersprungen"}`);
  if (inferredMainModuleStartMs !== null) console.log(`  clock decomposition: navigation+${timeOriginAfterGotoStartMs ?? "?"} ms, pre-main-module ${inferredMainModuleStartMs} ms, in-main ${visibleTotalMs} ms`);
  if (backend) console.log(`  backend: ${backend.validation.label ?? backend.validation.reason}`);
  const printableStatusEvents = [...result.statusPropertyEvents.map((eventItem) => ({ ...eventItem, reason: "set" })), ...result.statusEvents]
    .sort((a, b) => a.t - b.t)
    .slice(0, 34);
  for (const eventItem of printableStatusEvents) console.log(`  ${String(Math.round(eventItem.t)).padStart(7)} ms page  ${eventItem.reason ?? "mutation"}  ${eventItem.text}`);
  if (load) console.log(`  stages: ${JSON.stringify(load)}`);
  if (resources.latestByEnd.length) {
    console.log("  latest resources:");
    for (const resource of resources.latestByEnd.slice(0, 8)) console.log(`    end ${String(resource.endTime).padStart(7)} ms  ${String(resource.transferSize / 1024).slice(0, 7).padStart(7)} KiB  ${resource.path}`);
  }
  if (moduleGraph?.criticalPath?.length) {
    console.log(`  vite critical path end ${moduleGraph.criticalEndMs} ms (${moduleGraph.nodeCount} module nodes):`);
    for (const node of moduleGraph.criticalPath) console.log(`    ${String(node.endTime ?? "?").padStart(7)} ms  ${node.key}`);
  }
  console.log(`  long tasks to status-hidden: ${toStatusHidden.longTasks.count} / ${toStatusHidden.longTasks.totalMs} ms; hidden→next-frame ${statusHiddenToNextFrame?.longTasks?.totalMs ?? "—"} ms in ${statusHiddenToNextFrame?.wallMs ?? "—"} ms wall; CDP task ${toStatusHidden.cdp?.taskMs ?? "—"} ms`);
  if (network.failed.length || network.httpErrors.length || errors.length) console.log(`  warnings: network failed ${network.failed.length}, HTTP errors ${network.httpErrors.length}, page errors ${errors.length}`);
  return result;
}

function gitInfo() {
  const runGit = (args) => {
    const result = spawnSync("git", args, { cwd: REPO, encoding: "utf8" });
    return result.status === 0 ? result.stdout.trim() : null;
  };
  return {
    commit: runGit(["rev-parse", "HEAD"]),
    shortCommit: runGit(["rev-parse", "--short", "HEAD"]),
    branch: runGit(["branch", "--show-current"]),
  };
}

const server = await startMeasuredServer();
console.log(`server ready ${server.startupMs ?? `warm/probe ${server.probeMs}`} ms (${server.reused ? "reuse" : "spawned"}, ${origin})`);
const browserInfo = await launchMeasuredBrowser();
console.log(`browser ready ${browserInfo.launchMs} ms${opts.userdir ? ` (persistent ${opts.userdir})` : ""}`);
if (browserInfo.persistent) await installLoadProbe(browserInfo.context);

const results = [];
let exitCode = 0;
try {
  for (let runIndex = 0; runIndex < runs; runIndex++) {
    let context = null;
    try {
      context = await browserInfo.newContext();
      if (!browserInfo.persistent) await installLoadProbe(context);
      results.push(await measurePageRun({ runIndex, context, server, browserInfo }));
    } catch (error) {
      exitCode = 1;
      results.push({ run: runIndex + 1, ok: false, error: String(error?.message ?? error), wallMs: {}, internalLoad: {}, pageMs: {}, mainThread: {} });
      console.error(`run ${runIndex + 1}: ${error?.message ?? error}`);
    } finally {
      if (browserInfo.persistent) {
        // Pages are closed below via context.pages(); closing the shared persistent context would
        // destroy the shader-cache browser process before later runs.
        for (const openPage of context?.pages?.() ?? []) {
          if (!openPage.isClosed() && openPage.url().startsWith(origin)) await openPage.close().catch(() => {});
        }
      } else if (context) {
        await context.close().catch(() => {});
      }
    }
  }
} finally {
  await browserInfo.close().catch(() => {});
  await server.stop().catch(() => {});
}

const summary = summariseLoadRuns(results);
summary.serverStartupMs = summariseNumbers([server.startupMs]);
summary.browserLaunchMs = summariseNumbers([browserInfo.launchMs]);
const report = {
  schema: LOADTIME_SCHEMA,
  created: new Date().toISOString(),
  input: {
    port,
    origin,
    runs,
    query,
    timeoutMs,
    serverTimeoutMs,
    includeReady,
    includeCriticalPath,
    persistentProfile: opts.userdir ?? null,
    profilerEnabled: !!opts.profile,
    reusedServer: !!opts["reuse-server"],
  },
  environment: {
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    cwd: process.cwd(),
    repo: REPO,
    git: gitInfo(),
    chrome: process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: "chrome" },
    viewport: VIEWPORT,
  },
  server,
  browser: {
    persistent: browserInfo.persistent,
    launchMs: browserInfo.launchMs,
    launchedAt: iso(browserInfo.launchedAtEpoch),
    userdir: opts.userdir ?? null,
  },
  summary,
  runs: results,
  notes: [
    "wallMs.statusHidden ist ab unmittelbar vor page.goto bis zum synchronen Setter status.hidden=true; statusHiddenObserved/statusHiddenNextFrame zeigen zusätzlich, wann Mutation-Observer bzw. ein späterer Frame die Änderung nach blockierender Erstausgabe sehen.",
    "internalLoad.visibleTotalMs ist unverändert relativ zum Beginn der Auswertung von src/main.ts und enthält weder HTML/Vite-Modulgraph noch Browser/Serverstart; zusammen mit statusHidden ergibt sich pageMs.inferredMainModuleStart.",
    "serverStartTo* enthält Serverstart, Gate, Browserlaunch und Seitenlauf und ist deshalb keine reine App-Metrik; die Komponenten stehen einzeln in server/browser/run.wallMs.",
    "vite.criticalPath ist die späteste statische Modulabhängigkeitskette anhand transformierter Vite-Imports und ResourceTiming; JavaScript-Ausführung ist separat über Longtasks/CDP zu lesen.",
    "waitingOrNonMainThreadMs ist Wallzeit minus CDP TaskDuration und enthält Warten, GPU/IPC, Browserarbeit und nicht erfasste kurze Tasks; es ist kein Idle-Beweis.",
  ],
};
if (results.some((run) => run.ok === false)) exitCode = 1;

const file = join(outdir, `loadtime-${timestamp()}-${process.pid}.json`);
writeJson(file, report);
writeJson(join(outdir, "latest.json"), report);
console.log(`\nJSON: ${file}`);
console.log(`latest: ${join(outdir, "latest.json")}`);
console.log(`summary: status hidden median ${summary.externalStatusHiddenMs.median ?? "—"} ms, next-frame median ${summary.externalStatusHiddenNextFrameMs.median ?? "—"} ms, internal visibleTotal median ${summary.internalVisibleTotalMs.median ?? "—"} ms, ready median ${summary.externalReadyMs.median ?? "—"} ms`);
if (exitCode) process.exitCode = exitCode;
