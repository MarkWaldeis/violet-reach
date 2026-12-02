import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { worldFiles } from "../scripts/world-content.mjs";
import { pathMask } from "../src/hydrology.ts";
import { decodeTile, sampleTile, tileKey, worldTile, type TerrainManifest } from "../src/heightfield.ts";
import type { Slice } from "../src/slice.ts";

const vegetation = ["tree_oak_a", "tree_beech_a", "tree_ancient_a", "tree_willow_a", "bush_lush_a", "fern_cluster_a", "fern_lush_a", "reed_cluster_a", "log_fallen_a", "stump_roots_a"];
const monuments = ["gate_white_a", "column_white_a", "stair_terrace_a", "monument_split_disc_a", "monument_rib_crown_a"];
const pilot = ["boulder_chalk_a", "ruin_wall_a", "trunk_acacia_a", "trunk_acacia_b", "trunk_baobab_a"];
const rocks = ["arch_sandstone_a", "scree_pile_a", "shore_rocks_wet_a", "boulder_chalk_c", "rock_slab_a", "cliff_chalk_wall_a", "cliff_chalk_wall_b", "cliff_chalk_corner_a", "rock_pillar_chalk_a"];
const sky = ["skyship_pod_a", "skyship_pod_b"];
const trellisT0 = ["boulder_chalk_b", "stump_roots_b", "ruin_arch_a", "crystal_giant_a", "cliff_chalk_wall_c", "airship_white_violet_a"];
const trellisT1 = [
  "scree_pile_b", "paving_broken_a", "ruin_blocks_d",
  "column_broken_b", "capital_fallen_a", "lintel_fallen_a",
] as const;
type TrellisT1Asset = typeof trellisT1[number];
const trellisT1Positions: Record<TrellisT1Asset, [number, number][]> = {
  scree_pile_b: [[728, 1210], [692, 1254], [700, 1262]],
  paving_broken_a: [[524, 1456], [506, 1479], [560, 1438]],
  ruin_blocks_d: [[515, 1458], [535, 1462], [612, 1477]],
  column_broken_b: [[541, 1471]],
  capital_fallen_a: [[536.5, 1477.5]],
  lintel_fallen_a: [[568, 1440]],
};
const registeredPlacedAssets = [...vegetation, ...monuments, ...pilot, ...rocks, ...sky, ...trellisT0, ...trellisT1];
type WorldPlacement = { asset: string; x: number; z: number; yaw: number; scale: number; y_offset?: number; pitch?: number; roll?: number; scatter?: unknown };

// The real world file set is immutable for this test process. Resolving it once avoids
// running the synchronous asset gate dozens of times (previously once per test/GLB);
// the temp-repo negative test below still calls worldFiles(repo) directly.
let cachedWorldFiles: ReturnType<typeof worldFiles> | undefined;
let cachedWorldFilesFailure: { error: unknown } | undefined;
function sharedWorldFiles() {
  if (cachedWorldFilesFailure) throw cachedWorldFilesFailure.error;
  try {
    return cachedWorldFiles ??= worldFiles();
  } catch (error) {
    cachedWorldFilesFailure = { error };
    throw error;
  }
}

const distanceToSegment = (x: number, z: number, [ax, az]: [number, number], [bx, bz]: [number, number]) => {
  const dx = bx - ax, dz = bz - az;
  const t = Math.max(0, Math.min(1, ((x - ax) * dx + (z - az) * dz) / (dx * dx + dz * dz || 1e-9)));
  return Math.hypot(x - (ax + t * dx), z - (az + t * dz));
};
const distanceToPolyline = (x: number, z: number, polyline: readonly [number, number][]) => {
  let best = Infinity;
  for (let i = 0; i + 1 < polyline.length; i++) best = Math.min(best, distanceToSegment(x, z, polyline[i], polyline[i + 1]));
  return best;
};
const polylineSamples = (polyline: readonly [number, number][], step = 1) => {
  const points: [number, number][] = [];
  for (let i = 0; i + 1 < polyline.length; i++) {
    const [ax, az] = polyline[i], [bx, bz] = polyline[i + 1];
    const steps = Math.max(1, Math.ceil(Math.hypot(bx - ax, bz - az) / step));
    for (let j = 0; j <= steps; j++) points.push([ax + (bx - ax) * j / steps, az + (bz - az) * j / steps]);
  }
  return points;
};
// Some Trellis placements are integrated before every referenced GLB has passed the shipping gate.
// These helpers read only world JSON/terrain so composition tests remain runnable without tripping that gate.
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
function worldPath(name: string) {
  return resolve(repoRoot, "world", name);
}
function readWorldJson<T>(name: string): T {
  return JSON.parse(readFileSync(worldPath(name), "utf8")) as T;
}
function createRepoWorldHeightSampler() {
  const terrainRoot = resolve(repoRoot, "world/terrain/runtime");
  const manifest = JSON.parse(readFileSync(resolve(terrainRoot, "manifest.json"), "utf8")) as TerrainManifest;
  const tiles = new Map<string, Float32Array>();
  return (x: number, z: number) => {
    const coords = worldTile(manifest, x, z), key = tileKey(coords);
    if (!tiles.has(key)) {
      const bytes = readFileSync(resolve(terrainRoot, `${key}.r16`));
      const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
      tiles.set(key, decodeTile(buffer, manifest));
    }
    return sampleTile(tiles.get(key)!, manifest.samples, 1, (x - manifest.originX) / manifest.tileSize - coords.x, (z - manifest.originZ) / manifest.tileSize - coords.z);
  };
}

test("western and pit spires form two distinct buried crystal landmarks", () => {
  const { placements } = JSON.parse(readFileSync(worldPath("placements.json"), "utf8"));
  const spires = placements.filter((p: { asset: string }) => p.asset === "crystal_spire_a");
  assert.equal(spires.length, 2, "the composition keeps the western needle and adds the eastern crystal-pit spire");
  const original = spires.find((p: { x: number; z: number }) => p.x === 424 && p.z === 1412);
  assert.ok(original, "the original western Kristallnadel must remain at (424,1412)");
  assert.equal(original.scale, 1);
  assert.ok(original.y_offset < 0 && original.y_offset > -0.5);
  const pit = spires.find((p: { x: number; z: number }) => p.x === 590 && p.z === 1464);
  assert.ok(pit, "the eastern crystal-pit spire is missing");
  assert.ok(pit.scale > 1 && pit.scale < 1.2, "pit spire should read as a large but not oversized second crystal landmark");
  assert.ok(pit.y_offset <= -0.8 && pit.y_offset >= -1.6, "pit spire must be visibly sunk into the slope");
  assert.notEqual(pit.yaw, original.yaw, "the two spires must not repeat the same silhouette orientation");
  assert.equal(placements.some((p: { asset: string }) => p.asset === "energy_core_a"), false);
  const slice: Slice = JSON.parse(readFileSync(worldPath("slice.json"), "utf8"));
  assert.equal(slice.asset_options?.crystal_spire_a.maxDistance, 1200);
});

test("approved violet accents replace proof placements and are partly buried", () => {
  const { placements } = JSON.parse(readFileSync(worldPath("placements.json"), "utf8"));
  assert.equal(placements.filter((p: { asset: string }) => p.asset === "crystal_violet_cluster_a").length, 0);
  const entries = placements.filter((p: { asset: string }) => p.asset === "crystal_cluster_b");
  const crystals = entries.filter((p: { scatter?: unknown }) => !p.scatter);
  const columnCrystals = crystals.filter((p: { x: number; z: number }) => Math.hypot(p.x - 534, p.z - 1457) < 35);
  assert.equal(columnCrystals.length, 3, "the three buried column crystals remain untouched");
  assert.equal(new Set(columnCrystals.map((p: { yaw: number }) => p.yaw)).size, 3);
  for (const p of columnCrystals) {
    assert.ok(p.y_offset <= -0.3 && p.y_offset > -1);
    assert.ok(Math.abs(p.pitch) > 0 && Math.abs(p.roll) > 0);
  }
  assert.equal(entries.some((p: { scatter?: unknown }) => p.scatter), false, "the phase-6 crystal accents are individual singles, not uncontrolled scatter");
  const easternPit = crystals.filter((p: { x: number; z: number }) => p.x >= 565 && p.x <= 615 && p.z >= 1435 && p.z <= 1495);
  assert.ok(easternPit.length >= 5 && easternPit.length <= 8, `expected a restrained eastern crystal-pit ring, got ${easternPit.length}`);
  assert.ok(new Set(easternPit.map((p: { yaw: number }) => p.yaw)).size >= easternPit.length - 1, "pit crystals repeat their yaw too strongly");
  for (const p of easternPit) {
    assert.ok(p.scale < 0.85, `pit crystal at ${p.x},${p.z} competes with the central pit spire`);
    assert.ok(p.y_offset <= -0.4, `pit crystal at ${p.x},${p.z} is not partly sunken`);
    assert.ok(Math.abs(p.pitch) > 0 && Math.abs(p.roll) > 0, `pit crystal at ${p.x},${p.z} lacks fracture tilt`);
  }
  const slice: Slice = JSON.parse(readFileSync(worldPath("slice.json"), "utf8"));
  const crystalOptions = slice.asset_options?.crystal_cluster_b;
  assert.ok(crystalOptions.maxDistance >= 600 && crystalOptions.maxDistance <= 800);
  assert.equal(crystalOptions.shadowLODs, 1);
});

test("western spire is ringed by a small varied mineral-fracture group", () => {
  const { placements } = JSON.parse(readFileSync(worldPath("placements.json"), "utf8"));
  const group = placements.filter((p: { asset: string; x: number; z: number; scatter?: unknown }) =>
    p.asset === "crystal_cluster_b" && !p.scatter && Math.hypot(p.x - 424, p.z - 1412) < 12);
  assert.ok(group.length >= 3 && group.length <= 5, `expected 3-5 fracture crystals around the western spire, got ${group.length}`);
  assert.equal(new Set(group.map((p: { yaw: number }) => p.yaw)).size, group.length, "fracture crystals use distinct yaws");
  const scales = group.map((p: { scale: number }) => p.scale);
  assert.ok(Math.max(...scales) - Math.min(...scales) >= 0.2, "fracture crystals vary visibly in scale");
  for (const p of group) {
    assert.ok(p.scale < 1, `fracture crystal at ${p.x},${p.z} must stay smaller than the hero spire`);
    assert.ok(p.y_offset <= -0.5, `fracture crystal at ${p.x},${p.z} is not partly sunken`);
    assert.ok(Math.abs(p.pitch) > 0 && Math.abs(p.roll) > 0, `fracture crystal at ${p.x},${p.z} lacks fracture tilt`);
    assert.ok(Math.abs(p.pitch) < 0.3 && Math.abs(p.roll) < 0.3, `fracture crystal at ${p.x},${p.z} tilt is implausible`);
  }
});

test("grove pilot replaces nine G2/G4 trees 1:1 with approved fantasy species", () => {
  const { placements } = JSON.parse(readFileSync(worldPath("placements.json"), "utf8"));
  const centre = (p: { scatter?: { polygon?: [number, number][] } }) => {
    const polygon = p.scatter?.polygon ?? [];
    return [polygon.reduce((x, pt) => x + pt[0], 0) / polygon.length, polygon.reduce((z, pt) => z + pt[1], 0) / polygon.length];
  };
  const species = ["tree_oak_a", "tree_beech_a", "tree_ancient_a", "tree_willow_a"];
  const trees = placements.filter((p: { asset: string; scatter?: { seed?: number; polygon?: [number, number][] } }) => {
    if (!species.includes(p.asset)) return false;
    const [cx, cz] = centre(p);
    return cx >= 216 - 1e-6 && cx <= 240 + 1e-6 && cz >= 1520 - 1e-6 && cz <= 1535 + 1e-6;
  });
  assert.equal(trees.length, 9);
  for (const p of trees) {
    const [cx, cz] = centre(p);
    assert.ok(cx >= 216 - 1e-6 && cx <= 240 + 1e-6 && cz >= 1520 - 1e-6 && cz <= 1535 + 1e-6, `${p.asset} at ${cx},${cz} outside the grove pilot rect`);
    assert.equal(p.scatter.count, 1);
    assert.equal(p.scatter.seed >= 24144 && p.scatter.seed <= 24159, true);
  }
  const at = (x: number, z: number) => trees.find((p: { scatter?: { polygon?: [number, number][] } }) => {
    const [cx, cz] = centre(p); return Math.abs(cx - x) < 0.5 && Math.abs(cz - z) < 0.5;
  });
  assert.equal(at(228, 1523)?.asset, "tree_oak_a");
  assert.equal(at(240, 1520)?.asset, "tree_oak_a");
  assert.equal(at(237, 1535)?.asset, "tree_ancient_a");
  assert.equal(at(237, 1526)?.asset, "tree_beech_a");
  const count = (asset: string) => trees.filter((p: { asset: string }) => p.asset === asset).length;
  assert.equal(count("tree_oak_a"), 5);
  assert.equal(count("tree_beech_a"), 3);
  assert.equal(count("tree_ancient_a"), 1);
  assert.equal(count("tree_willow_a"), 0, "the exact water-distance rule assigns no willow inside the elevated pilot rectangle");
  const ranges: Record<string, [number, number]> = { tree_oak_a: [0.95, 1.25], tree_beech_a: [0.95, 1.25], tree_ancient_a: [1.0, 1.1], tree_willow_a: [0.9, 1.15] };
  for (const p of trees) {
    assert.deepEqual(p.scatter.scale, ranges[p.asset as string], `${p.asset} uses the canonical rollout scale range`);
  }
});

test("grove pilot converts only three fern rings near G2/G4 to fern_lush_a", () => {
  const { placements } = JSON.parse(readFileSync(worldPath("placements.json"), "utf8"));
  const centre = (p: { scatter?: { polygon?: [number, number][] } }) => {
    const polygon = p.scatter?.polygon ?? [];
    return [polygon.reduce((x, pt) => x + pt[0], 0) / polygon.length, polygon.reduce((z, pt) => z + pt[1], 0) / polygon.length];
  };
  const ferns = placements.filter((p: { asset: string }) => p.asset === "fern_lush_a");
  const g2 = [232.2, 1527.4], g4 = [235.9, 1515.5];
  const pilotFerns = ferns.filter((p: { scatter?: { polygon?: [number, number][] } }) => {
    const [cx, cz] = centre(p);
    return Math.hypot(cx - g2[0], cz - g2[1]) < 9 || Math.hypot(cx - g4[0], cz - g4[1]) < 9;
  });
  assert.equal(pilotFerns.length, 3, "exactly three pilot fern rings near G2/G4 convert to fern_lush_a");
  for (const p of pilotFerns) {
    assert.deepEqual(p.scatter.scale, [0.85, 1.2]);
    assert.equal(p.scatter.count, 16);
  }
  assert.ok(placements.some((p: { asset: string }) => p.asset === "fern_cluster_a"));
  const slice: Slice = JSON.parse(readFileSync(worldPath("slice.json"), "utf8"));
  for (const asset of ["tree_oak_a", "tree_beech_a", "tree_ancient_a", "tree_willow_a", "fern_lush_a"]) {
    assert.equal(slice.asset_options?.[asset]?.maxLOD, 3);
    assert.equal(slice.asset_options?.[asset]?.lodRatio, asset.startsWith("fern") ? 4 : 6);
  }
});

test("split-disc monument is grounded on a visible island shoal", () => {
  const { placements } = JSON.parse(readFileSync(worldPath("placements.json"), "utf8"));
  const island = placements.filter((p: { asset: string }) => p.asset === "island_shoal_a");
  assert.equal(island.length, 1, "exactly one exported shoal island carries the split-disc monument");
  assert.equal(island[0].x, 680);
  assert.equal(island[0].z, 1561);
  assert.ok(island[0].scale >= 2.8 && island[0].scale <= 3.2, "the shoal must be large enough to remain visible around the monument");
  assert.ok(island[0].y_offset <= -8.1 && island[0].y_offset >= -8.9, "the shoal terraces must emerge around the plinth without swallowing it");
  const monument = placements.find((p: { asset: string; x: number; z: number }) => p.asset === "monument_split_disc_a" && p.x === 680 && p.z === 1561);
  assert.ok(monument, "the split-disc monument is missing from the island centre");
  assert.equal(monument.scale, 1, "the authored 40 m monument scale is sufficient and must not cover the whole shoal");
  assert.equal(monument.yaw, 0.05, "the disc stays oblique enough to show thickness instead of a flat face-on coin");
  assert.equal(monument.y_offset, 4.6);
});

test("rib crown keeps its monumental scale but is seated deeply enough for the sloped shore", () => {
  const { placements } = JSON.parse(readFileSync(worldPath("placements.json"), "utf8"));
  const crown = placements.find((p: { asset: string; x: number; z: number }) => p.asset === "monument_rib_crown_a" && p.x === 150 && p.z === 1830);
  assert.ok(crown, "the monumental rib crown is missing");
  assert.equal(crown.scale, 1, "the authored >100 m crown scale remains intact");
  assert.equal(crown.yaw, -1.85, "the crown keeps its composed open-side orientation");
  assert.ok(crown.y_offset <= -2.2 && crown.y_offset >= -3.2, `crown y_offset ${crown.y_offset} is outside the grounded-but-visible footing band`);
});

test("ruin field forms a distributed slope band with restrained debris", () => {
  const { placements } = JSON.parse(readFileSync(worldPath("placements.json"), "utf8"));
  const walls = placements.filter((p: { asset: string; scatter?: unknown }) => p.asset === "ruin_wall_a" && !p.scatter);
  const inCore = (p: { x: number; z: number }) => p.x >= 510 && p.x <= 565 && p.z >= 1425 && p.z <= 1475;
  const inWest = (p: { x: number; z: number }) => p.x >= 496 && p.x <= 515 && p.z >= 1478 && p.z <= 1492;
  const inEast = (p: { x: number; z: number }) => p.x >= 574 && p.x <= 606 && p.z >= 1484 && p.z <= 1488;
  const coreWalls = walls.filter((p: { x: number; z: number }) => inCore(p));
  const westWalls = walls.filter((p: { x: number; z: number }) => inWest(p));
  const eastWalls = walls.filter((p: { x: number; z: number }) => inEast(p));
  assert.equal(coreWalls.length, 5, `expected the original colonnade-core ruin walls to remain, got ${coreWalls.length}`);
  assert.equal(westWalls.length, 2, `expected two western downhill ruin-band anchors, got ${westWalls.length}`);
  assert.equal(eastWalls.length, 2, `expected two eastern ruin-band anchors near the crystal pit, got ${eastWalls.length}`);
  assert.equal(walls.length, coreWalls.length + westWalls.length + eastWalls.length, "ruin walls must stay inside the three prescribed slope-band clusters");
  for (const p of walls) {
    assert.ok(p.y_offset <= -0.6, `ruin wall at ${p.x},${p.z} is not visibly settled into the slope`);
    assert.ok(Math.abs(p.pitch ?? 0) <= 0.2 && Math.abs(p.roll ?? 0) <= 0.2, `ruin wall at ${p.x},${p.z} is rotated too strongly for a subtle accent`);
  }
  const accentAssets = ["rock_slab_a", "scree_pile_a", "boulder_chalk_a", "boulder_chalk_c"];
  const accents = placements.filter((p: { asset: string; x: number; z: number; scatter?: unknown }) =>
    accentAssets.includes(p.asset) && !p.scatter && inCore(p));
  assert.ok(accents.length >= 3 && accents.length <= 5, `expected restrained slab/rubble/boulder accents in the ruin core, got ${accents.length}`);
  for (const p of accents) {
    assert.ok(p.scale <= 0.9, `debris accent ${p.asset} at ${p.x},${p.z} is too dominant`);
    assert.ok(p.y_offset < 0, `debris accent ${p.asset} at ${p.x},${p.z} is not slightly embedded`);
    assert.ok(Math.abs(p.pitch ?? 0) <= 0.2 && Math.abs(p.roll ?? 0) <= 0.2, `debris accent ${p.asset} at ${p.x},${p.z} is rotated too strongly`);
  }
});

test("colonnade has only three standing, individually tilted columns", () => {
  const document = JSON.parse(readFileSync(worldPath("placements.json"), "utf8"));
  const columns = document.placements.filter((p: { asset: string }) => p.asset === "column_white_a");
  assert.equal(columns.length, 3);
  for (const p of columns) {
    const tilt = Math.acos(Math.cos(p.pitch) * Math.cos(p.roll));
    assert.ok(tilt >= 6 * Math.PI / 180 && tilt <= 10 * Math.PI / 180);
  }
  const distances = columns.flatMap((a: { x: number; z: number }, i: number) => columns.slice(i + 1).map((b: { x: number; z: number }) => Math.hypot(a.x - b.x, a.z - b.z)));
  assert.ok(Math.max(...distances) > Math.min(...distances) * 1.8);
});

test("shore path frames the gate and landmark branch paths stay in the realistic width band", () => {
  const slice: Slice = JSON.parse(readFileSync(worldPath("slice.json"), "utf8"));
  for (const [x, z] of [[494.5, 1489.5], [522, 1510], [570, 1495.8], [437.5, 1429], [488, 1444], [240, 1655], [590, 1474]]) assert.equal(pathMask(slice.paths, x, z), 1);
  assert.equal(pathMask(slice.paths, 550, 1460), 0);
  assert.equal(pathMask(slice.paths, 530, 1475), 0);
  assert.equal(slice.paths?.length, 6, "two existing shore paths plus the crystal, ruin, crystal-pit and meadow branches");
  assert.equal(slice.effects?.light_columns?.length, 1, "the gate needs exactly one calibrated light column");
  assert.equal(slice.effects?.light_columns?.[0]?.id, "gate_beam");
  assert.equal(slice.effects?.crystal_glows?.length, 5, "crystal glows should be sparse landmark accents");
  assert.ok(slice.effects?.crystal_glows?.some((glow) => glow.id === "spire_pit"), "the crystal pit needs a calibrated glow anchor");
  assert.equal(slice.asset_options?.reed_cluster_a?.maxDistance, 75, "shore reeds must remain visible beyond the old 12 m pop-in range");
  for (const path of slice.paths ?? []) {
    assert.ok(path.width >= 1.8 && path.width <= 2.4, `path width ${path.width} outside the realistic 1.8-2.4 m band`);
  }
});

test("a narrow spur branches from the main path to the western crystal spire", () => {
  const slice: Slice = JSON.parse(readFileSync(worldPath("slice.json"), "utf8"));
  const spur = slice.paths?.find((p) => p.polyline.length >= 2 && p.polyline[0][0] === 445 && p.polyline[0][1] === 1440 && p.width < 2);
  assert.ok(spur, "no narrow spur branches off the main path at (445,1440)");
  const end = spur.polyline[spur.polyline.length - 1];
  assert.ok(Math.hypot(end[0] - 424, end[1] - 1412) < 0.5, `spur ends at (${end[0]},${end[1]}), not at the western spire`);
  for (const [x, z] of [[437.5, 1429], [429.5, 1419]]) assert.equal(pathMask(slice.paths, x, z), 1);
});

test("ruin path links the main path through the prescribed waypoints to the colonnade", () => {
  const slice: Slice = JSON.parse(readFileSync(worldPath("slice.json"), "utf8"));
  const ruin = slice.paths?.find((p) => p.polyline.length >= 6 && p.polyline[0][0] === 440 && p.polyline[0][1] === 1460);
  assert.ok(ruin, "no ruin path branches off the main path at (440,1460)");
  for (const [wx, wz] of [[462, 1452], [488, 1444], [516, 1436], [528, 1445]]) {
    const near = ruin.polyline.some(([x, z]) => Math.hypot(x - wx, z - wz) < 1.5);
    assert.ok(near, `ruin path misses the prescribed waypoint (${wx},${wz})`);
  }
  const end = ruin.polyline[ruin.polyline.length - 1];
  assert.ok(Math.hypot(end[0] - 552, end[1] - 1448) < 2, `ruin path ends at (${end[0]},${end[1]}), not at the eastern columns`);
  assert.ok(ruin.width >= 1.8 && ruin.width <= 2.4);
  for (const [x, z] of [[462, 1452], [488, 1444], [516, 1436], [528, 1445]]) assert.equal(pathMask(slice.paths, x, z), 1);
  const heightAt = createRepoWorldHeightSampler();
  for (const [x, z] of polylineSamples(ruin.polyline, 0.75)) {
    assert.ok(heightAt(x, z) > 180, `ruin path enters the Spiegelsee water table at (${x.toFixed(2)},${z.toFixed(2)})`);
  }
});

test("crystal-pit path links the colonnade around the pit rim back to the shore path", () => {
  const slice: Slice = JSON.parse(readFileSync(worldPath("slice.json"), "utf8"));
  const pit = slice.paths?.find((p) => p.polyline.length >= 6 && p.polyline[0][0] === 552 && p.polyline[0][1] === 1448);
  assert.ok(pit, "no crystal-pit path branches off at the eastern colonnade");
  assert.equal(pit.width, 1.8);
  for (const [x, z] of [[570, 1456], [583, 1468], [590, 1474], [598, 1484]]) {
    const near = pit.polyline.some(([px, pz]) => Math.hypot(px - x, pz - z) < 1.5);
    assert.ok(near, `crystal-pit path misses the rim waypoint (${x},${z})`);
  }
  const end = pit.polyline[pit.polyline.length - 1];
  assert.ok(Math.hypot(end[0] - 593.869, end[1] - 1490.652) < 1, `crystal-pit path ends at (${end[0]},${end[1]}), not at the shore-path junction`);
  const centreDistance = distanceToPolyline(590, 1464, pit.polyline);
  assert.ok(centreDistance > 4 && centreDistance < 12, `crystal-pit path should skirt the pit rim, not cross the centre (distance ${centreDistance.toFixed(2)})`);
  const heightAt = createRepoWorldHeightSampler();
  for (const [x, z] of polylineSamples(pit.polyline, 0.75)) {
    assert.ok(heightAt(x, z) > 190, `crystal-pit path leaves the high dry ruin shelf at (${x.toFixed(2)},${z.toFixed(2)})`);
  }
});

test("meadow path leaves the G3 camera toward the rib crown without crossing water", () => {
  const slice: Slice = JSON.parse(readFileSync(worldPath("slice.json"), "utf8"));
  const meadow = slice.paths?.find((p) => p.polyline.length >= 6 && p.polyline[0][0] === 360 && p.polyline[0][1] === 1680);
  assert.ok(meadow, "no meadow path starts at the G3 camera (360,1680)");
  const end = meadow.polyline[meadow.polyline.length - 1];
  const rib = [150, 1830];
  const startDist = Math.hypot(360 - rib[0], 1680 - rib[1]);
  assert.ok(Math.hypot(end[0] - rib[0], end[1] - rib[1]) < startDist * 0.75, "meadow path does not approach the rib crown");
  for (const [x, z] of [[352, 1686], [322, 1668], [240, 1655], [100, 1705]]) assert.equal(pathMask(slice.paths, x, z), 1);
  // the path bows south around the broad baobab trunk at (352,1675) instead of cutting through it
  assert.ok(distanceToPolyline(352, 1675, meadow.polyline) > 7, "meadow path cuts through the baobab trunk");
  const heightAt = createRepoWorldHeightSampler();
  for (const [x, z] of polylineSamples(meadow.polyline, 0.75)) {
    assert.ok(heightAt(x, z) > 180.2, `meadow path enters the Spiegelsee water table at (${x.toFixed(2)},${z.toFixed(2)})`);
  }
});

test("no static ruin, rock or crystal singles sit on the new branch paths", () => {
  const slice: Slice = JSON.parse(readFileSync(worldPath("slice.json"), "utf8"));
  const { placements } = JSON.parse(readFileSync(worldPath("placements.json"), "utf8"));
  const starts = [[445, 1440], [440, 1460], [552, 1448], [360, 1680]];
  const branches = (slice.paths ?? []).filter((p) => starts.some(([x, z]) => p.polyline[0][0] === x && p.polyline[0][1] === z));
  assert.equal(branches.length, 4);
  const watched = ["ruin_wall_a", "rock_slab_a", "crystal_cluster_b", "crystal_spire_a", "boulder_chalk_a", "boulder_chalk_b", "boulder_chalk_c", "scree_pile_a", "stump_roots_b", "ruin_arch_a", "crystal_giant_a", "cliff_chalk_wall_c"];
  for (const p of placements) {
    if (!watched.includes(p.asset) || p.scatter) continue;
    // The pre-existing spire is the intentional endpoint landmark, not newly placed path debris.
    if (p.asset === "crystal_spire_a" && p.x === 424 && p.z === 1412) continue;
    for (const path of branches) {
      const d = distanceToPolyline(p.x, p.z, path.polyline);
      assert.ok(d > path.width / 2 + 1.2, `${p.asset} at (${p.x},${p.z}) sits on the branch path (distance ${d.toFixed(2)})`);
    }
  }
});

test("targeted lush undergrowth rings reach the acacia grove at the G3 sight axis", () => {
  const { placements } = JSON.parse(readFileSync(worldPath("placements.json"), "utf8"));
  const centre = (p: { scatter?: { polygon?: [number, number][] } }) => {
    const polygon = p.scatter?.polygon ?? [];
    return [polygon.reduce((x, pt) => x + pt[0], 0) / polygon.length, polygon.reduce((z, pt) => z + pt[1], 0) / polygon.length];
  };
  const g3 = [360, 1680];
  const lush = placements.filter((p: { asset: string; scatter?: { polygon?: [number, number][]; count?: number } }) => {
    if (p.asset !== "fern_lush_a" && p.asset !== "bush_lush_a") return false;
    const [cx, cz] = centre(p);
    return Math.hypot(cx - g3[0], cz - g3[1]) < 30;
  });
  assert.ok(lush.length >= 2 && lush.length <= 6, `expected a very sparse set of G3 undergrowth rings, got ${lush.length}`);
  assert.ok(lush.some((p: { asset: string }) => p.asset === "fern_lush_a"), "no fern_lush_a undergrowth near G3");
  assert.ok(lush.some((p: { asset: string }) => p.asset === "bush_lush_a"), "no bush_lush_a undergrowth near G3");
  for (const p of lush) {
    assert.ok((p.scatter?.count ?? 99) <= 8, `undergrowth ring count ${p.scatter?.count} is not restrained`);
  }
  const total = lush.reduce((n, p) => n + (p.scatter?.count ?? 99), 0);
  assert.ok(total <= 15, `G3 undergrowth expands to ${total} instances instead of staying sparse`);
});

test("shore and cliff densification stays sparse and continues existing groups without overlap", () => {
  const { placements } = JSON.parse(readFileSync(worldPath("placements.json"), "utf8"));
  const shore = placements.filter((p: { asset: string; z: number; scatter?: unknown }) =>
    (p.asset === "shore_rocks_wet_a" || (p.asset === "boulder_chalk_b" && p.z >= 1400)) && !p.scatter);
  // The pre-package baseline is 7 shore rocks; the upper bound is the performance/composition guard.
  assert.ok(shore.length > 7 && shore.length <= 18, `expected a sparse continuation of the shore-rock groups, got ${shore.length}`);
  for (const p of shore) {
    const nearest = Math.min(...shore.filter((q: { x: number; z: number }) => q !== p).map((q: { x: number; z: number }) => Math.hypot(p.x - q.x, p.z - q.z)));
    assert.ok(nearest <= 12, `shore rock at ${p.x},${p.z} is isolated instead of continuing a group`);
  }
  const cliffAssets = ["scree_pile_a", "boulder_chalk_a", "boulder_chalk_b", "boulder_chalk_c"];
  const cliff = placements.filter((p: { asset: string; x: number; z: number; scatter?: unknown }) =>
    cliffAssets.includes(p.asset) && !p.scatter && p.x >= 660 && p.x <= 735 && p.z >= 1175 && p.z <= 1300);
  // The pre-package baseline is 14 cliff-foot pieces; the upper bound prevents broad duplication.
  assert.ok(cliff.length > 14 && cliff.length <= 21, `expected a sparse cliff-foot continuation, got ${cliff.length}`);
  let nearestPair = Infinity;
  for (const [i, p] of cliff.entries()) for (const q of cliff.slice(i + 1)) nearestPair = Math.min(nearestPair, Math.hypot(p.x - q.x, p.z - q.z));
  assert.ok(nearestPair >= 4, `cliff-foot pieces overlap visually (nearest pair ${nearestPair.toFixed(2)} m)`);
});

test("Trellis T0 dressing uses restrained individual placements and conservative asset options", () => {
  const slice = readWorldJson<Slice>("slice.json");
  const { placements } = readWorldJson<{ placements: WorldPlacement[] }>("placements.json");
  const entries = placements.filter((p: { asset: string }) => trellisT0.includes(p.asset));
  const count = (asset: string) => entries.filter((p: { asset: string }) => p.asset === asset).length;
  assert.ok(count("stump_roots_b") >= 2 && count("stump_roots_b") <= 3, `stump count ${count("stump_roots_b")} is outside the restrained forest-floor band`);
  assert.ok(count("boulder_chalk_b") >= 3 && count("boulder_chalk_b") <= 4, `boulder count ${count("boulder_chalk_b")} is outside the restrained rock band`);
  for (const asset of ["ruin_arch_a", "crystal_giant_a", "cliff_chalk_wall_c", "airship_white_violet_a"]) assert.equal(count(asset), 1, `${asset} is a single hero placement`);
  assert.ok(entries.length >= 9 && entries.length <= 12, `T0 dressing expands to ${entries.length} placements instead of staying restrained`);
  assert.equal(placements.some((p: { asset: string }) => p.asset === "trunk_broadleaf_a"), false, "the broadleaf trunk pilot must not interfere with the parallel realistic-tree work");
  for (const p of entries) {
    assert.equal(p.scatter, undefined, `${p.asset} must be an individually authored placement`);
    if (p.asset === "airship_white_violet_a") assert.ok((p.y_offset ?? 0) > 0, "the hero skyship needs positive altitude");
    else assert.ok((p.y_offset ?? 0) < 0, `${p.asset} at ${p.x},${p.z} is not deliberately embedded`);
    assert.ok(Math.abs(p.pitch ?? 0) <= 0.12 && Math.abs(p.roll ?? 0) <= 0.12, `${p.asset} at ${p.x},${p.z} uses excessive tilt`);
  }
  const options = slice.asset_options ?? {};
  assert.equal(options.stump_roots_b?.maxDistance, 160);
  assert.equal(options.boulder_chalk_b?.maxDistance, 520);
  assert.equal(options.ruin_arch_a?.maxDistance, 700);
  assert.equal(options.crystal_giant_a?.maxDistance, 850);
  assert.equal(options.cliff_chalk_wall_c?.maxDistance, 900);
  assert.equal(options.airship_white_violet_a?.maxDistance, 1600);
  assert.equal(options.airship_white_violet_a?.shadowLODs, 0);
  for (const asset of trellisT0.filter((asset) => asset !== "airship_white_violet_a")) assert.equal(options[asset]?.shadowLODs, 1, `${asset} should only shadow its nearest LOD`);
  assert.equal(slice.effects?.crystal_glows?.length, 5, "the satellite giant crystal does not justify another glow effect");

  const bookmarksPath = worldPath("bookmarks.json");
  const { bookmarks } = JSON.parse(readFileSync(bookmarksPath, "utf8"));
  const angleDelta = (a: number, b: number) => Math.atan2(Math.sin(a - b), Math.cos(a - b));
  for (const p of entries) {
    const maxDistance = options[p.asset]?.maxDistance ?? Infinity;
    const visible = bookmarks.some((bookmark: { x: number; z: number; yaw: number; fov: number }) => {
      const distance = Math.hypot(p.x - bookmark.x, p.z - bookmark.z);
      const targetYaw = Math.atan2(-(p.x - bookmark.x), -(p.z - bookmark.z));
      const halfHorizontal = Math.atan(Math.tan(bookmark.fov * Math.PI / 360) * 16 / 9);
      return distance <= maxDistance && Math.abs(angleDelta(targetYaw, bookmark.yaw)) < halfHorizontal;
    });
    assert.ok(visible, `${p.asset} at ${p.x},${p.z} has no horizontal bookmark visibility inside its render distance`);
  }
});

test("Trellis T0 hero pieces are compositionally anchored, embedded and path-clear", () => {
  const slice = readWorldJson<Slice>("slice.json");
  const { placements } = readWorldJson<{ placements: WorldPlacement[] }>("placements.json");
  const single = (asset: string) => {
    const found = placements.filter((p: { asset: string }) => p.asset === asset);
    assert.equal(found.length, 1, `${asset} should have exactly one placement`);
    return found[0];
  };
  const ruinPath = slice.paths?.find((p) => p.polyline[0][0] === 440 && p.polyline[0][1] === 1460)!;
  const pitPath = slice.paths?.find((p) => p.polyline[0][0] === 552 && p.polyline[0][1] === 1448)!;
  const arch = single("ruin_arch_a");
  assert.ok(arch.x >= 540 && arch.x <= 556 && arch.z >= 1452 && arch.z <= 1468, `ruin arch at ${arch.x},${arch.z} left the colonnade-slope composition`);
  assert.ok(arch.scale >= 0.7 && arch.scale <= 0.85, "ruin arch remains a secondary doorway rather than a new monument");
  assert.ok((arch.y_offset ?? 0) <= -0.75 && (arch.y_offset ?? 0) >= -1.2, "ruin arch must be settled into the slope without losing its opening");
  assert.ok(distanceToPolyline(arch.x, arch.z, ruinPath.polyline) > 6, "ruin arch crowds the ruin path");
  assert.ok(distanceToPolyline(arch.x, arch.z, pitPath.polyline) > 6, "ruin arch crowds the crystal-pit path");

  const giant = single("crystal_giant_a");
  const pitSpire = placements.find((p: { asset: string; x: number; z: number }) => p.asset === "crystal_spire_a" && p.x === 590 && p.z === 1464)!;
  const spireDistance = Math.hypot(giant.x - pitSpire.x, giant.z - pitSpire.z);
  assert.ok(giant.x >= 604 && giant.x <= 613 && giant.z >= 1450 && giant.z <= 1461, `crystal giant at ${giant.x},${giant.z} is outside the eastern outer pit-rim accent zone`);
  assert.ok(spireDistance >= 15 && spireDistance <= 30, `crystal giant distance to the pit spire ${spireDistance.toFixed(2)} either duplicates or disconnects the composition`);
  assert.ok(giant.scale < 0.75, "crystal giant must stay subordinate to the existing pit spire");
  assert.ok((giant.y_offset ?? 0) <= -1.2 && (giant.y_offset ?? 0) >= -1.8, "crystal giant needs convincing burial");
  assert.ok(distanceToPolyline(giant.x, giant.z, pitPath.polyline) > 10, "crystal giant crowds the crystal-pit path");

  const cliff = single("cliff_chalk_wall_c");
  assert.ok(cliff.x >= 700 && cliff.x <= 712 && cliff.z >= 1224 && cliff.z <= 1245, `cliff wall c at ${cliff.x},${cliff.z} is not the eastern lower-buttress composition`);
  assert.ok(cliff.scale >= 0.65 && cliff.scale <= 0.75, "cliff wall c should read as a lower secondary buttress");
  assert.ok((cliff.y_offset ?? 0) <= -6 && (cliff.y_offset ?? 0) >= -8, "cliff wall c needs deep terrain embedment");
  for (const old of placements.filter((p: { asset: string }) => ["cliff_chalk_wall_a", "cliff_chalk_wall_b", "cliff_chalk_corner_a", "rock_pillar_chalk_a"].includes(p.asset))) {
    const d = Math.hypot(cliff.x - old.x, cliff.z - old.z);
    assert.ok(d > 28, `cliff wall c duplicates ${old.asset} at ${old.x},${old.z} (centre distance ${d.toFixed(2)})`);
  }

  const ship = single("airship_white_violet_a");
  assert.ok((ship.y_offset ?? 0) >= 150 && (ship.y_offset ?? 0) <= 190, `hero skyship altitude offset ${ship.y_offset ?? 0} leaves the composed flight band`);
  for (const pod of placements.filter((p: { asset: string }) => p.asset === "skyship_pod_a" || p.asset === "skyship_pod_b")) {
    const d = Math.hypot(ship.x - pod.x, ship.z - pod.z);
    assert.ok(d > 75, `hero skyship is visually too close to ${pod.asset} at ${pod.x},${pod.z} (${d.toFixed(1)} m)`);
  }
  const bookmarksPath = worldPath("bookmarks.json");
  const { bookmarks } = JSON.parse(readFileSync(bookmarksPath, "utf8"));
  const angleDelta = (a: number, b: number) => Math.atan2(Math.sin(a - b), Math.cos(a - b));
  const inHorizontalFrame = (bookmark: { x: number; z: number; yaw: number; fov: number }) => {
    const targetYaw = Math.atan2(-(ship.x - bookmark.x), -(ship.z - bookmark.z));
    const halfHorizontal = Math.atan(Math.tan(bookmark.fov * Math.PI / 360) * 16 / 9);
    return Math.abs(angleDelta(targetYaw, bookmark.yaw)) < halfHorizontal;
  };
  assert.ok(["F2", "H2"].some((id) => inHorizontalFrame(bookmarks.find((b: { id: string }) => b.id === id)!)), "hero skyship must be visible from a flight/horizon bookmark");
});

test("Trellis T0 detail pieces continue established groups without overlap or path intrusion", () => {
  const slice = readWorldJson<Slice>("slice.json");
  const { placements } = readWorldJson<{ placements: WorldPlacement[] }>("placements.json");
  const stumps = placements.filter((p: { asset: string }) => p.asset === "stump_roots_b");
  const oldForestFloor = placements.filter((p: { asset: string }) => p.asset === "stump_roots_a" || p.asset === "log_fallen_a");
  for (const p of stumps) {
    assert.ok(p.x >= 200 && p.x <= 290 && p.z >= 1480 && p.z <= 1560, `stump_roots_b at ${p.x},${p.z} left the established forest-floor group`);
    const nearest = Math.min(...oldForestFloor.map((q: { x: number; z: number }) => Math.hypot(p.x - q.x, p.z - q.z)));
    assert.ok(nearest >= 10 && nearest <= 20, `stump_roots_b at ${p.x},${p.z} neither overlaps nor continues the deadwood group (nearest ${nearest.toFixed(2)} m)`);
    assert.ok(p.scale >= 0.75 && p.scale <= 1.1, `stump_roots_b at ${p.x},${p.z} has an implausible scale`);
  }

  const boulders = placements.filter((p: { asset: string }) => p.asset === "boulder_chalk_b");
  const cliffFoot = boulders.filter((p: { x: number; z: number }) => p.x >= 660 && p.x <= 725 && p.z >= 1175 && p.z <= 1265);
  const shore = boulders.filter((p: { x: number; z: number }) => p.x >= 600 && p.x <= 660 && p.z >= 1525 && p.z <= 1575);
  assert.equal(cliffFoot.length, 2, "exactly two restrained boulder_chalk_b accents continue the cliff-foot groups");
  assert.equal(shore.length, 2, "exactly two restrained boulder_chalk_b accents continue the shore groups");
  const oldRockAccents = placements.filter((p: { asset: string }) => ["shore_rocks_wet_a", "scree_pile_a", "boulder_chalk_a", "boulder_chalk_c", "rock_slab_a"].includes(p.asset));
  for (const p of boulders) {
    const nearest = Math.min(...oldRockAccents.map((q: { x: number; z: number }) => Math.hypot(p.x - q.x, p.z - q.z)));
    assert.ok(nearest >= 4.5 && nearest <= 12, `boulder_chalk_b at ${p.x},${p.z} overlaps or isolates itself (nearest ${nearest.toFixed(2)} m)`);
  }

  for (const p of placements.filter((entry: { asset: string }) => trellisT0.includes(entry.asset) && entry.asset !== "airship_white_violet_a")) {
    for (const path of slice.paths ?? []) {
      const clearance = distanceToPolyline(p.x, p.z, path.polyline) - path.width / 2;
      assert.ok(clearance > 1.2, `${p.asset} at ${p.x},${p.z} intrudes into a path (edge clearance ${clearance.toFixed(2)} m)`);
    }
  }
});

test("Trellis T1 batch uses restrained exact individual placements and conservative render options", () => {
  const { placements } = readWorldJson<{ placements: WorldPlacement[] }>("placements.json");
  const slice = readWorldJson<Slice>("slice.json");
  const t1Assets = trellisT1 as readonly string[];
  const entries = placements.filter((p) => t1Assets.includes(p.asset));
  assert.equal(entries.length, 12, "the T1 detail batch must stay restrained at 12 authored singles");
  for (const asset of trellisT1) {
    const owned = entries.filter((p) => p.asset === asset);
    assert.equal(owned.length, trellisT1Positions[asset].length, `${asset} has the wrong T1 placement count`);
    const actual = owned.map((p) => `${p.x},${p.z}`).sort();
    const expected = trellisT1Positions[asset].map(([x, z]) => `${x},${z}`).sort();
    assert.deepEqual(actual, expected, `${asset} moved away from its authored T1 positions`);
    if (owned.length > 1) assert.equal(new Set(owned.map((p) => p.yaw)).size, owned.length, `${asset} repeats a silhouette yaw`);
  }
  for (const p of entries) {
    assert.equal(p.scatter, undefined, `${p.asset} must remain an individually authored placement`);
    assert.ok((p.y_offset ?? 0) < 0, `${p.asset} at ${p.x},${p.z} is not deliberately embedded`);
    assert.ok(Math.abs(p.pitch ?? 0) <= 0.1 && Math.abs(p.roll ?? 0) <= 0.1, `${p.asset} at ${p.x},${p.z} uses excessive tilt`);
  }
  const expectedOptions: Record<TrellisT1Asset, { maxDistance: number; shadowLODs: number }> = {
    scree_pile_b: { maxDistance: 520, shadowLODs: 1 },
    paving_broken_a: { maxDistance: 320, shadowLODs: 1 },
    ruin_blocks_d: { maxDistance: 320, shadowLODs: 1 },
    column_broken_b: { maxDistance: 520, shadowLODs: 1 },
    capital_fallen_a: { maxDistance: 260, shadowLODs: 1 },
    lintel_fallen_a: { maxDistance: 420, shadowLODs: 1 },
  };
  for (const asset of trellisT1) assert.deepEqual(slice.asset_options?.[asset], expectedOptions[asset], `${asset} render options drifted`);
  assert.equal(slice.effects?.light_columns?.length, 1, "T1 must not add another light-column effect");
  assert.equal(slice.effects?.crystal_glows?.length, 5, "T1 must not add glow effects");
});

test("Trellis T1 scree variant fills talus gaps without crowding existing pieces", () => {
  const { placements } = readWorldJson<{ placements: WorldPlacement[] }>("placements.json");
  const scree = placements.filter((p) => p.asset === "scree_pile_b");
  assert.equal(scree.length, 3);
  const oldScree = placements.filter((p) => p.asset === "scree_pile_a" && p.x >= 660 && p.x <= 735 && p.z >= 1175 && p.z <= 1300);
  for (const p of scree) {
    assert.ok(p.x >= 688 && p.x <= 732 && p.z >= 1205 && p.z <= 1266, `scree_pile_b at ${p.x},${p.z} left the Mittelrücken talus apron`);
    assert.ok(p.scale >= 0.7 && p.scale <= 0.9, `scree_pile_b at ${p.x},${p.z} has an implausible scale`);
    assert.ok((p.y_offset ?? 0) <= -0.1 && (p.y_offset ?? 0) >= -0.18, `scree_pile_b at ${p.x},${p.z} is not shallowly embedded`);
    const nearest = Math.min(...oldScree.map((q) => Math.hypot(p.x - q.x, p.z - q.z)));
    assert.ok(nearest >= 8 && nearest <= 11, `scree_pile_b at ${p.x},${p.z} fails to continue the existing talus spacing (${nearest.toFixed(2)} m)`);
    // The T0 placements are integrated on a sibling branch; keep the lower-buttress centre explicit here.
    assert.ok(Math.hypot(p.x - 706, p.z - 1234) > 23, `scree_pile_b at ${p.x},${p.z} crowds the reserved T0 lower-buttress anchor`);
  }
  for (const [i, p] of scree.entries()) for (const q of scree.slice(i + 1)) {
    const distance = Math.hypot(p.x - q.x, p.z - q.z);
    assert.ok(distance >= 11, `scree_pile_b placements overlap at ${p.x},${p.z} and ${q.x},${q.z} (${distance.toFixed(2)} m)`);
  }
});

test("Trellis T1 pieces keep spacing, path clearance and distributed ruin composition", () => {
  const slice = readWorldJson<Slice>("slice.json");
  const { placements } = readWorldJson<{ placements: WorldPlacement[] }>("placements.json");
  const t1Assets = trellisT1 as readonly string[];
  const entries = placements.filter((p) => t1Assets.includes(p.asset));
  for (const p of entries) {
    for (const path of slice.paths ?? []) {
      const clearance = distanceToPolyline(p.x, p.z, path.polyline) - path.width / 2;
      assert.ok(clearance > 8, `${p.asset} at ${p.x},${p.z} intrudes toward a path (edge clearance ${clearance.toFixed(2)} m)`);
    }
  }
  let nearestPair = Infinity;
  for (const [i, p] of entries.entries()) for (const q of entries.slice(i + 1)) nearestPair = Math.min(nearestPair, Math.hypot(p.x - q.x, p.z - q.z));
  assert.ok(nearestPair >= 7.5, `T1 placements crowd each other (nearest pair ${nearestPair.toFixed(2)} m)`);

  const hardscapeAssets = ["shore_rocks_wet_a", "scree_pile_a", "boulder_chalk_a", "boulder_chalk_c", "rock_slab_a", "ruin_wall_a", "crystal_cluster_b", "crystal_spire_a", "column_white_a", "bridge_arch_a", "log_fallen_a", "stump_roots_a"];
  const oldHardscape = placements.filter((p) => hardscapeAssets.includes(p.asset) && !p.scatter);
  for (const p of entries) {
    const nearest = Math.min(...oldHardscape.map((q) => Math.hypot(p.x - q.x, p.z - q.z)));
    assert.ok(nearest >= 5, `${p.asset} at ${p.x},${p.z} risks overlap with existing hardscape (${nearest.toFixed(2)} m)`);
  }

  const ruinAssets = ["paving_broken_a", "ruin_blocks_d", "column_broken_b", "capital_fallen_a", "lintel_fallen_a"];
  const ruin = entries.filter((p) => ruinAssets.includes(p.asset));
  assert.equal(ruin.length, 9, "the ruin rubble/paving group must stay restrained");
  assert.equal(ruin.filter((p) => p.x >= 500 && p.x <= 516 && p.z >= 1455 && p.z <= 1485).length, 2, "the western downhill ruin band needs exactly one paving fragment and one block group");
  assert.equal(ruin.filter((p) => p.x >= 520 && p.x <= 545 && p.z >= 1455 && p.z <= 1480).length, 4, "the colonnade downhill core lost its four-piece debris chain");
  assert.equal(ruin.filter((p) => p.x >= 560 && p.z <= 1445).length, 2, "the upper eastern shelf needs exactly one paving fragment and one fallen lintel");
  assert.equal(ruin.filter((p) => p.x >= 610).length, 1, "the crystal-pit ruin edge gets exactly one restrained block group");
  for (const p of ruin) {
    assert.ok(p.scale >= 0.5 && p.scale <= 0.85, `${p.asset} at ${p.x},${p.z} has an implausible rubble scale`);
    assert.ok((p.y_offset ?? 0) <= -0.2 && (p.y_offset ?? 0) >= -0.35, `${p.asset} at ${p.x},${p.z} is outside the deliberate ruin burial band`);
  }
});

test("world content includes real terrain and only registered placed assets", () => {
  const files = sharedWorldFiles();
  assert.equal([...files.keys()].filter((p) => p.endsWith(".r16")).length, 256);
  for (const key of ["terrain/manifest.json", "slice.json", "hydrology.json", "placements.json", "assets/crystal_cluster_b.glb", "assets/crystal_spire_a.glb", "assets/bridge_arch_a.glb", "assets/lake_shore_a.glb", ...registeredPlacedAssets.map((asset) => `assets/${asset}.glb`)]) assert.ok(files.has(key));
  assert.equal([...files.keys()].filter((p) => p.endsWith(".glb")).length, 5 + registeredPlacedAssets.length);
});
for (const asset of ["bridge_arch_a", "lake_shore_a", "island_shoal_a", "crystal_spire_a", ...registeredPlacedAssets]) test(`${asset} export contains the LODs declared in asset.json`, () => {
  const glbPath = sharedWorldFiles().get(`assets/${asset}.glb`)!;
  const glb = readFileSync(glbPath);
  assert.equal(glb.toString("ascii", 0, 4), "glTF");
  const document = JSON.parse(glb.toString("utf8", 20, 20 + glb.readUInt32LE(12)));
  const meta = JSON.parse(readFileSync(resolve(dirname(glbPath), "../asset.json"), "utf8")) as { lod_triangles: unknown[] };
  const actual = document.nodes.map((node: { name?: string }) => node.name).filter((name?: string) => name?.startsWith(`${asset}_LOD`)).sort();
  assert.deepEqual(actual, meta.lod_triangles.map((_, lod) => `${asset}_LOD${lod}`));
});
test("world content rejects non-exported and unknown assets, empty placements work, failed gate propagates", () => {
  const repo = mkdtempSync(resolve(tmpdir(), "vr-content-"));
  const write = (path: string, data: string) => writeFileSync(resolve(repo, path), data);
  try {
    for (const p of ["tools", "world/terrain/runtime", "assets/crystals/crystal"]) mkdirSync(resolve(repo, p), { recursive: true });
    write("tools/vr.py", "pass\n");
    write("world/placements.json", '{"placements":[]}');
    assert.equal(worldFiles(repo).size, 3);
    write("world/placements.json", '{"placements":[{"asset":"unknown"}]}');
    assert.throws(() => worldFiles(repo), /Unshippable/);
    write("world/placements.json", '{"placements":[{"asset":"crystal"}]}');
    write("assets/crystals/crystal/asset.json", '{"status":"approved"}');
    assert.throws(() => worldFiles(repo), /not exported/);
    write("tools/vr.py", "raise SystemExit(1)\n");
    assert.throws(() => worldFiles(repo), /Command failed/);
  } finally { rmSync(repo, { recursive: true, force: true }); }
});
