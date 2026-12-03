// Startup timing: how long until the world is visible (status overlay hidden) and fully streamed (__vr.ready).
//   node tools/qa/loadtime.mjs [--port 5197] [--runs 2] [--query "quality=high"]
// Starts its own Vite dev server (VR_GATE_CACHE_MS=30000) on a separate port so it never touches :5198/:5199.
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { join } from "node:path";
import { EXPLORE, VIEWPORT, parseArgs } from "./lib.mjs";

const opts = parseArgs(process.argv.slice(2), { dump: "value", port: "value", runs: "value", query: "value", profile: "value", userdir: "value" });
const port = Number(opts.port ?? 5197);
const origin = `http://127.0.0.1:${port}`;
const runs = Number(opts.runs ?? 2);

const up = () => fetch(`${origin}/slice.json`, { signal: AbortSignal.timeout(20_000) }).then((r) => r.ok, () => false);
const t0 = Date.now();
const child = spawn(process.execPath, [join(EXPLORE, "node_modules/vite/bin/vite.js"), "--port", String(port), "--strictPort", "--host", "127.0.0.1"], {
  cwd: EXPLORE, stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
  env: { ...process.env, VR_GATE_CACHE_MS: process.env.VR_GATE_CACHE_MS ?? "30000" },
});
let output = "";
child.stdout.on("data", (d) => { output += d; });
child.stderr.on("data", (d) => { output += d; });
while (!(await up())) {
  if (child.exitCode !== null) throw new Error(`Server beendet:\n${output}`);
  await new Promise((r) => setTimeout(r, 200));
}
console.log(`server ready ${Date.now() - t0} ms`);

const { chromium } = createRequire(join(EXPLORE, "package.json"))("playwright");
const launchArgs = {
  ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: "chrome" }), headless: false,
  args: [`--window-size=${VIEWPORT.width},${VIEWPORT.height}`, "--enable-unsafe-webgpu", "--ignore-gpu-blocklist", "--force-device-scale-factor=1",
    "--disable-background-timer-throttling", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows"],
};
// --userdir keeps Chrome's on-disk GPU shader cache between runs (closer to a real user profile than a fresh temp profile).
const persistent = opts.userdir ? await chromium.launchPersistentContext(opts.userdir, { ...launchArgs, viewport: VIEWPORT, deviceScaleFactor: 1 }) : undefined;
const browser = persistent ? { newContext: async () => persistent, close: () => persistent.close() } : await chromium.launch(launchArgs);
try {
  for (let run = 0; run < runs; run++) {
    const context = await browser.newContext({ viewport: VIEWPORT, deviceScaleFactor: 1 });
    if (!persistent || run === 0) await context.addInitScript(() => {
      const log = (window.__loadLog = []);
      const start = performance.now();
      const watch = () => {
        const status = document.querySelector("#status");
        if (!status) return requestAnimationFrame(watch);
        const note = () => log.push({ t: Math.round(performance.now() - start), text: status.hidden ? "<hidden>" : status.textContent });
        note();
        new MutationObserver(note).observe(status, { attributes: true, childList: true, characterData: true, subtree: true });
      };
      watch();
    });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(String(e)));
    page.on("console", (m) => { const t = m.text(); if (t.startsWith("[load]") || /valid|vertex buffer|WebGPU|GPU/i.test(t)) console.log("  [" + m.type() + "] " + t.slice(0, 400)); });
    const cdp = opts.profile ? await context.newCDPSession(page) : undefined;
    if (cdp) { await cdp.send("Profiler.enable"); await cdp.send("Profiler.setSamplingInterval", { interval: 1000 }); await cdp.send("Profiler.start"); }
    const start = Date.now();
    await page.goto(`${origin}/?${opts.query ?? ""}`, { waitUntil: "load" });
    await page.waitForFunction(() => document.querySelector("#status")?.hidden === true, null, { timeout: 300_000, polling: 50 });
    const visible = Date.now() - start;
    if (cdp) {
      const { profile } = await cdp.send("Profiler.stop");
      const { writeFileSync } = await import("node:fs");
      writeFileSync(opts.profile, JSON.stringify(profile));
      const byId = new Map(profile.nodes.map((n) => [n.id, n]));
      const self = new Map();
      const dt = profile.timeDeltas;
      profile.samples.forEach((id, i) => { const n = byId.get(id); const f = n.callFrame; const k = `${f.functionName || "(anon)"} ${f.url.split("/").pop().split("?")[0]}:${f.lineNumber}`; self.set(k, (self.get(k) ?? 0) + (dt[i] ?? 0) / 1000); });
      const byFile = new Map();
      for (const [k, v] of self) { const file = k.split(" ").slice(1).join(" ").split(":")[0] || k; byFile.set(file, (byFile.get(file) ?? 0) + v); }
      console.log("  self by file:", [...byFile].sort((a, b) => b[1] - a[1]).slice(0, 15).map(([k, v]) => `${k}=${Math.round(v)}`).join("  "));
      for (const [k, v] of [...self].sort((a, b) => b[1] - a[1]).slice(0, 30)) console.log(`   ${String(Math.round(v)).padStart(7)} ms  ${k}`);
    }
    await page.waitForFunction(() => window.__vr?.ready === true, null, { timeout: 300_000, polling: 100 });
    const ready = Date.now() - start;
    const pipelog = await page.evaluate(() => window.__pipelog);
    if (pipelog) { const { writeFileSync } = await import("node:fs"); writeFileSync(join(process.env.TEMP, "pipelog.json"), JSON.stringify(pipelog)); console.log(`  pipelog: ${pipelog.length} entries`); }
    if (opts.dump) {
      const shaders = await page.evaluate(() => {
        const p = window.__renderer?._pipelines;
        if (!p) return null;
        return { pipelines: p.caches.size, vertex: [...p.programs.vertex.keys()], fragment: [...p.programs.fragment.keys()] };
      });
      const { mkdirSync, writeFileSync } = await import("node:fs");
      mkdirSync(opts.dump, { recursive: true });
      if (shaders) {
        shaders.vertex.forEach((code, i) => writeFileSync(join(opts.dump, `v${String(i).padStart(3, "0")}.wgsl`), code));
        shaders.fragment.forEach((code, i) => writeFileSync(join(opts.dump, `f${String(i).padStart(3, "0")}.wgsl`), code));
        console.log(`  dump: ${shaders.pipelines} pipelines, ${shaders.vertex.length} vertex, ${shaders.fragment.length} fragment programs`);
      }
    }
    const info = await page.evaluate(() => ({
      log: window.__loadLog,
      backend: window.__vr.stats().backend,
      adapter: window.__vr.stats().adapter?.description,
      load: window.__vr.stats().load,
      resources: performance.getEntriesByType("resource").map((e) => ({ n: e.name.replace(location.origin, ""), s: Math.round(e.startTime), d: Math.round(e.duration), b: e.transferSize })),
    }));
    console.log(`\nrun ${run + 1}: visible ${visible} ms, ready ${ready} ms (${info.backend} ${info.adapter ?? ""})`);
    for (const { t, text } of info.log) console.log(`  ${String(t).padStart(6)} ms  ${text}`);
    if (info.load) console.log("  stages:", JSON.stringify(info.load));
    const slow = info.resources.sort((a, b) => b.d - a.d).slice(0, 12);
    for (const r of slow) console.log(`  res ${String(r.d).padStart(6)} ms @${String(r.s).padStart(6)}  ${(r.b / 1024).toFixed(0).padStart(6)} KiB  ${r.n}`);
    console.log(`  resources: ${info.resources.length}, last end ${Math.max(...info.resources.map((r) => r.s + r.d))} ms`);
    if (errors.length) console.log("  errors:", errors.join(" | "));
    if (!persistent) await context.close();
    else await page.close();
  }
} finally {
  await browser.close();
  spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
}
