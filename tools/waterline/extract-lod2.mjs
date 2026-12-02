// Offline LOD2 waterline-contour extractor. First validation/debug step: decode approved
// meshopt GLBs, apply exact single-placement transforms and emit top-down SVG segment plots.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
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
  const e1 = new Vector3(), e2 = new Vector3(), normal = new Vector3();
  let coplanarTriangles = 0;
  for (const prim of mesh.listPrimitives()) {
    const pos = normalizedArray(prim.getAttribute('POSITION')), idx = prim.getIndices().getArray();
    for (let i = 0; i < idx.length; i += 3) {
      for (let k = 0; k < 3; k++) {
        const vi = idx[i + k] * 3;
        v[k].set(pos[vi], pos[vi + 1], pos[vi + 2]).applyMatrix4(matrix);
      }
      if (v.every((p) => Math.abs(p.y - waterY) < 0.01)) coplanarTriangles++;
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
      if (unique.length >= 2) {
        // Orient the cut using the triangle winding: for outward-facing geometry, cross(normal, up)
        // is the contour direction in the horizontal plane. Mirrored placements are not used here,
        // so positive-determinant transforms preserve this relationship.
        e1.subVectors(v[1], v[0]);
        e2.subVectors(v[2], v[0]);
        normal.crossVectors(e1, e2);
        const preferredX = -normal.z, preferredZ = normal.x;
        let [a, b] = unique;
        const dx = b[0] - a[0], dz = b[1] - a[1];
        if (dx * preferredX + dz * preferredZ < 0) [a, b] = [b, a];
        segments.push({ a, b });
      }
    }
  }
  return { segments, coplanarTriangles };
}
function chainLoops(segments, tolerance = 0.01) {
  const near = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]) <= tolerance;
  const unused = new Set(segments.map((_, i) => i));
  const loops = [];
  while (unused.size) {
    const first = unused.values().next().value;
    unused.delete(first);
    const pts = [[...segments[first].a], [...segments[first].b]];
    let reversedJoins = 0, extended = true;
    while (extended) {
      extended = false;
      for (const i of [...unused]) {
        const s = segments[i], end = pts[pts.length - 1];
        if (near(end, s.a)) {
          pts.push([...s.b]); unused.delete(i); extended = true; break;
        }
        if (near(end, s.b)) {
          pts.push([...s.a]); unused.delete(i); reversedJoins++; extended = true; break;
        }
      }
      if (extended) continue;
      for (const i of [...unused]) {
        const s = segments[i], start = pts[0];
        if (near(start, s.b)) {
          pts.unshift([...s.a]); unused.delete(i); extended = true; break;
        }
        if (near(start, s.a)) {
          pts.unshift([...s.b]); unused.delete(i); reversedJoins++; extended = true; break;
        }
      }
    }
    const closed = pts.length > 2 && near(pts[0], pts[pts.length - 1]);
    if (closed) pts.pop();
    let length = 0, area2 = 0;
    for (let i = 0; i < pts.length - (closed ? 0 : 1); i++) {
      const a = pts[i], b = pts[(i + 1) % pts.length];
      if (!closed && i + 1 >= pts.length) break;
      length += Math.hypot(b[0] - a[0], b[1] - a[1]);
      area2 += a[0] * b[1] - b[0] * a[1];
    }
    loops.push({ points: pts, closed, length, area: area2 / 2, reversedJoins, segments: pts.length - (closed ? 0 : 1) });
  }
  return loops.sort((a, b) => b.length - a.length);
}

function loopsToSegments(loops, asset, strength) {
  const out = [];
  for (const loop of loops) {
    if (loop.length < 0.35) continue;
    const count = loop.closed ? loop.points.length : loop.points.length - 1;
    for (let i = 0; i < count; i++) {
      const a = loop.points[i], b = loop.points[(i + 1) % loop.points.length];
      const dx = b[0] - a[0], dz = b[1] - a[1], len = Math.hypot(dx, dz);
      if (len < 1e-5) continue;
      // Right-hand normal of the winding-oriented contour. Positive/CCW outer contours point outward;
      // inner surfaces reverse their winding and therefore still point out of the solid material.
      out.push({ ax: a[0], az: a[1], bx: b[0], bz: b[1], nx: dz / len, nz: -dx / len, strength, asset });
    }
  }
  return out;
}
function bakeSegmentDistance(segments, resolution = 256) {
  const minX = 440, minZ = 1415, sizeX = 290, sizeZ = 220, rangeM = 12;
  const cell = rangeM, grid = new Map();
  const key = (x, z) => `${x}_${z}`;
  const cellX = (x) => Math.floor(x / cell), cellZ = (z) => Math.floor(z / cell);
  segments.forEach((s, i) => {
    const x0 = Math.min(s.ax, s.bx), x1 = Math.max(s.ax, s.bx), z0 = Math.min(s.az, s.bz), z1 = Math.max(s.az, s.bz);
    for (let cx = cellX(x0); cx <= cellX(x1); cx++) for (let cz = cellZ(z0); cz <= cellZ(z1); cz++) {
      const k = key(cx, cz);
      if (!grid.has(k)) grid.set(k, []);
      grid.get(k).push(i);
    }
  });
  const data = new Uint8Array(resolution * resolution * 4);
  const stats = { candidates: 0, maxCandidates: 0, pixels: resolution * resolution, segments: segments.length };
  for (let py = 0; py < resolution; py++) {
    const z = minZ + ((py + 0.5) / resolution) * sizeZ;
    for (let px = 0; px < resolution; px++) {
      const x = minX + ((px + 0.5) / resolution) * sizeX;
      let bestDistance = rangeM, bestNx = 0, bestNz = 0, bestStrength = 0;
      const cx = cellX(x), cz = cellZ(z), seen = new Set();
      for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) {
        for (const i of grid.get(key(cx + dx, cz + dz)) ?? []) {
          if (seen.has(i)) continue;
          seen.add(i);
          const s = segments[i], ex = s.bx - s.ax, ez = s.bz - s.az;
          const t = Math.max(0, Math.min(1, ((x - s.ax) * ex + (z - s.az) * ez) / Math.max(1e-8, ex * ex + ez * ez)));
          const qx = s.ax + ex * t, qz = s.az + ez * t;
          const distance = Math.hypot(x - qx, z - qz);
          if (distance < bestDistance) {
            bestDistance = distance;
            bestNx = s.nx;
            bestNz = s.nz;
            bestStrength = s.strength;
          }
        }
      }
      stats.candidates += seen.size;
      stats.maxCandidates = Math.max(stats.maxCandidates, seen.size);
      const o = (py * resolution + px) * 4;
      data[o] = Math.round(Math.min(1, Math.max(0, bestDistance / rangeM)) * 255);
      data[o + 1] = Math.round((bestNx * 0.5 + 0.5) * 255);
      data[o + 2] = Math.round((bestNz * 0.5 + 0.5) * 255);
      data[o + 3] = bestDistance < rangeM ? Math.round(bestStrength * 255) : 0;
    }
  }
  return { data, resolution, minX, minZ, sizeX, sizeZ, rangeM, stats };
}

const ids = process.argv.slice(2);
const wanted = ids.length ? ids : ['island_shoal_a', 'monument_split_disc_a', 'stair_terrace_a', 'arch_sandstone_a', 'bridge_arch_a', 'gate_white_a', 'lake_shore_a', 'shore_rocks_wet_a', 'rock_slab_a', 'boulder_chalk_b'];
const placements = JSON.parse(readFileSync(join(ROOT, 'world/placements.json'), 'utf8')).placements.filter((p) => !p.scatter && wanted.includes(p.asset));
mkdirSync(OUT, { recursive: true });
const colors = ['#e41a1c', '#377eb8', '#4daf4a', '#984ea3', '#ff7f00', '#ffff33', '#a65628'];
const report = [];
const strengths = { island_shoal_a: 1.0, monument_split_disc_a: 0.92, bridge_arch_a: 0.68, gate_white_a: 0.72, stair_terrace_a: 0.55, lake_shore_a: 0.42, arch_sandstone_a: 0.38, shore_rocks_wet_a: 0.82, rock_slab_a: 0.55, boulder_chalk_b: 0.62 };
const contactSegments = [];
let minSX = Infinity, maxSX = -Infinity, minSZ = Infinity, maxSZ = -Infinity;
const bodies = [];
for (const [pi, p] of placements.entries()) {
  const { node, mesh } = await lod2(p.asset);
  const ground = heightAt(p.x, p.z), baseY = ground + (p.y_offset ?? 0);
  const matrix = placementMatrix(p, baseY).multiply(nodeMatrix(node));
  const { segments, coplanarTriangles } = sliceSegments(mesh, matrix, WATER_Y);
  const loops = chainLoops(segments);
  for (const s of segments) for (const q of [s.a, s.b]) { minSX = Math.min(minSX, q[0]); maxSX = Math.max(maxSX, q[0]); minSZ = Math.min(minSZ, q[1]); maxSZ = Math.max(maxSZ, q[1]); }
  const tris = mesh.listPrimitives().reduce((n, prim) => n + prim.getIndices().getCount() / 3, 0);
  const loopSummary = { count: loops.length, closed: loops.filter((l) => l.closed).length, open: loops.filter((l) => !l.closed).length, longest: loops[0]?.length ?? 0, reversedJoins: loops.reduce((n, l) => n + l.reversedJoins, 0) };
  report.push({ asset: p.asset, x: p.x, z: p.z, scale: p.scale ?? 1, yaw: p.yaw ?? 0, pitch: p.pitch ?? 0, roll: p.roll ?? 0, ground, yOffset: p.y_offset ?? 0, baseY, node: node.getName(), lod2Triangles: tris, segments: segments.length, coplanarTriangles, loops: loopSummary, loopDetails: loops.map((l) => ({ closed: l.closed, length: Number(l.length.toFixed(3)), area: Number(l.area.toFixed(3)), reversedJoins: l.reversedJoins, segments: l.segments })) });
  contactSegments.push(...loopsToSegments(loops, p.asset, strengths[p.asset] ?? 0.5));
  const color = colors[pi % colors.length];
  bodies.push(`<g stroke="${color}" stroke-width="0.45" fill="none"><title>${p.asset}</title>` + loops.map((l) => `<polyline points="${l.points.map((q) => q.join(',')).join(' ')}${l.closed ? ` ${l.points[0].join(',')}` : ''}"/>`).join('') + '</g>');
}
if (!report.length) throw new Error('no matching single placements');
const pad = 12; minSX -= pad; minSZ -= pad; maxSX += pad; maxSZ += pad;
const w = maxSX - minSX, h = maxSZ - minSZ;
const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${minSX} ${minSZ} ${w} ${h}" width="1200"><rect x="${minSX}" y="${minSZ}" width="${w}" height="${h}" fill="#f8f8f4"/>${bodies.join('\n')}</svg>`;
writeFileSync(join(OUT, 'waterline-lod2.svg'), svg);
writeFileSync(join(OUT, 'waterline-lod2.json'), JSON.stringify({ waterY: WATER_Y, placements: report }, null, 2));
const bake = bakeSegmentDistance(contactSegments, 256);
const bake512 = bakeSegmentDistance(contactSegments, 512);
writeFileSync(join(OUT, 'waterline-contact-preview.rgba'), Buffer.from(bake.data.buffer));
writeFileSync(join(OUT, 'waterline-contact-512.rgba'), Buffer.from(bake512.data.buffer));
writeFileSync(join(ROOT, 'web/explore/public/water/waterline-contacts.rgba.gz'), gzipSync(Buffer.from(bake512.data.buffer), { level: 9 }));
writeFileSync(join(OUT, 'waterline-contact-loops.json'), JSON.stringify({ waterY: WATER_Y, ...bake, data: undefined, segments: contactSegments.map((s) => ({ ...s, ax: Number(s.ax.toFixed(3)), az: Number(s.az.toFixed(3)), bx: Number(s.bx.toFixed(3)), bz: Number(s.bz.toFixed(3)), nx: Number(s.nx.toFixed(4)), nz: Number(s.nz.toFixed(4)) })) }, null, 2));
console.log(JSON.stringify({ out: OUT, waterY: WATER_Y, bakeStats: bake.stats, contactSegments: contactSegments.length, placements: report.map(({ segments, ...r }) => ({ ...r, segments })) }, null, 2));
