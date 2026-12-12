import { existsSync, readdirSync, readFileSync, statSync, createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { pipeline } from "node:stream/promises";
import { createGzip } from "node:zlib";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const json = (path) => JSON.parse(readFileSync(path, "utf8"));
const execFileAsync = promisify(execFile);

function gateCheck(repo) {
  const vr = resolve(repo, "tools/vr.py");
  let missing;
  for (const [cmd, args] of [["python3", []], ["python", []], ["py", ["-3"]]]) {
    try {
      return execFileSync(cmd, [...args, vr, "check"], { cwd: repo, stdio: "pipe" });
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      missing = error;
    }
  }
  throw missing;
}

async function gateCheckAsync(repo) {
  const vr = resolve(repo, "tools/vr.py");
  let missing;
  for (const [cmd, args] of [["python3", []], ["python", []], ["py", ["-3"]]]) {
    try {
      return await execFileAsync(cmd, [...args, vr, "check"], { cwd: repo });
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      missing = error;
    }
  }
  throw missing;
}

function scanWorldFiles(repo) {
  const files = new Map();
  const terrain = resolve(repo, "world/terrain/runtime");
  for (const name of readdirSync(terrain)) {
    if (name === "manifest.json" || /^\d+_\d+\.r16$/.test(name)) files.set(`terrain/${name}`, resolve(terrain, name));
  }
  for (const name of ["hydrology", "slice", "placements"]) files.set(`${name}.json`, resolve(repo, `world/${name}.json`));
  const assetManifest = resolve(repo, "web/public/assets/manifest.json");
  if (existsSync(assetManifest)) files.set("assets/manifest.json", assetManifest);
  const ids = new Set(json(resolve(repo, "world/placements.json")).placements.map((p) => p.asset));
  for (const category of readdirSync(resolve(repo, "assets"), { withFileTypes: true })) {
    if (!category.isDirectory()) continue;
    const folder = resolve(repo, "assets", category.name);
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      if (!entry.isDirectory() || !ids.has(entry.name)) continue;
      const asset = resolve(folder, entry.name);
      const meta = json(resolve(asset, "asset.json"));
      if (!["exported", "in_game"].includes(meta.status)) throw new Error(`${entry.name}: not exported/in_game`);
      files.set(`assets/${entry.name}.glb`, resolve(asset, "export", `${entry.name}.glb`));
      ids.delete(entry.name);
    }
  }
  if (ids.size) throw new Error(`Unshippable placements: ${[...ids]}`);
  return files;
}

export function worldFiles(repo = root) {
  gateCheck(repo);
  return scanWorldFiles(repo);
}

/**
 * Interactive player & aircraft GLBs staged outside `assets/` and `web/` so they
 * remain cleanly separated from the landscape asset-gate while still shipping in dev & build.
 */
export function playerAssetFiles(repo = root) {
  const files = new Map();
  const candidates = [
    ["player/fps_viewmodel.glb", resolve(repo, "fps_assets/export/fps_viewmodel.glb")],
    ["player/transporter.glb", resolve(repo, "Flugzeug/export/Transporter_GameReady_LOD1.glb")],
    ["player/flight-fx.glb", resolve(repo, "Flugzeug/export/Transporter_FlightFX.glb")],
  ];
  for (const [name, path] of candidates) {
    if (existsSync(path)) files.set(name, path);
  }
  return files;
}

/** Async middleware variant: the Python gate still has veto power, but does not block Node's event loop. */
export async function worldFilesAsync(repo = root) {
  await gateCheckAsync(repo);
  return scanWorldFiles(repo);
}

function matchesETag(header, etag) {
  if (!header) return false;
  return header.split(",").map((value) => value.trim()).some((value) => value === "*" || value === etag || value === etag.replace(/^W\//, ""));
}

export function worldContent() {
  let building = false;
  return {
    name: "gated-world-content",
    configResolved(config) { building = config.command === "build"; },
    configureServer(server) {
      // Revalidate on each request so a changed approval never keeps shipping in dev.
      // VR_GATE_CACHE_MS (opt-in, used by tools/qa) reuses a passed gate check for that long.
      // The async gate and in-flight dedupe keep the Node event loop free even when TTL is zero.
      const ttl = Math.max(0, Number(process.env.VR_GATE_CACHE_MS) || 0);
      let cached = { files: undefined, at: -Infinity };
      let pending;
      const files = () => {
        if (ttl && cached.files && Date.now() - cached.at < ttl) return Promise.resolve(cached.files);
        if (pending) return pending;
        pending = worldFilesAsync()
          .then((resolved) => {
            cached = { files: resolved, at: Date.now() };
            return resolved;
          })
          .finally(() => { pending = undefined; });
        return pending;
      };
      // Start the Python gate during Vite startup instead of inside the first terrain/asset request.
      void files().catch(() => {});
      const playerFiles = playerAssetFiles();
      server.middlewares.use(async (req, res, next) => {
        const name = decodeURIComponent((req.url ?? "").split("?")[0]).replace(/^\//, "");
        if (name.startsWith("player/")) {
          const path = playerFiles.get(name);
          if (!path) { res.statusCode = 404; res.end(); return; }
          try {
            const info = await stat(path);
            const etag = `W/"${info.size}-${Math.trunc(info.mtimeMs)}"`;
            res.setHeader("ETag", etag);
            res.setHeader("Cache-Control", "no-cache");
            if (matchesETag(req.headers["if-none-match"], etag)) {
              res.statusCode = 304;
              res.end();
              return;
            }
            res.setHeader("Content-Type", "model/gltf-binary");
            res.setHeader("Content-Length", info.size);
            if (req.method === "HEAD") res.end();
            else await pipeline(createReadStream(path), res);
          } catch (error) {
            if (res.headersSent) { res.destroy(error); return; }
            res.statusCode = 500;
            res.end(String(error));
          }
          return;
        }
        if (!/^(terrain\/|assets\/|hydrology\.json$|slice\.json$|placements\.json$)/.test(name)) return next();
        try {
          const path = (await files()).get(name);
          if (!path) { res.statusCode = 404; res.end(); return; }
          const info = await stat(path);
          const etag = `W/"${info.size}-${Math.trunc(info.mtimeMs)}"`;
          res.setHeader("ETag", etag);
          res.setHeader("Cache-Control", "no-cache");
          res.setHeader("Vary", "Accept-Encoding");
          if (matchesETag(req.headers["if-none-match"], etag)) {
            res.statusCode = 304;
            res.end();
            return;
          }

          res.setHeader("Content-Type", name.endsWith(".json") ? "application/json" : "application/octet-stream");
          const compressible = name.endsWith(".json") || name.endsWith(".r16");
          const acceptsGzip = /\bgzip\b/i.test(String(req.headers["accept-encoding"] ?? ""));
          const source = createReadStream(path);
          if (compressible && acceptsGzip && req.method !== "HEAD") {
            // Level 1 keeps localhost CPU cost low while removing most of the JSON/R16 transfer bytes.
            res.setHeader("Content-Encoding", "gzip");
            await pipeline(source, createGzip({ level: 1 }), res);
          } else {
            res.setHeader("Content-Length", info.size);
            if (req.method === "HEAD") res.end();
            else await pipeline(source, res);
          }
        } catch (error) {
          if (res.headersSent) {
            res.destroy(error);
            return;
          }
          res.statusCode = 500;
          res.end(String(error));
        }
      });
    },
    buildStart() {
      if (!building) return;
      for (const [fileName, path] of worldFiles()) {
        this.addWatchFile(path);
        this.emitFile({ type: "asset", fileName, source: readFileSync(path) });
      }
      for (const [fileName, path] of playerAssetFiles()) {
        this.addWatchFile(path);
        this.emitFile({ type: "asset", fileName, source: readFileSync(path) });
      }
    },
  };
}
