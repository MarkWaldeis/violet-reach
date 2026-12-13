// Shared helpers for capture.mjs and bench.mjs: QA server on :5198, real Chrome via Playwright, __vr access.
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
export const EXPLORE = join(REPO, "web/explore");
export const PORT = 5198; // 5199 belongs to "Violet Reach starten.bat" — never use it here.
export const ORIGIN = `http://127.0.0.1:${PORT}`;
export const SHOTS = join(homedir(), "devin-screenshots", "violet-reach");
export const VIEWPORT = { width: 1920, height: 1080 };

export const readJSON = (path) => JSON.parse(readFileSync(path, "utf8"));
export const bookmarks = () => readJSON(join(REPO, "world/bookmarks.json"));

export function parseArgs(argv, spec) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith("--")) throw new Error(`Unbekanntes Argument: ${arg}`);
    const key = arg.slice(2);
    if (!(key in spec)) throw new Error(`Unbekannte Option --${key} (erlaubt: ${Object.keys(spec).map((k) => `--${k}`).join(", ")})`);
    if (spec[key] === "flag") out[key] = true;
    else {
      const value = argv[++i];
      if (value === undefined || value.startsWith("--")) throw new Error(`--${key} braucht einen Wert`);
      out[key] = value;
    }
  }
  return out;
}

/** Adds one decoded query value without collapsing repeated keys. */
export function appendQueryValue(out, key, item) {
  if (out[key] === undefined) out[key] = item;
  else if (Array.isArray(out[key])) out[key].push(item);
  else out[key] = [out[key], item];
  return out;
}

/** Converts iterable URLSearchParams entries to an object while preserving repeated keys and their order. */
export function queryObjectFromEntries(entries) {
  const out = {};
  for (const [key, item] of entries) appendQueryValue(out, key, item);
  return out;
}

/**
 * Parses a query string without losing repeated keys. Single values stay strings;
 * repeated values become arrays in their original order (stringifyQuery/appURL serialise those back
 * to repeated parameters, e.g. repeated qaPlacement entries).
 */
export function parseExtraQuery(value = "") {
  return queryObjectFromEntries(new URLSearchParams(value));
}

/** Serialises a query object exactly like appURL, but without origin/question-mark. */
export function stringifyQuery(query) {
  const q = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === false) continue;
    for (const item of Array.isArray(value) ? value : [value]) q.append(key, String(item));
  }
  return q.toString();
}

/**
 * Stable key for the part of a QA URL that cannot be changed safely in a running app.
 * Keys are order-insensitive; repeated values keep their order. Values omitted by
 * appURL (undefined/false) are omitted here as well. `cam` is normally excluded
 * because __vr.setCamera can change the pose without reloading the world.
 */
export function canonicalQueryKey(query, omit = []) {
  const skipped = new Set(omit);
  const entries = [];
  for (const key of Object.keys(query).sort()) {
    if (skipped.has(key)) continue;
    const raw = query[key];
    const values = (Array.isArray(raw) ? raw : [raw]).filter((value) => value !== undefined && value !== false).map(String);
    if (values.length) entries.push([key, values]);
  }
  return JSON.stringify(entries);
}

export function timestamp(date = new Date()) {
  const p = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}-${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}`;
}

export function runDir(name) {
  if (!/^[\w.-]+$/.test(name)) throw new Error(`Ungültiger Laufname: ${name}`);
  const dir = join(SHOTS, name);
  mkdirSync(dir, { recursive: true });
  return dir;
}

async function serverUp() {
  try {
    const response = await fetch(`${ORIGIN}/slice.json`, { signal: AbortSignal.timeout(3000) });
    return response.ok;
  } catch {
    return false;
  }
}

/** Starts the Vite dev server on :5198 unless one already answers; returns a stop() that only stops our own process. */
export async function ensureServer(log = console.log) {
  if (await serverUp()) {
    log(`Prüfserver läuft bereits auf ${ORIGIN}`);
    return { stop: async () => {} };
  }
  log(`Starte Prüfserver auf ${ORIGIN} …`);
  const child = spawn(process.execPath, [join(EXPLORE, "node_modules/vite/bin/vite.js"), "--port", String(PORT), "--strictPort", "--host", "127.0.0.1"], {
    cwd: EXPLORE, stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
    env: { ...process.env, VR_GATE_CACHE_MS: process.env.VR_GATE_CACHE_MS ?? "30000" },
  });
  let output = "";
  child.stdout.on("data", (d) => { output += d; });
  child.stderr.on("data", (d) => { output += d; });
  const exited = new Promise((r) => child.once("exit", r));
  const deadline = Date.now() + 60_000;
  while (!(await serverUp())) {
    if (child.exitCode !== null) throw new Error(`Prüfserver beendet (Port ${PORT} belegt?):\n${output}`);
    if (Date.now() > deadline) { child.kill(); throw new Error(`Prüfserver antwortet nicht nach 60 s:\n${output}`); }
    await new Promise((r) => setTimeout(r, 300));
  }
  return {
    stop: async () => {
      if (child.exitCode !== null) return;
      if (process.platform === "win32") spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
      else child.kill();
      await Promise.race([exited, new Promise((r) => setTimeout(r, 5000))]);
    },
  };
}

/** Real Chrome, headed, so the RX 6600 renders (no Playwright browser download). */
export async function launchChrome({ uhd = false } = {}) {
  const viewport = uhd ? { width: 2560, height: 1440 } : VIEWPORT;
  const deviceScaleFactor = uhd ? 1.5 : 1;
  const { chromium } = createRequire(join(EXPLORE, "package.json"))("playwright");
  const browser = await chromium.launch({
    ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: "chrome" }),
    headless: false,
    args: [
      `--window-size=${viewport.width},${viewport.height}`, "--window-position=0,0",
      "--enable-unsafe-webgpu", "--ignore-gpu-blocklist", "--force-device-scale-factor=1",
      "--disable-background-timer-throttling", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows",
      // Without this, Windows' native occlusion tracking hides a covered QA window and throttles rAF to 1 Hz.
      "--disable-features=CalculateNativeWinOcclusion",
      "--enable-precise-memory-info",
    ],
  });
  const context = await browser.newContext({ viewport, deviceScaleFactor });
  return { browser, context };
}

/** The quality tier can cap the browser DPR. Check the actual output, not just the requested viewport. */
export async function measureDisplay(page, uhd) {
  const display = await page.evaluate(() => {
    const canvas = document.querySelector("#stage canvas");
    return { viewport: `${innerWidth}x${innerHeight}`, deviceScaleFactor: devicePixelRatio, drawingBuffer: `${canvas.width}x${canvas.height}` };
  });
  if (uhd && display.drawingBuffer !== "3840x2160") {
    throw new Error(`--uhd: ${display.drawingBuffer} statt 3840x2160. High oder Ultra verwenden.`);
  }
  return display;
}

export function appURL(query) {
  return `${ORIGIN}/?${stringifyQuery(query)}`;
}

/** Opens the app and waits for __vr (and optionally __vr.ready) with a clear timeout message. */
export async function openApp(context, query, { ready = true, timeout = 180_000, label = "" } = {}) {
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("console", (m) => { if (m.type() === "error" && !m.location()?.url?.endsWith("/favicon.ico")) errors.push(m.text()); });
  try {
    await page.goto(appURL(query), { waitUntil: "load" });
    try {
      await page.waitForFunction(() => !!window.__vr, null, { timeout, polling: 250 });
    } catch {
      const status = await page.locator("#status").textContent().catch(() => "");
      throw new Error(`${label} __vr erscheint nicht (Status: "${status}"; Fehler: ${errors.join(" | ") || "keine"})`);
    }
    if (ready) await waitReady(page, timeout, label);
    return { page, errors };
  } catch (error) {
    // A failed open must not leave a hidden GPU-rendering tab behind; callers cannot close
    // the page because openApp never returns it in this path.
    await page.close().catch(() => {});
    throw error;
  }
}

export async function waitReady(page, timeout = 180_000, label = "") {
  try {
    await page.waitForFunction(() => window.__vr?.ready === true, null, { timeout, polling: 200 });
  } catch {
    const s = await page.evaluate(() => { const s = window.__vr?.stats(); return s && { terrain: s.terrain, stableFrames: s.stableFrames, camera: s.camera, assets: s.assets }; }).catch(() => null);
    throw new Error(`${label} __vr.ready nach ${Math.round(timeout / 1000)} s nicht erreicht. Zustand: ${JSON.stringify(s)}`);
  }
}

/** A run is only valid on WebGPU with the expected GPU (AMD by default), unless explicitly started as WebGL2. */
export function validateBackend(stats, webgl) {
  const a = stats.adapter ?? {};
  const text = `${a.vendor} ${a.architecture} ${a.device} ${a.description}`.toLowerCase();
  if (webgl) {
    if (stats.backend !== "WebGL2") return { valid: false, reason: `--webgl angefordert, aber Backend ist ${stats.backend}` };
    return { valid: true, label: "WebGL2 (explizit, nicht vergleichbar mit WebGPU-Messungen)" };
  }
  if (stats.backend !== "WebGPU") return { valid: false, reason: `Backend ist ${stats.backend}, nicht WebGPU` };
  const adapterPattern = process.env.VR_QA_ADAPTER_REGEX ?? "amd|ati|radeon|rdna";
  if (!new RegExp(adapterPattern).test(text)) return { valid: false, reason: `Adapter passt nicht zu /${adapterPattern}/: ${JSON.stringify(a)}` };
  return { valid: true, label: `WebGPU · ${a.vendor} ${a.architecture} ${a.description}`.trim() };
}

/** Linear interpolation of a key list [{t, ...numbers}] at time t (seconds); yaw is unwrapped along the shortest turn. */
export function interpolateKeys(keys, t) {
  if (t <= keys[0].t) return { ...keys[0] };
  for (let i = 1; i < keys.length; i++) {
    const a = keys[i - 1], b = keys[i];
    if (t <= b.t) {
      const u = (t - a.t) / (b.t - a.t);
      const out = {};
      for (const k of ["x", "z", "agl", "yaw", "pitch"]) {
        let bv = b[k];
        if (k === "yaw") bv = a.yaw + Math.atan2(Math.sin(b.yaw - a.yaw), Math.cos(b.yaw - a.yaw));
        out[k] = a[k] + (bv - a[k]) * u;
      }
      out.t = t;
      return out;
    }
  }
  return { ...keys.at(-1) };
}

export function camParam(b) {
  const r = (n) => Math.round(n * 10000) / 10000;
  return [b.x, b.agl, b.z, b.yaw, b.pitch].map(r).join(",");
}

export function runPython(args, log = console.log) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn("python", args, { cwd: REPO, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let err = "";
    child.stdout.on("data", (d) => log(String(d).trimEnd()));
    child.stderr.on("data", (d) => { err += d; });
    child.on("error", reject);
    child.on("exit", (code) => code === 0 ? resolvePromise() : reject(new Error(`python ${args[0]} Exit ${code}:\n${err}`)));
  });
}
