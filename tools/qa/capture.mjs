// One command for all comparison images (GRAFIK_PLAN.md 6, step 2):
//   node tools/qa/capture.mjs [--run <name>] [--only G1,F2] [--quality high] [--extra "cascades=2&noreflection=1"] [--seq] [--webgl] [--timeout <s>] [--no-reuse]
// Output: C:\Users\<you>\devin-screenshots\violet-reach\<run>\ — <id>.png, <id>_compare.jpg, metrics.json, index.json,
// with --seq also seq_<id>/NNN.png + <id>.mp4 for the walk/fly frame sequences.
// Still bookmarks reuse one app page by default after a full streaming/LOD reset; --no-reuse restores the legacy fresh-page behaviour.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  REPO, appURL, bookmarks, camParam, canonicalQueryKey, ensureServer, interpolateKeys, launchChrome, openApp, parseArgs, parseExtraQuery,
  runDir, runPython, timestamp, validateBackend, waitReady,
} from "./lib.mjs";

const args = parseArgs(process.argv.slice(2), { run: "value", only: "value", quality: "value", tonemapping: "value", exposure: "value", extra: "value", seq: "flag", webgl: "flag", timeout: "value", reuse: "flag", "no-reuse": "flag" });
if (args.reuse && args["no-reuse"]) { console.error("--reuse und --no-reuse schließen sich aus"); process.exit(2); }
const reuseStills = !args["no-reuse"];
const quality = args.quality ?? "high";
const run = args.run ?? timestamp();
const timeout = Number(args.timeout ?? 180) * 1000;
const doc = bookmarks();
const only = args.only ? new Set(args.only.split(",").map((s) => s.trim()).filter(Boolean)) : undefined;
const selected = doc.bookmarks.filter((b) => !only || only.has(b.id));
if (only) for (const id of only) if (!doc.bookmarks.some((b) => b.id === id)) { console.error(`Unbekanntes Lesezeichen: ${id}`); process.exit(2); }
const dir = runDir(run);
const index = {
  run, created: new Date().toISOString(), quality, tonemapping: args.tonemapping ?? null, exposure: args.exposure ?? null, webgl: !!args.webgl,
  valid: null, backend: null, adapter: null,
  reuse: { stills: reuseStills, explicit: !!args.reuse, supported: null, pages: 0, reused: 0, fallbacks: [] },
  bookmarks: [], sequences: [], errors: [],
};
const writeIndex = () => writeFileSync(join(dir, "index.json"), JSON.stringify(index, null, 2) + "\n");
const extraQuery = parseExtraQuery(args.extra ?? "");
const query = (pose, fov) => ({ ...extraQuery, hud: 0, freeze: 1, cam: camParam(pose), agl: 1, fov, quality, tonemapping: args.tonemapping, exposure: args.exposure, webgl: args.webgl ? 1 : undefined });
const pick = (s) => ({
  quality: s.quality, ready: s.ready, stableFrames: s.stableFrames, frozen: s.frozen,
  triangles: s.triangles, drawCalls: s.drawCalls, textureBytes: s.textureBytes, textureBytesThree: s.textureBytesThree,
  textures: s.textures, geometries: s.geometries,
  terrain: s.terrain, assets: s.assets, grass: s.grass, farveg: s.farveg, reflection: s.reflection, camera: s.camera,
});

console.log(`Lauf ${run} → ${dir}`);
const server = await ensureServer();
const { browser, context } = await launchChrome();
let exitCode = 0;

async function checkBackend(page) {
  const stats = await page.evaluate(() => window.__vr.stats());
  const check = validateBackend(stats, !!args.webgl);
  index.backend = stats.backend;
  index.adapter = stats.adapter;
  index.valid = check.valid;
  index.renderer = check.valid ? check.label : `UNGÜLTIG: ${check.reason}`;
  if (!check.valid) throw Object.assign(new Error(`Lauf UNGÜLTIG: ${check.reason}`), { invalid: true });
  return check;
}

let reusePage = null;
async function closeReusePage() {
  const current = reusePage;
  reusePage = null;
  if (current && !current.page.isClosed()) await current.page.close().catch(() => {});
}

function angleDifference(a, b) {
  return Math.abs(Math.atan2(Math.sin(a - b), Math.cos(a - b)));
}

function assertCaptureState(stats, bookmark, fov) {
  const problems = [];
  const camera = stats.camera ?? {};
  if (stats.ready !== true) problems.push("ready ist nicht true");
  if (!stats.terrain?.complete || stats.terrain.pending || stats.terrain.failed) {
    problems.push(`Terrain unvollständig: ${JSON.stringify(stats.terrain)}`);
  }
  if (Math.abs((camera.x ?? NaN) - bookmark.x) > 0.02 || Math.abs((camera.z ?? NaN) - bookmark.z) > 0.02) {
    problems.push(`x/z ist ${camera.x},${camera.z} statt ${bookmark.x},${bookmark.z}`);
  }
  if (camera.agl === null || camera.agl === undefined || Math.abs(camera.agl - bookmark.agl) > 0.025) {
    problems.push(`agl ist ${camera.agl} statt ${bookmark.agl}`);
  }
  if (angleDifference(camera.yaw ?? NaN, bookmark.yaw) > 0.0001 || Math.abs((camera.pitch ?? NaN) - bookmark.pitch) > 0.0001) {
    problems.push(`yaw/pitch ist ${camera.yaw}/${camera.pitch} statt ${bookmark.yaw}/${bookmark.pitch}`);
  }
  if (Math.abs((camera.fov ?? NaN) - fov) > 0.001) problems.push(`fov ist ${camera.fov} statt ${fov}`);
  if (stats.grass && !stats.grass.suspended && stats.grass.pendingVisible) problems.push(`Gras pendingVisible=${stats.grass.pendingVisible}`);
  const occlusion = stats.farveg?.occlusion;
  if (occlusion && (occlusion.building || !occlusion.ready || occlusion.pendingBatches !== 0 || (occlusion.centreDistance ?? Infinity) > 6.5)) {
    problems.push(`Farveg-Horizont unvollständig: ${JSON.stringify(occlusion)}`);
  }
  if (problems.length) throw new Error(`Capture-Zustand ungültig: ${problems.join("; ")}`);
}

async function teleportCapturePage(page, bookmark, timeout) {
  const supported = await page.evaluate(() => window.__vr?.canResetStreaming === true);
  if (!supported) throw new Error("die App unterstützt resetStreaming nicht");
  await page.evaluate((pose) => window.__vr.setCamera(pose.x, pose.agl, pose.z, pose.yaw, pose.pitch, { agl: true, resetStreaming: true }), {
    x: bookmark.x, agl: bookmark.agl, z: bookmark.z, yaw: bookmark.yaw, pitch: bookmark.pitch,
  });
  await waitReady(page, timeout, bookmark.id);
}

try {
  const jobs = [];
  for (const b of selected) {
    const t0 = Date.now();
    const q = query(b, b.fov ?? 57);
    const key = canonicalQueryKey(q, ["cam"]);
    let page;
    let reused = false;
    try {
      if (reuseStills && reusePage?.key === key) {
        try {
          await teleportCapturePage(reusePage.page, b, timeout);
          page = reusePage.page;
          reused = true;
        } catch (error) {
          const message = String(error.message ?? error);
          index.reuse.fallbacks.push({ id: b.id, error: message });
          console.error(`${b.id}: Wiederverwendung fehlgeschlagen (${message}) — frische Seite`);
          await closeReusePage();
        }
      } else if (reusePage && reusePage.key !== key) {
        // fov/quality/extra and every other non-pose query value are part of the key.
        await closeReusePage();
      }

      if (!page) {
        ({ page } = await openApp(context, q, { timeout, label: b.id }));
        if (reuseStills) {
          const supported = await page.evaluate(() => window.__vr?.canResetStreaming === true).catch(() => false);
          if (index.reuse.supported === null) {
            index.reuse.supported = supported;
            if (!supported) console.warn("App unterstützt resetStreaming nicht; Still-Lesezeichen laufen im Legacy-Modus");
          }
          if (supported) {
            reusePage = { page, key };
            index.reuse.pages++;
          }
        }
      }
      // A freshly loaded page still carries spawn-to-bookmark hysteresis. In reuse mode even the
      // first bookmark is re-set once through the same cold-reset path, so every still has the
      // same order-independent streaming state instead of mixing two capture semantics.
      if (reuseStills && reusePage?.page === page && !reused) await teleportCapturePage(page, b, timeout);
      if (index.valid === null) console.log((await checkBackend(page)).label);
      await page.evaluate(() => window.__vr.frame());
      const stats = await page.evaluate(() => window.__vr.stats());
      assertCaptureState(stats, b, b.fov ?? 57);
      const file = join(dir, `${b.id}.png`);
      await page.screenshot({ path: file, type: "png" });
      const ref = (b.references ?? []).map((r) => join(REPO, r)).find((p) => existsSync(p));
      jobs.push({ id: b.id, reference: ref ?? null, game: file, compare: join(dir, `${b.id}_compare.jpg`), label: `${b.id} · ${b.label} · ${quality} · ${stats.backend}` });
      index.bookmarks.push({ id: b.id, label: b.label, url: appURL(q), queryKey: key, requested: { x: b.x, z: b.z, agl: b.agl, yaw: b.yaw, pitch: b.pitch, fov: b.fov ?? 57 }, references: b.references ?? [], image: `${b.id}.png`, compare: `${b.id}_compare.jpg`, stats: pick(stats), reused, seconds: (Date.now() - t0) / 1000 });
      if (reused) index.reuse.reused++;
      console.log(`${b.id}: ${b.id}.png (${((Date.now() - t0) / 1000).toFixed(1)} s, ${reused ? "reuse" : "frisch"}, ${stats.triangles.toLocaleString("de-DE")} Dreiecke, ${stats.drawCalls} Draws)`);
    } catch (error) {
      if (error.invalid) throw error;
      exitCode = 1;
      index.errors.push({ id: b.id, error: String(error.message ?? error) });
      console.error(`${b.id}: FEHLER ${error.message ?? error}`);
      if (reusePage?.page === page) await closeReusePage();
    } finally {
      if ((!reusePage || reusePage.page !== page) && page && !page.isClosed()) await page.close().catch(() => {});
    }
  }
  await closeReusePage();

  if (args.seq) {
    for (const seq of doc.sequences) {
      const t0 = Date.now();
      const sub = join(dir, `seq_${seq.id}`);
      mkdirSync(sub, { recursive: true });
      const frames = Math.round(seq.seconds * seq.fps);
      let page;
      try {
        ({ page } = await openApp(context, query(seq.keys[0], seq.fov ?? 57), { timeout, label: `seq ${seq.id}` }));
        if (index.valid === null) console.log((await checkBackend(page)).label);
        const perStep = Math.max(1, Math.round(60 / seq.fps)); // render as many frames per step as a 60-Hz display would
        const poses = [];
        for (let i = 0; i < frames; i++) {
          const p = interpolateKeys(seq.keys, i / seq.fps);
          await page.evaluate((p) => window.__vr.setCamera(p.x, p.agl, p.z, p.yaw, p.pitch, { agl: true }), p);
          for (let k = 0; k < perStep; k++) await page.evaluate(() => window.__vr.frame());
          await page.screenshot({ path: join(sub, `${String(i).padStart(3, "0")}.png`), type: "png" });
          poses.push(p);
        }
        const mp4 = join(dir, `${seq.id}.mp4`);
        const ff = spawnSync("ffmpeg", ["-y", "-loglevel", "error", "-framerate", String(seq.fps), "-i", join(sub, "%03d.png"), "-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", "18", mp4], { encoding: "utf8" });
        if (ff.status !== 0) throw new Error(`ffmpeg: ${ff.stderr || ff.error}`);
        index.sequences.push({ id: seq.id, label: seq.label, frames, fps: seq.fps, folder: `seq_${seq.id}`, video: `${seq.id}.mp4`, framesPerStep: perStep, poses });
        console.log(`Folge ${seq.id}: ${frames} Bilder + ${seq.id}.mp4 (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
      } catch (error) {
        if (error.invalid) throw error;
        exitCode = 1;
        index.errors.push({ id: `seq_${seq.id}`, error: String(error.message ?? error) });
        console.error(`Folge ${seq.id}: FEHLER ${error.message ?? error}`);
      } finally {
        await page?.close();
      }
    }
  }

  if (jobs.length) {
    const spec = join(dir, "compare_jobs.json");
    writeFileSync(spec, JSON.stringify({ metrics: join(dir, "metrics.json"), jobs }, null, 2));
    await runPython([join(REPO, "tools/qa/compare.py"), spec]);
  }
} catch (error) {
  exitCode = error.invalid ? 3 : 1;
  index.errors.push({ id: "run", error: String(error.message ?? error) });
  console.error(error.message ?? error);
} finally {
  writeIndex();
  await browser.close();
  await server.stop();
}
console.log(exitCode === 0 ? `Fertig: ${dir}` : `Mit Fehlern beendet (Exit ${exitCode}): ${dir}`);
process.exit(exitCode);
