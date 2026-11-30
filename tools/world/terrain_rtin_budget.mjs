import { readFile } from "node:fs/promises";
import { performance } from "node:perf_hooks";
import { decodeTile, parseManifest } from "../../web/explore/src/heightfield.ts";
import { lodStride } from "../../web/explore/src/terrain-mesh.ts";
import { buildRtinTerrainMesh, rtinErrors } from "../../web/explore/src/terrain-rtin.ts";

const root = new URL("../../", import.meta.url);
const manifest = parseManifest(JSON.parse(await readFile(new URL("world/terrain/runtime/manifest.json", root), "utf8")));
const n = manifest.samples;
const tiles = [];
for (let z = 0; z < manifest.tilesZ; z++) for (let x = 0; x < manifest.tilesX; x++) {
  const key = `${x}_${z}`;
  const bytes = await readFile(new URL(`world/terrain/runtime/${key}.r16`, root));
  const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  tiles.push({ key, coords: { x, z }, data: decodeTile(buffer, manifest) });
}

const candidates = {
  A: [0.75, 2, 5],
  B: [1, 3, 8],
  C: [1.5, 4, 12],
  D: [2, 6, 16],
};

function legacyGridTriangles(lod) {
  const width = (n - 1) / lodStride(manifest, lod) + 1;
  return 2 * (width - 3) ** 2 + 4 * ((n - 1) + (width - 3));
}

function buildLegacyGridMesh(lod) {
  const stride = lodStride(manifest, lod);
  const width = (n - 1) / stride + 1;
  const positions = [], indices = [];
  const step = manifest.tileSize / (n - 1);
  const add = (sx, sz, heights) => {
    positions.push(sx * step, heights[sz * n + sx], sz * step);
    return positions.length / 3 - 1;
  };
  return { stride, width, positions, indices, add, step };
}

function renderLegacyGridMesh(lod, heights) {
  const mesh = buildLegacyGridMesh(lod);
  const { stride, width, positions, indices, add } = mesh;
  for (let z = 0; z < width; z++) for (let x = 0; x < width; x++) add(x * stride, z * stride, heights);
  for (let z = 1; z < width - 2; z++) for (let x = 1; x < width - 2; x++) {
    const a = z * width + x, b = a + 1, c = a + width;
    indices.push(a, c, b, b, c, c + 1);
  }
  const edges = [
    (v, inset) => [v, inset],
    (v, inset) => [n - 1 - inset, v],
    (v, inset) => [n - 1 - v, n - 1 - inset],
    (v, inset) => [inset, n - 1 - v],
  ];
  for (const edge of edges) {
    const outer = Array.from({ length: n }, (_, i) => {
      const [x, z] = edge(i, 0);
      return add(x, z, heights);
    });
    const inner = Array.from({ length: width - 2 }, (_, i) => {
      const [x, z] = edge((i + 1) * stride, stride);
      return z / stride * width + x / stride;
    });
    let a = 0, b = 0;
    while (a < outer.length - 1 || b < inner.length - 1) {
      if (b === inner.length - 1 || (a < outer.length - 1 && (a + 1) / (outer.length - 1) <= (b + 1) / (inner.length - 1))) {
        indices.push(outer[a], inner[b], outer[a + 1]); a++;
      } else {
        indices.push(outer[a], inner[b], inner[b + 1]); b++;
      }
    }
  }
  return mesh;
}

function arrayMeshMaxError(positions, index, heights) {
  const sampleStep = manifest.tileSize / (n - 1);
  const covered = new Uint8Array(n * n);
  let maxError = 0, coveredCount = 0;
  for (let ti = 0; ti < index.length; ti += 3) {
    const pts = [index[ti], index[ti + 1], index[ti + 2]].map((id) => [
      positions[id * 3] / sampleStep,
      positions[id * 3 + 2] / sampleStep,
      positions[id * 3 + 1],
    ]);
    const [a, b, c] = pts;
    const minX = Math.max(0, Math.floor(Math.min(a[0], b[0], c[0])));
    const maxX = Math.min(n - 1, Math.ceil(Math.max(a[0], b[0], c[0])));
    const minZ = Math.max(0, Math.floor(Math.min(a[1], b[1], c[1])));
    const maxZ = Math.min(n - 1, Math.ceil(Math.max(a[1], b[1], c[1])));
    const denominator = (b[1] - c[1]) * (a[0] - c[0]) + (c[0] - b[0]) * (a[1] - c[1]);
    if (Math.abs(denominator) < 1e-9) continue;
    for (let z = minZ; z <= maxZ; z++) for (let x = minX; x <= maxX; x++) {
      const u = ((b[1] - c[1]) * (x - c[0]) + (c[0] - b[0]) * (z - c[1])) / denominator;
      const v = ((c[1] - a[1]) * (x - c[0]) + (a[0] - c[0]) * (z - c[1])) / denominator;
      if (u < -1e-7 || v < -1e-7 || u + v > 1 + 1e-7) continue;
      const sample = z * n + x;
      const rendered = u * a[2] + v * b[2] + (1 - u - v) * c[2];
      maxError = Math.max(maxError, Math.abs(rendered - heights[sample]));
      if (!covered[sample]) {
        covered[sample] = 1;
        coveredCount++;
      }
    }
  }
  return { maxError, coveredCount };
}

function meshMaxError(geometry, heights) {
  return arrayMeshMaxError(geometry.getAttribute("position").array, geometry.getIndex().array, heights);
}

function mean(values) {
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

console.log(`tiles: ${tiles.length}, grid ${n}x${n}`);
console.log("computing RTIN error pyramids...");
const errorTimes = [];
for (const tile of tiles) {
  const started = performance.now();
  tile.rtinErrors = rtinErrors(tile.data, n);
  errorTimes.push(performance.now() - started);
  const legacy3 = renderLegacyGridMesh(3, tile.data);
  tile.gridError3 = arrayMeshMaxError(legacy3.positions, legacy3.indices, tile.data).maxError;
}
const worstGrid = tiles.reduce((best, tile) => tile.gridError3 > best.gridError3 ? tile : best);
console.log(`worst legacy LOD3 grid error: ${worstGrid.gridError3.toFixed(3)} m on tile ${worstGrid.key}`);

function aggregateAt(tolerance) {
  let total = 0, maxPerTile = 0, maxError = 0, minCoverage = n * n;
  const iterations = [];
  for (const tile of tiles) {
    const mesh = buildRtinTerrainMesh(manifest, tile.coords, tile.data, tolerance, tile.rtinErrors);
    const triangles = mesh.getIndex().count / 3;
    const measured = meshMaxError(mesh, tile.data);
    total += triangles;
    maxPerTile = Math.max(maxPerTile, triangles);
    maxError = Math.max(maxError, measured.maxError);
    minCoverage = Math.min(minCoverage, measured.coveredCount);
    iterations.push(mesh.userData.rtinIterations);
    mesh.dispose();
  }
  return { total, mean: total / tiles.length, maxPerTile, maxError, minCoverage, meanIterations: mean(iterations), maxIterations: Math.max(...iterations) };
}

function interiorOpenEdgeCount(geometry) {
  const positions = geometry.getAttribute("position"), index = geometry.getIndex();
  const counts = new Map();
  for (let i = 0; i < index.count; i += 3) {
    const tri = [index.getX(i), index.getX(i + 1), index.getX(i + 2)];
    for (let e = 0; e < 3; e++) {
      const a = tri[e], b = tri[(e + 1) % 3];
      const key = a < b ? `${a}_${b}` : `${b}_${a}`;
      const entry = counts.get(key) ?? { count: 0, a, b };
      entry.count++;
      counts.set(key, entry);
    }
  }
  let open = 0;
  for (const { count, a, b } of counts.values()) {
    if (count !== 1) continue;
    const ax = positions.getX(a), az = positions.getZ(a), bx = positions.getX(b), bz = positions.getZ(b);
    const vertical = ax === bx && (ax === 0 || ax === manifest.tileSize);
    const horizontal = az === bz && (az === 0 || az === manifest.tileSize);
    if (!vertical && !horizontal) open++;
  }
  return open;
}

function boundaryProfile(geometry, edge) {
  const positions = geometry.getAttribute("position"), index = geometry.getIndex();
  const points = new Map();
  const useX = edge === "z0" || edge === "z1";
  const fixed = edge === "x0" || edge === "z0" ? 0 : manifest.tileSize;
  for (let i = 0; i < index.count; i++) {
    const vertex = index.getX(i);
    const x = positions.getX(vertex), z = positions.getZ(vertex);
    if ((useX ? z : x) !== fixed) continue;
    points.set(useX ? x : z, positions.getY(vertex));
  }
  return [...points].map(([at, y]) => ({ at, y })).sort((a, b) => a.at - b.at);
}

function maxDeviationFromPolyline(source, target) {
  let maxDeviation = 0, segmentIndex = 0;
  for (const point of source) {
    while (segmentIndex + 1 < target.length - 1 && target[segmentIndex + 1].at < point.at) segmentIndex++;
    const a = target[segmentIndex], b = target[segmentIndex + 1];
    if (!a || !b) return Infinity;
    const t = b.at === a.at ? 0 : (point.at - a.at) / (b.at - a.at);
    if (t < -1e-6 || t > 1 + 1e-6) return Infinity;
    maxDeviation = Math.max(maxDeviation, Math.abs(point.y - (a.y + (b.y - a.y) * Math.max(0, Math.min(1, t)))));
  }
  return maxDeviation;
}

const tolerances = [...new Set(Object.values(candidates).flat())].sort((a, b) => a - b);
const byTolerance = new Map();
for (const tolerance of tolerances) byTolerance.set(tolerance, aggregateAt(tolerance));

function row(label, stats) {
  const error = stats.maxError === undefined ? "—" : stats.maxError.toFixed(3).padStart(9);
  console.log(`${label.padEnd(18)} ${String(stats.total).padStart(9)} ${stats.mean.toFixed(1).padStart(9)} ${String(stats.maxPerTile).padStart(7)} ${error}`);
}

console.log("\nTriangles are full mesh counts, including zipper triangles for legacy grids and forced-edge refinement for RTIN.");
console.log("case               total tris   mean/tile  max/tile  max err m");
const gridTotals = [0, 0, 0, 0];
for (let lod = 1; lod <= 3; lod++) {
  const triangles = legacyGridTriangles(lod);
  gridTotals[lod] = triangles * tiles.length;
  row(`grid LOD${lod}`, {
    total: gridTotals[lod],
    mean: triangles,
    maxPerTile: triangles,
    maxError: Math.max(...tiles.map((tile) => {
      const legacy = renderLegacyGridMesh(lod, tile.data);
      return arrayMeshMaxError(legacy.positions, legacy.indices, tile.data).maxError;
    })),
  });
}
for (const [name, set] of Object.entries(candidates)) {
  for (let lod = 1; lod <= 3; lod++) row(`${name} LOD${lod} (${set[lod - 1]}m)`, byTolerance.get(set[lod - 1]));
}
const minCoverage = Math.min(...[...byTolerance.values()].map((stats) => stats.minCoverage));
console.log(`minimum full-res sample coverage over all measured RTIN meshes: ${minCoverage}/${n * n}`);

const order = Object.keys(candidates);
const chosen = [0, 0, 0, 0];
const scaledNotes = [];
for (let lod = 1; lod <= 3; lod++) {
  const cap = gridTotals[lod] * 1.25;
  const passing = order.filter((name) => byTolerance.get(candidates[name][lod - 1]).total <= cap);
  if (passing.length) {
    chosen[lod] = candidates[passing[0]][lod - 1];
    continue;
  }
  let tolerance = candidates.D[lod - 1];
  let stats = byTolerance.get(tolerance);
  while (stats.total > cap && tolerance < 1024) {
    tolerance *= 2;
    if (!byTolerance.has(tolerance)) byTolerance.set(tolerance, aggregateAt(tolerance));
    stats = byTolerance.get(tolerance);
  }
  let low = candidates.D[lod - 1], high = tolerance;
  for (let i = 0; i < 18; i++) {
    const mid = (low + high) / 2;
    if (!byTolerance.has(mid)) byTolerance.set(mid, aggregateAt(mid));
    const midStats = byTolerance.get(mid);
    if (midStats.total <= cap) {
      high = mid;
      stats = midStats;
    } else low = mid;
  }
  chosen[lod] = high;
  scaledNotes.push(`LOD${lod}: no candidate met ${cap.toFixed(0)} triangles; scaled tolerance to ${high.toFixed(3)} m (${stats.total} triangles, max error ${stats.maxError.toFixed(3)} m)`);
}

console.log("\nselection caps and chosen tolerances:");
for (let lod = 1; lod <= 3; lod++) {
  const cap = gridTotals[lod] * 1.25;
  const stats = byTolerance.get(chosen[lod]);
  console.log(`LOD${lod}: cap ${cap.toFixed(0)}, chosen ${chosen[lod]} m -> ${stats.total} triangles, max error ${stats.maxError.toFixed(3)} m`);
}
for (const note of scaledNotes) console.log(note);
console.log(`TERRAIN_RTIN_TOLERANCE_M = [0, ${chosen[1]}, ${chosen[2]}, ${chosen[3]}]`);

console.log("\nRTIN build timings and conformity (chosen tolerances; error pyramid already cached):");
const quality = new Map();
for (let lod = 1; lod <= 3; lod++) {
  const coldTimes = [], warmTimes = [], iterations = [];
  const profiles = new Map();
  let interiorOpenEdges = 0, maxTileOpenEdges = 0;
  for (const tile of tiles) {
    let started = performance.now();
    let mesh = buildRtinTerrainMesh(manifest, tile.coords, tile.data, chosen[lod], new Float32Array(tile.rtinErrors), lod);
    coldTimes.push(performance.now() - started);
    iterations.push(mesh.userData.rtinIterations);
    const open = interiorOpenEdgeCount(mesh);
    interiorOpenEdges += open;
    maxTileOpenEdges = Math.max(maxTileOpenEdges, open);
    profiles.set(tile.key, {
      x0: boundaryProfile(mesh, "x0"), x1: boundaryProfile(mesh, "x1"),
      z0: boundaryProfile(mesh, "z0"), z1: boundaryProfile(mesh, "z1"),
    });
    mesh.dispose();
    started = performance.now();
    mesh = buildRtinTerrainMesh(manifest, tile.coords, tile.data, chosen[lod], tile.rtinErrors, lod);
    warmTimes.push(performance.now() - started);
    mesh.dispose();
  }
  quality.set(lod, { profiles });
  console.log(`LOD${lod}: cold mean ${mean(coldTimes).toFixed(2)} ms/tile, max ${Math.max(...coldTimes).toFixed(2)} ms; warm mean ${mean(warmTimes).toFixed(2)} ms/tile, max ${Math.max(...warmTimes).toFixed(2)} ms; iterations mean ${mean(iterations).toFixed(2)}, max ${Math.max(...iterations)}; interior open edges ${interiorOpenEdges} (max/tile ${maxTileOpenEdges})`);
}
console.log(`error pyramid: mean ${mean(errorTimes).toFixed(2)} ms/tile, max ${Math.max(...errorTimes).toFixed(2)} ms (one-time per streamed tile)`);

console.log("\nneighbour boundary geometric mismatch (same LOD on both sides, all 480 pairs per LOD):");
for (let lod = 1; lod <= 3; lod++) {
  const profiles = quality.get(lod).profiles;
  let maxMismatch = 0, worstPair = "none", pairs = 0;
  for (const tile of tiles) {
    const neighbours = [
      tile.coords.x + 1 < manifest.tilesX ? [`${tile.coords.x + 1}_${tile.coords.z}`, "x1", "x0"] : null,
      tile.coords.z + 1 < manifest.tilesZ ? [`${tile.coords.x}_${tile.coords.z + 1}`, "z1", "z0"] : null,
    ].filter(Boolean);
    for (const [otherKey, edgeA, edgeB] of neighbours) {
      const a = profiles.get(tile.key)[edgeA], b = profiles.get(otherKey)[edgeB];
      const mismatch = Math.max(maxDeviationFromPolyline(a, b), maxDeviationFromPolyline(b, a));
      if (mismatch > maxMismatch) {
        maxMismatch = mismatch;
        worstPair = `${tile.key}-${otherKey} ${edgeA}/${edgeB}`;
      }
      pairs++;
    }
  }
  console.log(`LOD${lod}: ${pairs} pairs, max mismatch ${maxMismatch.toExponential(3)} m (${worstPair})`);
}
