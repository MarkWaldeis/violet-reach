// Offline LOD2 waterline-contour extractor. First validation/debug step: decode approved
// meshopt GLBs, apply exact single-placement transforms and emit top-down SVG segment plots.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NodeIO } from '../../web/node_modules/@gltf-transform/core/dist/index.js';
import { ALL_EXTENSIONS } from '../../web/node_modules/@gltf-transform/extensions/dist/index.js';
import { MeshoptDecoder } from '../../web/node_modules/meshoptimizer/index.js';
import { Euler, Matrix4, Quaternion, Vector3 } from '../../web/node_modules/three/build/three.module.js';

const ROOT = resolve(fileURLToPath(new URL('../../', import.meta.url)));
const OUT = process.env.VR_WATERLINE_OUT ?? join(process.env.USERPROFILE ?? ROOT, 'devin-screenshots', 'violet-reach', 'waterline-debug');
const WATER_Y = Number(process.env.VR_WATER_Y ?? 180.03);
const terrainMeta = JSON.parse(readFileSync(join(ROOT, 'world/terrain/terrain.json'), 'utf8'));
const [minX, minZ] = terrainMeta.extent;
const hRange = terrainMeta.h_max - terrainMeta.h_min;
const tileCache = new Map();
function rawHeight(ix, iz) {
  const tx = Math.floor(ix / 256), tz = Math.floor(iz / 256), lx = ix - tx * 256, lz = iz - tz * 256;
  if (tx < 0 || tz < 0 || tx >= 16 || tz >= 16) return undefined;
  const key = `${tx}_${tz}`;
  if (!tileCache.has(key)) tileCache.set(key, readFileSync(join(ROOT, 'world/terrain/runtime', `${key}.r16`)));
  const b = tileCache.get(key), o = (lz * 257 + lx) * 2;
  return terrainMeta.h_min + b.readUInt16LE(o) / 65535 * hRange;
}
function heightAt(x, z) {
  const gx = (x - minX) / terrainMeta.spacing, gz = (z - minZ) / terrainMeta.spacing;
  const ix = Math.floor(gx), iz = Math.floor(gz), fx = gx - ix, fz = gz - iz;
  const h00 = rawHeight(ix, iz), h10 = rawHeight(ix + 1, iz), h01 = rawHeight(ix, iz + 1), h11 = rawHeight(ix + 1, iz + 1);
  if ([h00, h10, h01, h11].some((v) => v === undefined)) throw new Error(`terrain outside tiles at ${x},${z}`);
  return (h00 * (1 - fx) + h10 * fx) * (1 - fz) + (h01 * (1 - fx) + h11 * fx) * fz;
}
function normalizedArray(accessor) {
  const a = accessor.getArray();
  if (!accessor.getNormalized()) return a;
  if (a instanceof Int16Array) return Array.from(a, (v) => Math.max(-1, v / 32767));
  if (a instanceof Uint16Array) return Array.from(a, (v) => v / 65535);
  if (a instanceof Int8Array) return Array.from(a, (v) => Math.max(-1, v / 127));
  if (a instanceof Uint8Array) return Array.from(a, (v) => v / 255);
  return a;
}
function nodeMatrix(node) {
  const [tx, ty, tz] = node.getTranslation(), [qx, qy, qz, qw] = node.getRotation(), [sx, sy, sz] = node.getScale();
  return new Matrix4().compose(new Vector3(tx, ty, tz), new Quaternion(qx, qy, qz, qw), new Vector3(sx, sy, sz));
}
function placementMatrix(p, y) {
  const q = new Quaternion().setFromEuler(new Euler(p.pitch ?? 0, p.yaw ?? 0, p.roll ?? 0, 'YXZ'));
  return new Matrix4().compose(new Vector3(p.x, y, p.z), q, new Vector3(p.scale ?? 1, p.scale ?? 1, p.scale ?? 1));
}
async function lod2(asset) {
  const io = new NodeIO().registerExtensions(ALL_EXTENSIONS).registerDependencies({ 'meshopt.decoder': MeshoptDecoder });
  const file = join(ROOT, 'assets', assetPath(asset), asset, 'export', `${asset}.glb`);
  const doc = await io.read(file);
  const node = doc.getRoot().listNodes().find((n) => n.getMesh() && n.getName().endsWith('_LOD2')) ?? doc.getRoot().listNodes().filter((n) => n.getMesh()).at(-1);
  if (!node) throw new Error(`${asset}: no mesh node`);
  return { node, mesh: node.getMesh() };
}
function assetPath(asset) {
  for (const [prefix, group] of [['bridge_', 'bridges'], ['crystal_', 'crystals'], ['column_', 'monuments'], ['gate_', 'monuments'], ['monument_', 'monuments'], ['ruin_', 'monuments'], ['stair_', 'monuments'], ['arch_', 'rocks'], ['boulder_', 'rocks'], ['cliff_', 'rocks'], ['rock_', 'rocks'], ['scree_', 'rocks'], ['shore_', 'rocks'], ['island_', 'shore'], ['lake_', 'shore']]) if (asset.startsWith(prefix)) return group;
  throw new Error(`unknown asset group for ${asset}`);
}
function sliceSegments(mesh, matrix, waterY) {
  const segments = [];
  const v = [new Vector3(), new Vector3(), new Vector3()];
  for (const prim of mesh.listPrimitives()) {
    const pos = normalizedArray(prim.getAttribute('POSITION')), idx = prim.getIndices().getArray();
    for (let i = 0; i < idx.length; i += 3) {
      for (let k = 0; k < 3; k++) {
        const vi = idx[i + k] * 3;
        v[k].set(pos[vi], pos[vi + 1], pos[vi + 2]).applyMatrix4(matrix);
      }
      const pts = [];
      for (let k = 0; k < 3; k++) {
        const a = v[k], b = v[(k + 1) % 3], da = a.y - waterY, db = b.y - waterY;
        if ((da < 0 && db >= 0) || (db < 0 && da >= 0)) {
          const t = da / (da - db);
          pts.push([a.x + (b.x - a.x) * t, a.z + (b.z - a.z) * t]);
        }
      }
      const unique = [];
      for (const p of pts) if (!unique.some((q) => Math.hypot(q[0] - p[0], q[1] - p[1]) < 1e-4)) unique.push(p);
      if (unique.length >= 2) segments.push([unique[0], unique[1]]);
    }
  }
  return segments;
}
const ids = process.argv.slice(2);
const wanted = ids.length ? ids : ['island_shoal_a', 'monument_split_disc_a', 'stair_terrace_a', 'arch_sandstone_a', 'bridge_arch_a', 'gate_white_a', 'lake_shore_a'];
const placements = JSON.parse(readFileSync(join(ROOT, 'world/placements.json'), 'utf8')).placements.filter((p) => !p.scatter && wanted.includes(p.asset));
mkdirSync(OUT, { recursive: true });
const colors = ['#e41a1c', '#377eb8', '#4daf4a', '#984ea3', '#ff7f00', '#ffff33', '#a65628'];
const report = [];
let minSX = Infinity, maxSX = -Infinity, minSZ = Infinity, maxSZ = -Infinity;
const bodies = [];
for (const [pi, p] of placements.entries()) {
  const { node, mesh } = await lod2(p.asset);
  const ground = heightAt(p.x, p.z), baseY = ground + (p.y_offset ?? 0);
  const matrix = placementMatrix(p, baseY).multiply(nodeMatrix(node));
  const segments = sliceSegments(mesh, matrix, WATER_Y);
  for (const s of segments) for (const q of s) { minSX = Math.min(minSX, q[0]); maxSX = Math.max(maxSX, q[0]); minSZ = Math.min(minSZ, q[1]); maxSZ = Math.max(maxSZ, q[1]); }
  const tris = mesh.listPrimitives().reduce((n, prim) => n + prim.getIndices().getCount() / 3, 0);
  report.push({ asset: p.asset, x: p.x, z: p.z, scale: p.scale ?? 1, yaw: p.yaw ?? 0, pitch: p.pitch ?? 0, roll: p.roll ?? 0, ground, yOffset: p.y_offset ?? 0, baseY, node: node.getName(), lod2Triangles: tris, segments: segments.length });
  const color = colors[pi % colors.length];
  bodies.push(`<g stroke="${color}" stroke-width="0.35"><title>${p.asset}</title>` + segments.map((s) => `<line x1="${s[0][0]}" y1="${s[0][1]}" x2="${s[1][0]}" y2="${s[1][1]}"/>`).join('') + '</g>');
}
if (!report.length) throw new Error('no matching single placements');
const pad = 12; minSX -= pad; minSZ -= pad; maxSX += pad; maxSZ += pad;
const w = maxSX - minSX, h = maxSZ - minSZ;
const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${minSX} ${minSZ} ${w} ${h}" width="1200"><rect x="${minSX}" y="${minSZ}" width="${w}" height="${h}" fill="#f8f8f4"/>${bodies.join('\n')}</svg>`;
writeFileSync(join(OUT, 'waterline-lod2.svg'), svg);
writeFileSync(join(OUT, 'waterline-lod2.json'), JSON.stringify({ waterY: WATER_Y, placements: report }, null, 2));
console.log(JSON.stringify({ out: OUT, waterY: WATER_Y, placements: report.map(({ segments, ...r }) => ({ ...r, segments })) }, null, 2));
