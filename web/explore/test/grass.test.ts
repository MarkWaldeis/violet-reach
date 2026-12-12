import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { PerspectiveCamera, Scene } from "three/webgpu";
import { warmScene } from "../src/scene-warmup.ts";

if (typeof globalThis.ImageData === "undefined") {
  (globalThis as Record<string, unknown>).ImageData = class ImageData {
    readonly width: number; readonly height: number; readonly data: Uint8ClampedArray;
    constructor(data: Uint8ClampedArray, width: number, height: number) {
      this.data = data; this.width = width; this.height = height;
    }
  };
}
const hooks = registerHooks({
  load(url, context, nextLoad) {
    if (!url.endsWith(".json?raw")) return nextLoad(url, context);
    const raw = readFileSync(new URL(url.replace(/\?raw$/, "")), "utf8");
    return { format: "module", shortCircuit: true, source: `export default ${JSON.stringify(raw)};` };
  },
});
const { buildBladeClump, clumpTriangles } = await import("../src/grass-clump.ts");
const { GrassMacroSampler, cellScatterCapacity, cellScatterOrder, cellScatterPositionAt, cellScatterPositions, hash2 } = await import("../src/grass-macro.ts");
const {
  grassMaterial,
  grassPaletteProbe,
  GRASS_ACROSS_SHADE_BASE,
  GRASS_ACROSS_SHADE_STRENGTH,
  GRASS_BACKLIGHT_CONTRE_JOUR,
  GRASS_BLADE_HEIGHT_VARIATION,
  GRASS_CANOPY_AO_HEIGHT,
  GRASS_CANOPY_AO_MIN,
  GRASS_COLOR_INSTANCE_MIX,
  GRASS_SEED_HEAD_DESATURATION,
  GRASS_STEM_ARCHETYPE_SHARE,
  GRASS_STEM_HEIGHT,
  GRASS_STEM_ROLE,
  GRASS_STEM_TUFT_HEIGHT,
  GRASS_TIP_DESATURATION,
  GRASS_ROOT_SHADE,
  GRASS_WIDTH_FADE_DECOUPLE,
  GRASS_WIDTH_BOOST_FAR,
  GRASS_WIDTH_BOOST_NEAR,
} = await import("../src/grass-material.ts");
const {
  GrassSystem,
  grassAerialDensityFactor,
  grassCorrectedMacroTint,
  grassDistanceVisibleCount,
  grassFadeEnvelope,
  GRASS_HEIGHT_FADE_START_FRACTION,
  GRASS_DISTANCE_FADE_START_FRACTION,
  GRASS_DISTANCE_FADE_END_FRACTION,
  grassInstanceDryMix,
  grassInstanceWidthScale,
  grassMacroShade,
  grassSectorSlotUpperBound,
  GRASS_AERIAL_DENSITY_END,
  GRASS_AERIAL_DENSITY_FACTOR,
  GRASS_AERIAL_DENSITY_START,
  GRASS_AERIAL_WIDTH_FACTOR,
  GRASS_CLUMP_SHAPE,
  GRASS_DISTANCE_DENSITY_FACTOR,
  GRASS_DRY_MIX_EXPONENT,
  GRASS_FAR_WIDTH_FACTOR,
  GRASS_QUALITY,
  GRASS_SCATTER_DECORRELATION_RADIUS,
  srgbToLinear,
} = await import("../src/grass-system.ts");
hooks.deregister();

function uniformGrassSampler(densityByte = 255, dryByte = 0, tint: [number, number, number] = [100, 120, 60], canopyByte = 255) {
  const w = 8, h = 8;
  const data = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) { data[i * 4] = densityByte; data[i * 4 + 1] = 200; data[i * 4 + 2] = dryByte; data[i * 4 + 3] = canopyByte; }
  const cd = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) { cd[i * 4] = tint[0]; cd[i * 4 + 1] = tint[1]; cd[i * 4 + 2] = tint[2]; cd[i * 4 + 3] = 255; }
  return GrassMacroSampler.fromImageData(new ImageData(data, w, h), new ImageData(cd, w, h), { minX: -4096, minZ: -4096, size: 8192 });
}

/** Pump frame slices until the streaming working set is complete, then settle the readiness counters. */
function pumpGrass(sys, x: number, z: number, py?: number, maxFrames = 120) {
  for (let i = 0; i < maxFrames; i++) {
    sys.update(x, z, py);
    if (i > 0 && sys.stats.pending === 0 && sys.stats.building === 0) {
      sys.update(x, z, py); // pendingVisible is sampled before the build slice; settle it one frame later
      return;
    }
  }
  throw new Error(`grass streaming did not finish within ${maxFrames} frames`);
}

function vertexDistance(pos, a: number, b: number) {
  return Math.hypot(pos.getX(a) - pos.getX(b), pos.getY(a) - pos.getY(b), pos.getZ(a) - pos.getZ(b));
}

/** Full root/mid widths per blade; curved rows use stride 5, straight distance rows stride 3. */
function clumpRowWidths(geometry, curved = true, blades = 6) {
  const pos = geometry.getAttribute("position");
  const stride = curved ? 5 : 3;
  const rows: Array<{ root: number; mid: number | null }> = [];
  for (let b = 0; b < blades; b++) {
    const base = b * stride;
    rows.push({
      root: vertexDistance(pos, base, base + 1),
      mid: curved ? vertexDistance(pos, base + 2, base + 3) : null,
    });
  }
  return rows;
}

/** Radius of each blade root centre around the clump origin (the width pair cancels in the mean). */
function clumpRootCentreRadii(geometry, curved = true, blades = 6) {
  const pos = geometry.getAttribute("position");
  const stride = curved ? 5 : 3;
  const radii: number[] = [];
  for (let b = 0; b < blades; b++) {
    const base = b * stride;
    const x = (pos.getX(base) + pos.getX(base + 1)) * 0.5;
    const z = (pos.getZ(base) + pos.getZ(base + 1)) * 0.5;
    radii.push(Math.hypot(x, z));
  }
  return radii;
}

/** Signed root displacement along the blade's lean direction, recovered from the generated vertices. */
function clumpSignedRootDisplacements(geometry, blades = 6) {
  const pos = geometry.getAttribute("position");
  const out: number[] = [];
  for (let b = 0; b < blades; b++) {
    const base = b * 5;
    const cx = (pos.getX(base) + pos.getX(base + 1)) * 0.5;
    const cz = (pos.getZ(base) + pos.getZ(base + 1)) * 0.5;
    const lx = pos.getX(base + 4) - cx;
    const lz = pos.getZ(base + 4) - cz;
    const len = Math.hypot(lx, lz);
    out.push((cx * lx + cz * lz) / len);
  }
  return out;
}

function pearson(xs: number[], ys: number[]) {
  const mx = xs.reduce((sum, x) => sum + x, 0) / xs.length;
  const my = ys.reduce((sum, y) => sum + y, 0) / ys.length;
  let num = 0, dx = 0, dy = 0;
  for (let i = 0; i < xs.length; i++) {
    num += (xs[i] - mx) * (ys[i] - my);
    dx += (xs[i] - mx) ** 2;
    dy += (ys[i] - my) ** 2;
  }
  return num / Math.sqrt(dx * dy);
}

test("clump geometry: tapered blades with wind channels, budget triangle count", () => {
  const g = buildBladeClump({ blades: 6 });
  const pos = g.getAttribute("position");
  const uv = g.getAttribute("uv");
  const col = g.getAttribute("color");
  assert.ok(pos && uv && col, "position/uv/color vorhanden");
  assert.equal(pos.count, uv.count);
  assert.equal(col.itemSize, 4);
  // blades fan outward: not all vertices at origin
  const xs = new Set<number>(), zs = new Set<number>();
  for (let i = 0; i < pos.count; i++) { xs.add(pos.getX(i).toFixed(4)); zs.add(pos.getZ(i).toFixed(4)); }
  assert.ok(xs.size > 4 && zs.size > 4, "Blätter verteilen sich radial");
  // height fractions span 0..1
  let hMin = 1, hMax = 0;
  for (let i = 0; i < uv.count; i++) { hMin = Math.min(hMin, uv.getY(i)); hMax = Math.max(hMax, uv.getY(i)); }
  assert.equal(hMin, 0);
  assert.ok(hMax > 0.99);
  // 3 triangles per blade — budget guard
  assert.equal(clumpTriangles({ blades: 6 }), 18);
  assert.equal(g.getIndex()!.count / 3, 18);
  // heights positive, roots at y=0
  let yMin = Infinity, yMax = -Infinity;
  for (let i = 0; i < pos.count; i++) { yMin = Math.min(yMin, pos.getY(i)); yMax = Math.max(yMax, pos.getY(i)); }
  assert.ok(yMin >= 0, `keine negativen Höhen: ${yMin}`);
  assert.ok(yMax > 0.3 && yMax < 1.2, `plausible Büschelhöhe: ${yMax}`);

  // Phase-4.2 silhouette defaults: narrower blades, stronger fan/arc, wider independent root scatter
  // and a less triangular mid row — all without increasing the 18-triangle near budget.
  const explicitTuned = buildBladeClump({ width: 0.045, spread: 0.68, arc: 0.90, rootRadius: 0.16, midWidth: 0.38 });
  assert.deepEqual(Array.from(pos.array), Array.from(explicitTuned.getAttribute("position").array), "Defaults entsprechend der abgestimmten Silhouette");
  const radii = clumpRootCentreRadii(g);
  assert.ok(Math.max(...radii) > 0.09, `Wurzeln streuen über den alten ±4.5-cm-Kern hinaus: ${radii.map((r) => r.toFixed(3)).join("/")}`);
  assert.ok(Math.max(...radii) <= 0.16 + 1e-6, `Wurzelradius bleibt bei maximal ±16 cm: ${Math.max(...radii)}`);
  const signedRoots = clumpSignedRootDisplacements(g);
  assert.ok(Math.min(...signedRoots) < 0 && Math.max(...signedRoots) > 0, "Wurzelversatz nutzt beide Seiten der Büschelmitte");

  // Statistical guard for the independent hRoot family: flexibility still comes from h2. Over 32
  // deterministic seeds the signed root displacement must not move in lockstep with that channel.
  const flexes: number[] = [], independentRoots: number[] = [];
  for (let seed = 1; seed <= 32; seed++) {
    const sample = buildBladeClump({ seed });
    const colors = sample.getAttribute("color");
    const roots = clumpSignedRootDisplacements(sample);
    for (let blade = 0; blade < 6; blade++) {
      flexes.push(colors.getY(blade * 5));
      independentRoots.push(roots[blade]);
    }
    sample.dispose();
  }
  const rootFlexCorrelation = pearson(flexes, independentRoots);
  assert.ok(Math.abs(rootFlexCorrelation) < 0.08, `Wurzelhash unabhängig von Flex/Neigung (Korrelation ${rootFlexCorrelation.toFixed(4)})`);

  const rowWidths = clumpRowWidths(g);
  for (const [blade, widths] of rowWidths.entries()) {
    assert.ok(Math.abs(widths.mid! / widths.root - 0.76) < 1e-5, `Blatt ${blade}: Mitte behält 76% der Wurzelbreite statt extrem zuzuspitzen`);
  }
  const far = buildBladeClump({ blades: 6, curved: false });
  assert.equal(clumpTriangles({ blades: 6, curved: false }), 6, "Fern-LOD: ein Dreieck pro Halm");
  assert.equal(far.getIndex()!.count / 3, 6);
  assert.equal(far.getAttribute("position").count, 18, "Wurzelpaar + Spitze je Halm");
});

test("production grass shape and far/aerial compensation use the tuned parameters", () => {
  assert.deepEqual(GRASS_CLUMP_SHAPE, {
    blades: 8,
    height: 0.52,
    width: 0.034,
    spread: 0.68,
    arc: 0.9,
    rootRadius: 0.16,
    midWidth: 0.38,
    seed: 3,
  }, "Produktions-Büschel: 8 feine Halme statt 6 für dichtere Wiesen, breite Wurzelstreuung, Bogen/Fächer");
  assert.equal(GRASS_FAR_WIDTH_FACTOR, 1.18, "Ferngeometrie kompensiert die schmalere Nahsilhouette nur moderat");
  assert.equal(GRASS_AERIAL_WIDTH_FACTOR, 1.32, "Flight-Geometrie ist breiter, aber absolut nicht breiter als die alten 4.5-cm-Schwerter");
  assert.ok(GRASS_CLUMP_SHAPE.width * GRASS_AERIAL_WIDTH_FACTOR < 0.045 + 1e-9, "Aerial-Breite bleibt unter der alten Schwertbreite");
  assert.equal(GRASS_DISTANCE_DENSITY_FACTOR, 0.50, "weniger, dafür etwas breitere Fernhalme gegen dunklen Punktnoise");

  // The constructor must actually use these constants for its shared near geometry.
  const sys = new GrassSystem(uniformGrassSampler(), () => 10, { viewDistance: 0, density: 1, buildBudgetMs: 0 });
  sys.update(8, 8);
  const mesh = sys.group.children[0] as unknown as { geometry: { getAttribute(name: string): { array: ArrayLike<number>; count: number } } };
  const expectedNear = buildBladeClump({ ...GRASS_CLUMP_SHAPE, curved: true });
  assert.equal(mesh.geometry.getAttribute("position").count, 40, "nahe Produktionsgeometrie ist ein 24-Dreiecks-Büschel");
  assert.deepEqual(
    Array.from(mesh.geometry.getAttribute("position").array),
    Array.from(expectedNear.getAttribute("position").array),
    "GrassSystem verwendet exakt die abgestimmte Produktions-Büschelgeometrie",
  );
  expectedNear.dispose();
  sys.dispose();

  assert.equal(grassDistanceVisibleCount(1000, 20, 20, 40, GRASS_DISTANCE_DENSITY_FACTOR), 1000, "volle Dichte vor der Rampe");
  assert.equal(grassDistanceVisibleCount(1000, 30, 20, 40, GRASS_DISTANCE_DENSITY_FACTOR), 750, "gleichmäßige smoothstep-Verdünnung in der Rampe");
  assert.equal(grassDistanceVisibleCount(1000, 39.999, 20, 40, GRASS_DISTANCE_DENSITY_FACTOR), 500, "50% Präfix am Fernende");
  assert.equal(grassDistanceVisibleCount(1000, 40, 20, 40, GRASS_DISTANCE_DENSITY_FACTOR), 0, "hinter fadeEnd bleibt der Nullschnitt unverändert");
});

test("macro sampler: bilinear density channels, out-of-bounds zero", () => {
  const mk = (w: number, h: number, fill: (x: number, y: number) => [number, number, number, number]) => {
    const data = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const [r, g, b, a] = fill(x, y);
      const o = (y * w + x) * 4;
      data[o] = r; data[o + 1] = g; data[o + 2] = b; data[o + 3] = a;
    }
    return new ImageData(data, w, h);
  };
  const grass = mk(4, 4, () => [255, 128, 0, 255]); // density 1, height .5, dry 0, canopy 1
  const color = mk(4, 4, () => [120, 130, 60, 200]);
  const s = GrassMacroSampler.fromImageData(grass, color, { minX: 0, minZ: 0, size: 100 });
  const c = s.sample(50, 50);
  assert.ok(c.density > 0.95, `Dichte ~1: ${c.density}`);
  assert.ok(Math.abs(c.heightScale - 0.5) < 0.02, `Höhe ~0.5: ${c.heightScale}`);
  assert.equal(c.dryMix, 0);
  assert.ok(c.canopyShadow > 0.95);
  assert.ok(Math.abs(c.tintR - 120 / 255) < 0.02, `tint passt: ${c.tintR}`);
  const outside = s.sample(-50, 50);
  assert.equal(outside.density, 0, "außerhalb: kein Gras");
  assert.equal(s.densityCellMax(0, 0, 100, 100), 1, "Zell-Maximum erkennt volle Dichte");
  assert.equal(s.densityCellMax(-80, 0, -20, 50), 0, "Zell-Maximum außerhalb ist null");
  // gradient: left half zero, right half one → middle samples interpolate
  const grad = mk(4, 1, (x) => [x < 2 ? 0 : 255, 0, 0, 255]);
  const s2 = GrassMacroSampler.fromImageData(grad, color, { minX: 0, minZ: 0, size: 4 });
  const mid = s2.sample(2, 0.5).density;
  assert.ok(mid > 0.1 && mid < 0.9, `Bilinear-Interpolation: ${mid}`);
});

test("cell scatter helpers: deterministic, jittered inside cell, reproducible count", () => {
  const a = cellScatterPositions(3, 7, 16, 100, 7);
  const b = cellScatterPositions(3, 7, 16, 100, 7);
  assert.deepEqual(a, b, "deterministisch");
  for (const p of a) {
    assert.ok(p.x >= 48 && p.x < 64, `x in Zelle: ${p.x}`);
    assert.ok(p.z >= 112 && p.z < 128, `z in Zelle: ${p.z}`);
  }
  const other = cellScatterPositions(4, 7, 16, 100, 7);
  assert.notDeepEqual(a[0], other[0], "benachbarte Zellen unterscheiden sich");
  assert.ok(hash2(1, 2) !== hash2(1, 2, 1), "seed wirkt");

  const total = cellScatterCapacity(100);
  assert.equal(total, a.length, "Kapazität ist die n²-Rastergröße");
  for (let i = 0; i < total; i++) assert.deepEqual(cellScatterPositionAt(3, 7, 16, 100, 7, i), a[i], `indexierter Kandidat ${i}`);
  const order = cellScatterOrder(total, 113.17);
  assert.equal(order.length, total);
  assert.equal(new Set(order).size, total, "Permutation ohne Duplikate");
});

test("32 m sector scatter: capacity, deterministic positions and spatially uniform prefixes", () => {
  const target = Math.round(32 * 32 * 5.5);
  assert.equal(target, 5632, "Zielinstanzen eines vollen Hochqualitäts-Sektors");
  const total = cellScatterCapacity(target);
  assert.equal(total, 5625, "75×75-Kandidatenraster im 32-m-Sektor");
  const a = cellScatterPositions(3, 7, 32, target, 7);
  const b = cellScatterPositions(3, 7, 32, target, 7);
  assert.equal(a.length, total);
  assert.deepEqual(a.slice(0, 32), b.slice(0, 32), "Sektor-Scatter ist deterministisch");
  for (const p of a) {
    assert.ok(p.x >= 96 && p.x < 128, `x im 32-m-Sektor: ${p.x}`);
    assert.ok(p.z >= 224 && p.z < 256, `z im 32-m-Sektor: ${p.z}`);
  }

  const order = cellScatterOrder(total, 113.17);
  assert.equal(new Set(order).size, total, "Permutation ohne Duplikate");
  // Distance LOD renders count prefixes: the first half must already cover all quadrants instead
  // of filling the large sector row-by-row. Bounds are deliberately loose; exact counts are seed-dependent.
  const half = Math.floor(total / 2), quadrants = [0, 0, 0, 0], n = Math.sqrt(total);
  assert.equal(n, 75);
  for (let i = 0; i < half; i++) {
    const idx = order[i], gx = idx % n, gz = Math.floor(idx / n);
    quadrants[(gx >= n / 2 ? 1 : 0) + (gz >= n / 2 ? 2 : 0)]++;
  }
  for (const q of quadrants) assert.ok(q >= total * 0.08, `Präfix räumlich gestreut: ${quadrants.join("/")}`);
});

test("grass material constructs nodes without renderer", () => {
  const m = grassMaterial();
  assert.ok(m.positionNode, "positionsverschiebung vorhanden");
  assert.ok(m.colorNode, "farbverlauf vorhanden");
  assert.ok(m.roughnessNode, "rauheit vorhanden");
  m.dispose();
  const probe = grassPaletteProbe();
  assert.ok(probe.lushTip.g > probe.lushTip.r, "saftiges Grün bleibt grün-dominant");
});

test("grass material tuning softens fins and decorrelates colour variation per instance", () => {
  assert.equal(GRASS_WIDTH_BOOST_NEAR, 1.22, "nahe Width-Basis unverändert");
  assert.equal(GRASS_WIDTH_BOOST_FAR, 1.32, "Fern-Width-Boost deutlich unter den alten 1.45");
  assert.equal(GRASS_ROOT_SHADE, 0.68, "Wurzeln bleiben bodennah statt als dunkle Schwerter abzulesen");
  assert.equal(GRASS_ACROSS_SHADE_STRENGTH, 0.14, "Quer-Shading-Amplitude reduziert");
  assert.equal(GRASS_ACROSS_SHADE_BASE, 0.90, "Kantenhelligkeit hält die mittlere Helligkeit stabil");
  const acrossEdge = GRASS_ACROSS_SHADE_BASE;
  const acrossCenter = GRASS_ACROSS_SHADE_BASE + GRASS_ACROSS_SHADE_STRENGTH;
  assert.equal((acrossEdge + acrossCenter) / 2, 0.97, "Center/Edge-Mittel bleibt beim alten 0.97 statt das Bild global abzudunkeln");
  assert.equal(GRASS_COLOR_INSTANCE_MIX, 0.70, "Farbvariation ist stärker instanz- als halmehashdominiert");

  const probe = grassPaletteProbe();
  const referenceRootG = 0.144 * 1.38 * GRASS_ROOT_SHADE;
  assert.ok(Math.abs(probe.root.g - referenceRootG) < 1e-6, "Palette-Probe spiegelt den angehobenen Root-Shade");

  // The TSL graph itself is GPU-side; this source invariant guards the important wiring that the
  // repeated static blade hash is mixed with aInfo.w instead of colouring every instance identically.
  const source = readFileSync(new URL("../src/grass-material.ts", import.meta.url), "utf8");
  assert.ok(source.includes("mix(bladeHash, aInfo.w, float(GRASS_COLOR_INSTANCE_MIX))"), "Farbvariation nutzt bladeHash und aInfo.w gemeinsam");
  assert.ok(source.includes("float(GRASS_WIDTH_BOOST_FAR)"), "Width-Boost-Maximum ist an die Testkonstante gebunden");
  assert.equal(GRASS_WIDTH_FADE_DECOUPLE, 0.45, "knapp die Hälfte der vollen sqrt-Breitenkompensation (Fill-Budget nach günstigerem Terrain)");
  assert.ok(source.includes("mix(distFade, sqrt(distFade.max(0)), float(GRASS_WIDTH_FADE_DECOUPLE))"), "Breitenfade ist von der Höhenrampe entkoppelt und vermeidet doppelte Cutoff-Verdünnung");
  assert.ok(source.includes("fract(aInfo.w.mul(7.173))"), "Büschelform erhält eine instanzabhängige Asymmetrie");
  assert.ok(source.includes("mirrorSign"), "Büschel-Chiralität wird pro Instanz gespiegelt");
  assert.ok(source.includes("const leanX = ly.mul(shapeHash.mul(0.30).add(0.06))"), "statische Büschelneigung skaliert mit der Blatthöhe");
  assert.ok(source.includes("const lzLean = lz.add(leanZ)"), "Neigung wird vor der Yaw-Rotation in Büschel-Lokalkoordinaten addiert");
});

test("grass aerial/dryness helpers are conservative, deterministic and ground-safe", () => {
  assert.equal(grassAerialDensityFactor(0), 1, "Bodenkamera behält die volle Nahdichte");
  assert.equal(grassAerialDensityFactor(GRASS_AERIAL_DENSITY_START), 1, "Beginn der Höhenrampe ist neutral");
  assert.equal(grassAerialDensityFactor(GRASS_AERIAL_DENSITY_END), GRASS_AERIAL_DENSITY_FACTOR, "Ende der Höhenrampe erreicht den konfigurierten Restanteil");
  const mid = grassAerialDensityFactor((GRASS_AERIAL_DENSITY_START + GRASS_AERIAL_DENSITY_END) / 2);
  assert.ok(mid < 1 && mid > GRASS_AERIAL_DENSITY_FACTOR, `Höhenrampe verläuft weich: ${mid}`);

  const rawDry = 0.65;
  const softened = grassInstanceDryMix(rawDry);
  assert.ok(softened < rawDry && softened > rawDry * 0.45, `typisches Makro-Dry wird moderat gebändigt, aber nicht gelöscht: ${rawDry} → ${softened}`);
  assert.ok(grassInstanceDryMix(0.97) > 0.9, "echte Trocken-Ausreißer bleiben erkennbar trocken");
  assert.equal(grassInstanceDryMix(0), 0);
  assert.equal(GRASS_DRY_MIX_EXPONENT > 1, true, "Dry-Kompression ist eine nichtlineare Makro-Korrektur");

  const baseTint: [number, number, number] = [0.12, 0.105, 0.028];
  const corrected = grassCorrectedMacroTint(baseTint[0], baseTint[1], baseTint[2], rawDry, softened);
  assert.ok(corrected[1] > baseTint[1] && corrected[2] > baseTint[2], "Tint rückt mit der Dry-Bändigung Richtung grass_green statt braun zu bleiben");
  assert.ok(corrected[1] - baseTint[1] < 0.02, "Makrostruktur wird nur moderat statt flächig umgefärbt");
  assert.ok(corrected.every((v) => v >= 0 && v <= 1), "korrigierter Tint bleibt im linearen Bereich");

  assert.equal(grassMacroShade(1, 1), 1, "offenes Himmellicht bleibt unverändert");
  const rawShade = 0.5 * (0.55 + 0.5 * 0.45);
  assert.ok(grassMacroShade(0.5, 0.5) > rawShade, "Canopy/Makro-AO wird nicht doppelt voll angewendet");
  assert.ok(grassMacroShade(0.5, 0.5) < 1, "Canopy-Schattierung bleibt erhalten");

  const shortWidth = grassInstanceWidthScale(1, 0.55, 0);
  const tallWidth = grassInstanceWidthScale(1, 1.45, 0.8);
  assert.ok(tallWidth < shortWidth, `hohe Halme werden relativ schlanker: ${shortWidth} → ${tallWidth}`);
  assert.ok(grassInstanceWidthScale(1, 1, 0) > grassInstanceWidthScale(1, 1, 1), "trockene Halme wirken etwas feiner");
});

test("grass system uses 32 m sectors: compact macro-handoff ring and 5625-instance capacity", () => {
  const compactUpper = grassSectorSlotUpperBound(96, 32);
  const fullRadiusUpper = grassSectorSlotUpperBound(96, 32, 96);
  assert.ok(compactUpper < fullRadiusUpper, `Warm-up-Pool folgt dem realen Macro-Handoff-Radius: ${compactUpper} statt ${fullRadiusUpper}`);
  assert.ok(fullRadiusUpper - compactUpper >= 8, "der nicht mehr sichtbare Außenring spart messbar feste Slot-Allokationen");

  const sys = new GrassSystem(uniformGrassSampler(), () => 10, { viewDistance: 72, density: 5.5, buildBudgetMs: 0 });
  sys.update(16, 16);
  assert.ok(sys.stats.wanted >= 17 && sys.stats.wanted <= 25, `kompakter 32-m-Sektorring ohne unsichtbaren Außenring: ${sys.stats.wanted}`);
  assert.equal(sys.stats.pending, sys.stats.wanted);
  assert.equal(sys.stats.building, 1, "nächster Sektor wird inkrementell gebaut");
  assert.equal(sys.group.children.length, 1, "Baustellen-Mesh ist für progressive Uploads in der Szene");
  const buildMesh = sys.group.children[0] as unknown as { count: number; frustumCulled: boolean; geometry: { getAttribute(name: string): { count: number } } };
  assert.equal(buildMesh.count, 0, "noch keine sichtbaren Instanzen im ersten Frame");
  assert.equal(buildMesh.frustumCulled, false, "count-0-Baustelle bleibt für Teiluploads im Rendertraversal");
  assert.equal(buildMesh.geometry.getAttribute("aInfo").count, 5625, "Sektorkapazität aus 32×32×5.5 mit n²-Rundung");
  sys.dispose();
});

test("grass system streams sectors around the camera and reuses bounded slots", () => {
  const sys = new GrassSystem(uniformGrassSampler(), () => 10, { sectorSize: 32, viewDistance: 40, density: 2, buildBudgetMs: 8, maxBuildPerFrame: 8 });
  pumpGrass(sys, 400, 1500);
  const built = sys.stats.cells;
  assert.ok(built > 4, `Sektoren gebaut: ${built}`);
  assert.equal(sys.stats.sectors, sys.stats.cells, "Bench-Alias grassCells bleibt sinnvoll gemappt");
  assert.ok(sys.stats.wanted <= 20, `32-m-Arbeitsmenge bleibt klein: ${sys.stats.wanted}`);
  const instanced = sys.group.children.reduce((n, m) => n + (m as { count: number }).count, 0);
  assert.ok(instanced > 1000, `Instanzen platziert: ${instanced}`);
  const slots = sys.stats.slots;
  const meshes = sys.group.children.length;

  pumpGrass(sys, 900, 1500, undefined, 160);
  assert.ok(sys.group.children.length <= meshes + 8, "Sektorzahl bleibt durch Ring-Streaming gebunden");
  assert.ok(sys.stats.slots <= slots + 2, `Render-Slots werden wieder verwendet: ${slots} → ${sys.stats.slots}`);
  sys.dispose();
});

test("grass sector streaming follows rectangle distance with a small exit hysteresis", () => {
  const sys = new GrassSystem(uniformGrassSampler(), () => 10, {
    sectorSize: 32, viewDistance: 20, density: 0.01, buildBudgetMs: 8, maxBuildPerFrame: 8,
    // Isolate the rectangle/hysteresis contract from the shorter default macro-handoff radius.
    distanceDensityEnd: 20,
  });
  const hasEastSector = () => sys.group.children.some((m) => (m as { name?: string }).name === "grass_sector_1_0");
  pumpGrass(sys, 0, 16, undefined, 40);
  assert.equal(hasEastSector(), false, "Ostsektor ist vor der 22-m-Eintrittskante noch nicht gestreamt");
  pumpGrass(sys, 10.5, 16, undefined, 40);
  assert.equal(hasEastSector(), true, "Sektorfläche innerhalb viewDistance+Prefetch wird gestreamt");
  pumpGrass(sys, 9.5, 16, undefined, 40);
  assert.equal(hasEastSector(), true, "innerhalb der Austritts-Hysterese bleibt der Sektor erhalten");
  pumpGrass(sys, 7.5, 16, undefined, 40);
  assert.equal(hasEastSector(), false, "jenseits der Austritts-Hysterese wird der Sektor freigegeben");
  sys.dispose();
});

test("grass resetStreamingState forgets geometry LOD hysteresis", () => {
  const sys = new GrassSystem(uniformGrassSampler(), () => 10, {
    sectorSize: 32, viewDistance: 40, density: 0.01, buildBudgetMs: 8, maxBuildPerFrame: 8,
    geometryLodDistance: 10, geometryLodHysteresis: 2,
  });
  const eastMesh = () => {
    const mesh = sys.group.children.find((m) => (m as { name?: string }).name === "grass_sector_1_0") as { geometry: { getAttribute(name: string): { count: number } } } | undefined;
    assert.ok(mesh, "Ostsektor ist gestreamt");
    return mesh.geometry.getAttribute("position").count;
  };
  pumpGrass(sys, 19, 16, undefined, 60);
  const farVertices = eastMesh();
  pumpGrass(sys, 22.5, 16, undefined, 60);
  assert.equal(eastMesh(), farVertices, "9,5 m bleibt in der 8–12-m-Hysterese bei der Ferngeometrie");
  sys.resetStreamingState();
  pumpGrass(sys, 22.5, 16, undefined, 60);
  assert.ok(eastMesh() > farVertices, "kalte Neubewertung stellt die gekrümmte Nahgeometrie wieder her");
  sys.dispose();
});

test("grass sector build is frame-sliced and uploads a contiguous prefix in bounded chunks", () => {
  const options = { sectorSize: 32, viewDistance: 0, density: 1, buildBudgetMs: 0, distanceDensityStart: 1000, distanceDensityEnd: 1001 };
  const sys = new GrassSystem(uniformGrassSampler(), () => 10, options);
  sys.update(8, 8);
  assert.equal(sys.stats.building, 1, "Sektor ist nach der ersten Zeitscheibe noch im Bau");
  assert.equal(sys.stats.cells, 0, "kein synchroner Komplettbau im ersten Frame");
  assert.equal(sys.group.children.length, 1, "unsichtbare Baustelle ist bereits im Rendertraversal");
  assert.equal((sys.group.children[0] as unknown as { count: number }).count, 0, "Baustelle zeigt noch keine Instanzen");
  for (let i = 0; i < 80 && sys.stats.builds === 0; i++) sys.update(8, 8);
  assert.equal(sys.stats.builds, 1, "inkrementeller Bau wird später fertig");
  assert.equal(sys.stats.cells, 1);
  const mesh = sys.group.children[0] as unknown as { count: number; frustumCulled: boolean; geometry: { getAttribute(name: string): { count: number; itemSize: number; updateRanges: Array<{ start: number; count: number }>; array: ArrayLike<number> } } };
  assert.equal(mesh.count, 1024, "32×32×1 Instanzen im vollen Sektor");
  assert.equal(mesh.frustumCulled, true, "fertige Sektoren nutzen wieder analytisches Frustum-Culling");

  for (const name of ["aInfo", "aShade", "aTint"]) {
    const attr = mesh.geometry.getAttribute(name);
    assert.deepEqual(attr.updateRanges, [
      { start: 0, count: 2048 },
      { start: 2048, count: 2048 },
    ], `${name}: zwei contiguous 512-Instanz-Chunks statt eines Completion-Bursts`);
    assert.ok(attr.updateRanges.every((r) => r.count < attr.count * attr.itemSize), `${name}: kein Full-Buffer-Range`);
  }

  // The first visible prefix is already spatially uniform inside the 32 m sector.
  const info = mesh.geometry.getAttribute("aInfo").array;
  const quadrants = [0, 0, 0, 0];
  for (let i = 0; i < 512; i++) {
    quadrants[(info[i * 4] >= 16 ? 1 : 0) + (info[i * 4 + 2] >= 16 ? 2 : 0)]++;
  }
  for (const q of quadrants) assert.ok(q >= 96, `erster Präfix uniform im Sektor: ${quadrants.join("/")}`);

  // Same world inputs reproduce the same bytes/prefix order exactly.
  const repeat = new GrassSystem(uniformGrassSampler(), () => 10, { ...options, buildBudgetMs: 8 });
  pumpGrass(repeat, 8, 8, undefined, 20);
  const repeatInfo = (repeat.group.children[0] as unknown as typeof mesh).geometry.getAttribute("aInfo").array;
  assert.deepEqual(Array.from(repeatInfo.slice(0, 64)), Array.from(info.slice(0, 64)), "Sektor-Instanzpräfix ist deterministisch");
  repeat.dispose();
  sys.dispose();
});

test("grass density importance scan keeps the mean placement rate in sparse sectors", () => {
  const densityByte = 128;
  const sampler = uniformGrassSampler(densityByte);
  const target = 400;
  const sys = new GrassSystem(sampler, () => 10, { sectorSize: 32, viewDistance: 0, density: target / (32 * 32), buildBudgetMs: 20 });
  sys.update(8, 8);
  assert.equal(sys.stats.pending, 0);
  const expected = Math.ceil(cellScatterCapacity(target) * (densityByte / 255));
  assert.equal(sys.stats.instances, expected, "halb dichte Makrozelle scannt nur den statistisch nötigen Kandidatenanteil");
  assert.equal(sys.stats.skipDensity, 0, "innerhalb des Maximums ist die skalierte Akzeptanz exakt kompensiert");
  sys.dispose();
});

test("grass instance generation decorrelates the grid and softens dry/canopy macro input", () => {
  const dryByte = 200, canopyByte = 128, tintBytes: [number, number, number] = [100, 120, 60];
  const sys = new GrassSystem(uniformGrassSampler(255, dryByte, tintBytes, canopyByte), () => 10, {
    sectorSize: 32, viewDistance: 0, density: 1, buildBudgetMs: 20,
    distanceDensityStart: 1000, distanceDensityEnd: 1001,
  });
  pumpGrass(sys, 8, 8, undefined, 20);
  assert.equal(sys.stats.builds, 1, "Testsektor vollständig gebaut");
  const mesh = sys.group.children[0] as unknown as { count: number; geometry: { getAttribute(name: string): { array: Float32Array; count: number } } };
  assert.equal(mesh.count, 1024);
  const info = mesh.geometry.getAttribute("aInfo").array;
  const shade = mesh.geometry.getAttribute("aShade").array;
  const tint = mesh.geometry.getAttribute("aTint").array;

  const drySource = dryByte / 255;
  const expectedDry = grassInstanceDryMix(drySource);
  assert.ok(Math.abs(shade[1] - expectedDry) < 2e-5, `aShade.y nutzt gebändigtes Dry: ${shade[1]} statt ${expectedDry}`);
  assert.ok(shade[1] < drySource && shade[1] > drySource * 0.65, "gespeichertes Dry bleibt an die trockene Makrofläche gekoppelt, ohne die alte Härte voll zu übernehmen");
  const expectedShade = grassMacroShade(canopyByte / 255, 1);
  assert.ok(Math.abs(shade[0] - expectedShade) < 2e-5, "Canopy/Makro-AO wird entschärft statt doppelt multipliziert");

  const expectedTint = grassCorrectedMacroTint(
    srgbToLinear(tintBytes[0] / 255),
    srgbToLinear(tintBytes[1] / 255),
    srgbToLinear(tintBytes[2] / 255),
    drySource,
    expectedDry,
  );
  for (let c = 0; c < 3; c++) {
    assert.ok(Math.abs(tint[c] - expectedTint[c]) < 2e-5, `aTint Kanal ${c} folgt der korrigierten linearen Makrofarbe`);
  }
  assert.ok(tint[1] > srgbToLinear(tintBytes[1] / 255), "Dry-Korrektur hebt den Grünanteil des Makro-Tints an");

  // All 1024 candidates are accepted in the uniform full-density map. Their first 64 placements
  // can therefore be mapped exactly back through the shared deterministic permutation.
  const target = 1024, total = cellScatterCapacity(target), order = cellScatterOrder(total, 113.17);
  const start = Math.floor(hash2(0, 0, 29.71) * total);
  const displacements: number[] = [];
  let independentHashes = 0;
  const maxDisplacement = Math.SQRT2 * GRASS_SCATTER_DECORRELATION_RADIUS + 1e-6;
  for (let k = 0; k < 64; k++) {
    const scatterIndex = order[(start + k) % total];
    const raw = cellScatterPositionAt(0, 0, 32, target, 7, scatterIndex);
    displacements.push(Math.hypot(info[k * 4] - raw.x, info[k * 4 + 2] - raw.z));
    if (Math.abs(info[k * 4 + 3] - raw.h1) > 1e-6) independentHashes++;
  }
  const meanDisplacement = displacements.reduce((sum, v) => sum + v, 0) / displacements.length;
  assert.ok(Math.max(...displacements) <= maxDisplacement, `Dekorrelation bleibt ±10-cm-gebunden: max ${Math.max(...displacements)}`);
  assert.ok(meanDisplacement > 0.03, `Gitterträgerfrequenz ist messbar aufgebrochen: mean ${meanDisplacement}`);
  assert.ok(independentHashes >= 60, `Instanz-Yaw/Farbe hängt nicht am Akzeptanz-Hash: ${independentHashes}/64 unabhängig`);
  sys.dispose();
});

test("grass distance LOD uses uniform count prefixes, sector far geometry and bounded reusable slots", () => {
  const sys = new GrassSystem(uniformGrassSampler(), () => 10, { sectorSize: 32, viewDistance: 40, density: 0.5, buildBudgetMs: 8, maxBuildPerFrame: 8 });
  pumpGrass(sys, 400, 1500);
  assert.equal(sys.stats.pending, 0, "Ring vollständig gebaut");
  assert.equal(sys.stats.pendingVisible, 0, "Readiness-Zähler wird nach dem letzten Build wieder null");
  assert.ok(sys.stats.instances > 1000, `Vollzählige Instanzen: ${sys.stats.instances}`);
  assert.ok(sys.stats.visibleInstances < sys.stats.instances, `Fernsektoren reduziert: ${sys.stats.visibleInstances}/${sys.stats.instances}`);
  const meshes = sys.group.children as unknown as Array<{ name: string; count: number; material: unknown; geometry: { getAttribute(name: string): { count: number } } }>;
  const vertexCounts = new Set(meshes.map((m) => m.geometry.getAttribute("position").count));
  assert.ok(vertexCounts.has(40), "Nahe Sektoren nutzen gekrümmte 5-Vertex/24-Dreiecks-Büschel");
  assert.ok(vertexCounts.has(24), "Ferne Sektoren nutzen vereinfachte 3-Vertex/8-Dreiecks-Büschel");
  for (const mesh of meshes) {
    const count = mesh.geometry.getAttribute("position").count;
    assert.ok(count === 40 || count === 24, `pro Sektor genau eine einheitliche near/far-Geometrie: ${count}`);
  }
  assert.equal(new Set(meshes.map((m) => m.material)).size, 1, "alle Sektoren teilen eine Grass-Materialinstanz");
  assert.ok(sys.stats.triangles < sys.stats.instances * 24, "Dreiecksschätzung berücksichtigt LOD");
  const first = meshes[0] as unknown as {
    name: string;
    boundingSphere?: { center: { x: number; y: number; z: number }; radius: number };
    instanceMatrix: { array: ArrayLike<number>; count: number; updateRanges: Array<{ start: number; count: number }> };
  };
  assert.ok(first.boundingSphere, "analytische Sektorbounds vorhanden");
  assert.ok(first.boundingSphere!.radius > 22, "Sektorbounds decken die 32-m-Halbdiagonale");
  const parts = first.name.split("_").map(Number);
  assert.ok(Math.abs(first.boundingSphere!.center.x - (parts[2] + 0.5) * 32) < 1e-4, "Bounds sind x-sektorzentriert");
  assert.ok(Math.abs(first.boundingSphere!.center.z - (parts[3] + 0.5) * 32) < 1e-4, "Bounds sind z-sektorzentriert");
  assert.equal(first.instanceMatrix.count, 1, "instanceMatrix ist nur der eine Dummy-Eintrag");
  assert.equal(first.instanceMatrix.array.length, 16, "keine full-capacity Matrixliste pro Sektor");
  assert.equal(first.instanceMatrix.updateRanges.length, 0, "instanceMatrix wird nie partiell oder vollständig hochgeladen");
  assert.ok([...first.instanceMatrix.array].every((v) => v === 0), "Grass-Shader braucht keine Instanzmatrizen");
  const slots = sys.stats.slots;
  pumpGrass(sys, 900, 1500, undefined, 120);
  assert.ok(sys.stats.slots <= slots + 2, `Render-Slots werden wieder verwendet: ${slots} → ${sys.stats.slots}`);
  for (const mesh of sys.group.children as unknown as Array<{ geometry: { getAttribute(name: string): { count: number; itemSize: number; updateRanges: Array<{ count: number }> } } }>) {
    for (const name of ["aInfo", "aShade", "aTint"]) {
      const attr = mesh.geometry.getAttribute(name);
      assert.ok(attr.updateRanges.every((r) => r.count <= 512 * attr.itemSize), `${name}: auch Slot-Reuse bleibt in Upload-Chunks`);
      assert.ok(attr.updateRanges.every((r) => r.count < attr.count * attr.itemSize), `${name}: kein Full-Buffer-Upload bei Slot-Reuse`);
    }
  }
  sys.dispose();
});

test("grass sector geometry LOD is conservative, hysteretic and shares instance attributes", () => {
  const sys = new GrassSystem(uniformGrassSampler(), () => 10, {
    sectorSize: 32, viewDistance: 40, density: 0.2, buildBudgetMs: 8, maxBuildPerFrame: 8,
    geometryLodDistance: 8, geometryLodHysteresis: 4,
  });
  pumpGrass(sys, 16, 16);
  const sectorMesh = () => sys.group.children.find((m) => (m as { name?: string }).name === "grass_sector_0_0") as unknown as {
    count: number; geometry: { getAttribute(name: string): { count: number } & object };
  } | undefined;
  assert.ok(sectorMesh(), "Zielsektor gebaut");
  const nearGeometry = sectorMesh()!.geometry;
  assert.equal(nearGeometry.getAttribute("position").count, 40, "Kamera im Sektor: konservativ nahe Geometrie");

  for (let i = 0; i < 3; i++) sys.update(39, 16); // 7 m: Hysterese-Totzone, near bleibt stabil
  assert.equal(sectorMesh()!.geometry, nearGeometry, "Hysterese verhindert Flackern Richtung far");
  for (let i = 0; i < 3; i++) sys.update(45, 16); // 13 m von der Sektorfläche: jenseits 8+4 m
  const farGeometry = sectorMesh()!.geometry;
  assert.notEqual(farGeometry, nearGeometry);
  assert.equal(farGeometry.getAttribute("position").count, 24, "eindeutig ferner Sektor nutzt 8-Dreiecks-Büschel");
  const meanRootWidth = (geometry, curved: boolean) => clumpRowWidths(geometry, curved).reduce((sum, row) => sum + row.root, 0) / 6;
  const farNearWidthRatio = meanRootWidth(farGeometry, false) / meanRootWidth(nearGeometry, true);
  assert.ok(Math.abs(farNearWidthRatio - GRASS_FAR_WIDTH_FACTOR) < 1e-5, `Fernbreite nur ${GRASS_FAR_WIDTH_FACTOR}× statt alter 1.24×: ${farNearWidthRatio}`);
  assert.equal(farGeometry.getAttribute("aInfo"), nearGeometry.getAttribute("aInfo"), "near/far teilen aInfo");
  assert.equal(farGeometry.getAttribute("aShade"), nearGeometry.getAttribute("aShade"), "near/far teilen aShade");
  assert.equal(farGeometry.getAttribute("aTint"), nearGeometry.getAttribute("aTint"), "near/far teilen aTint");

  for (let i = 0; i < 3; i++) sys.update(41, 16); // 9 m: in der Hysterese bleibt der Sektor stabil fern
  assert.equal(sectorMesh()!.geometry, farGeometry, "Hysterese verhindert Flackern Richtung near");
  for (let i = 0; i < 3; i++) sys.update(35, 16); // 3 m: eindeutig innerhalb 8−4 m
  assert.equal(sectorMesh()!.geometry, nearGeometry, "nahe Sektorfläche stellt die volle Geometrie wieder her");
  sys.dispose();
});

test("grass aerial LOD widens cheap geometry and thins elevated views without touching ground density", () => {
  const sys = new GrassSystem(uniformGrassSampler(), () => 10, {
    sectorSize: 32, viewDistance: 40, density: 0.2, buildBudgetMs: 8, maxBuildPerFrame: 8,
    // Isolate aerial behaviour from the horizontal distance ramps.
    geometryLodDistance: 1000, geometryLodHysteresis: 0,
    distanceDensityStart: 1000, distanceDensityEnd: 1400,
  }, () => 10);
  pumpGrass(sys, 16, 16, 11.7);
  const sectorMesh = () => sys.group.children.find((m) => (m as { name?: string }).name === "grass_sector_0_0") as unknown as {
    count: number; geometry: { getAttribute(name: string): { count: number } & object };
  } | undefined;
  assert.ok(sectorMesh(), "Zielsektor gebaut");
  const nearGeometry = sectorMesh()!.geometry;
  const groundCount = sectorMesh()!.count;
  assert.equal(nearGeometry.getAttribute("position").count, 40, "1.7 m Augenhöhe behält gekrümmte Nahgeometrie");
  assert.ok(groundCount > 0, "volle Boden-Nahdichte ohne Höhenverdünnung");
  const buildsBeforeAerial = sys.stats.builds;
  const uploadRangeCounts = ["aInfo", "aShade", "aTint"].map((name) =>
    (sectorMesh()!.geometry.getAttribute(name) as unknown as { updateRanges: unknown[] }).updateRanges.length
  );

  sys.update(16, 16, 34); // 24 m über derselben flachen Grassfläche: F3-artige Flughöhe
  const aerialGeometry = sectorMesh()!.geometry;
  const aerialCount = sectorMesh()!.count;
  assert.notEqual(aerialGeometry, nearGeometry, "Flughöhe schaltet auf die eigene Aerial-Geometrie um");
  assert.equal(aerialGeometry.getAttribute("position").count, 24, "Aerial bleibt ein günstiges 8-Dreiecks-Büschel");
  assert.ok(aerialCount < groundCount * 0.8, `24-m-Sicht wird spürbar aber nicht radikal verdünnt: ${aerialCount}/${groundCount}`);
  assert.ok(aerialCount > groundCount * 0.55, "Aerial-Verdünnung bleibt konservativ");
  const meanRootWidth = (geometry, curved: boolean) => clumpRowWidths(geometry, curved).reduce((sum, row) => sum + row.root, 0) / 6;
  const aerialNearWidthRatio = meanRootWidth(aerialGeometry, false) / meanRootWidth(nearGeometry, true);
  assert.ok(Math.abs(aerialNearWidthRatio - GRASS_AERIAL_WIDTH_FACTOR) < 1e-5, `Aerialbreite ist ${GRASS_AERIAL_WIDTH_FACTOR}× der feineren Nahbreite: ${aerialNearWidthRatio}`);
  assert.equal(aerialGeometry.getAttribute("aInfo"), nearGeometry.getAttribute("aInfo"), "Aerial teilt weiterhin dieselben Instanzattribute");
  assert.equal(aerialGeometry.getAttribute("aShade"), nearGeometry.getAttribute("aShade"), "keine Attribut-Rewrites pro Frame");
  assert.equal(sys.stats.builds, buildsBeforeAerial, "Höhen-LOD triggert keinen Sektor-Rebuild");
  assert.deepEqual(
    ["aInfo", "aShade", "aTint"].map((name) =>
      (sectorMesh()!.geometry.getAttribute(name) as unknown as { updateRanges: unknown[] }).updateRanges.length
    ),
    uploadRangeCounts,
    "Höhen-LOD erzeugt keine zusätzlichen Attribut-Uploads pro Frame",
  );

  const frozenCount = sectorMesh()!.count;
  sys.update(16, 16, 34);
  assert.equal(sectorMesh()!.count, frozenCount, "freeze-stabil: wiederholtes Update ohne Kamerabewegung ändert nichts");
  assert.equal(sectorMesh()!.geometry, aerialGeometry, "freeze-stabil: keine Geometry-Oszillation");

  sys.update(16, 16, 19); // 9 m clearance: Hysterese-Totzone, aerial bleibt nach dem Aufstieg aktiv
  assert.equal(sectorMesh()!.geometry, aerialGeometry, "Aerial-Hysterese verhindert Flackern beim Sinken");
  sys.update(16, 16, 12); // 2 m clearance: eindeutig wieder Bodensicht
  assert.equal(sectorMesh()!.geometry, nearGeometry, "Rückkehr in Bodenhöhe stellt die Nahsilhouette wieder her");
  assert.equal(sectorMesh()!.count, groundCount, "Nahdichte wird vollständig wiederhergestellt");
  sys.dispose();
});

test("grass system suspends streaming when vertical camera distance exceeds the fade range", () => {
  const sys = new GrassSystem(uniformGrassSampler(), () => 10, { sectorSize: 32, viewDistance: 20, density: 0.2, buildBudgetMs: 8 }, () => 45);
  pumpGrass(sys, 400, 1500, 11.7);
  assert.ok(sys.stats.cells > 0, "Bodenkamera streamt Gras");
  sys.update(400, 1500, 60);
  assert.equal(sys.stats.suspended, 0, "nahe höhere Grassflächen verhindern das Abschalten");
  assert.ok(sys.stats.cells > 0);
  sys.update(400, 1500, 131);
  assert.equal(sys.stats.suspended, 1);
  assert.equal(sys.stats.cells, 0);
  assert.equal(sys.stats.instances, 0);
  assert.equal(sys.group.children.length, 0, "unsichtbare Fernsektoren werden aus dem Streaming entfernt");
  pumpGrass(sys, 400, 1500, 11.7);
  assert.equal(sys.stats.suspended, 0);
  assert.ok(sys.stats.cells > 0, "beim Abstieg wird der Ring erneut aufgebaut");
  sys.dispose();
});

test("macro no-grass sectors complete empty without allocating a render slot", () => {
  const sys = new GrassSystem(uniformGrassSampler(0), () => 10, { sectorSize: 32, viewDistance: 0, density: 1, buildBudgetMs: 8 });
  sys.update(8, 8);
  assert.equal(sys.stats.wanted, 1);
  assert.equal(sys.stats.builds, 1);
  assert.equal(sys.stats.pending, 0);
  assert.equal(sys.stats.cells, 0);
  assert.equal(sys.stats.instances, 0);
  assert.equal(sys.stats.slots, 0, "Wasser/Pfad/Fels erzeugt keinen GPU-Slot");
  assert.equal(sys.group.children.length, 0);
  sys.dispose();
});


test("preallocated grass slots all render during warmup, then hide and prevent pool growth", async () => {
  const preallocated = grassSectorSlotUpperBound(20, 32);
  assert.ok(preallocated >= 10, `konservative Obergrenze für den kleinen Testring: ${preallocated}`);
  const sys = new GrassSystem(uniformGrassSampler(), () => 10, {
    sectorSize: 32, viewDistance: 20, density: 0.01, buildBudgetMs: 8, maxBuildPerFrame: 8, preallocateSlots: preallocated,
  });
  assert.equal(sys.group.children.length, preallocated, "vorab allokierte Slots sind bereits Warm-up-Kandidaten im Szenengraph");
  const scene = new Scene();
  scene.add(sys.group);
  let warmed = 0;
  await warmScene({
    async compileAsync() {},
    render() {
      scene.traverseVisible((node) => {
        if (node.name === "grass_sector_slot" && !node.frustumCulled && "count" in node && node.count === 1) warmed++;
      });
    },
  }, scene, new PerspectiveCamera());
  assert.equal(warmed, preallocated, "every pooled InstancedMesh must build its own render state before streaming");
  for (const child of sys.group.children as unknown as Array<{ name: string; visible: boolean; count: number }>) {
    assert.equal(child.name, "grass_sector_slot");
    assert.equal(child.visible, false, "freie Slots kosten im Normalrender keinen Render-Object-Pass");
    assert.equal(child.count, 0);
  }

  pumpGrass(sys, 400, 1500, undefined, 40);
  assert.equal(sys.stats.slots, preallocated, "der Streaming-Ring wächst nicht über die vorab erwärmten Slots hinaus");
  assert.equal(sys.group.children.length, preallocated, "persistent slots werden beim Streaming nicht erneut hinzugefügt");
  assert.ok(sys.stats.cells > 0, "Testring wurde trotzdem gebaut");
  pumpGrass(sys, 900, 1500, undefined, 60);
  assert.equal(sys.stats.slots, preallocated, "auch spätere Ringverschiebungen erzeugen keine neuen first-use GPU-Slots");
  assert.equal(sys.group.children.length, preallocated, "freigegebene persistente Slots bleiben versteckt im Warm-up-Pool");
  sys.dispose();
});

test("main keeps nograss mode and optional grass update wiring intact", () => {
  const main = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
  assert.ok(main.includes('!params.has("nograss")'), "?nograss verhindert weiterhin die GrassSystem-Erzeugung");
  assert.ok(main.includes("grass?.update("), "bestehendes Gras bleibt optional/flight-suspension-fähig");
  assert.ok(main.includes("preallocateSlots: grassSectorSlotUpperBound"), "Produktionsgras allokiert seine Streaming-Slots vor dem Warm-up");
  assert.ok(main.includes("GRASS_QUALITY[quality.name] ?? GRASS_QUALITY.high"), "main wählt die exportierte Gras-Qualitätstabelle");
  assert.ok(GRASS_QUALITY.high.viewDistance >= 90, `high grass viewDistance must be >= 90 m, got ${GRASS_QUALITY.high.viewDistance}`);
});

test("clump blade roles are low-discrepancy so stem archetypes spread around the fan", () => {
  const g = buildBladeClump({ ...GRASS_CLUMP_SHAPE, curved: true });
  const col = g.getAttribute("color");
  const roles = Array.from({ length: GRASS_CLUMP_SHAPE.blades }, (_, b) => col.getZ(b * 5));
  for (let b = 0; b < GRASS_CLUMP_SHAPE.blades; b++) {
    for (let v = 0; v < 5; v++) assert.equal(col.getZ(b * 5 + v), roles[b], "Rolle ist pro Halm konstant");
  }
  const stems = roles.map((r, b) => [r, b] as const).filter(([r]) => r < GRASS_STEM_ROLE).map(([, b]) => b);
  assert.deepEqual(stems, [0, 3, 6], "3 von 8 Halmen werden Stängel, gleichmäßig über den Fächer verteilt");
  g.dispose();
});

test("grass archetypes, canopy depth and backlight tuning stay bounded and wired", () => {
  assert.equal(GRASS_BLADE_HEIGHT_VARIATION, 0.22);
  assert.equal(GRASS_STEM_ARCHETYPE_SHARE, 0.30);
  assert.equal(GRASS_STEM_ROLE, 0.35);
  assert.equal(GRASS_STEM_HEIGHT, 1.40);
  assert.equal(GRASS_STEM_TUFT_HEIGHT, 0.72);
  assert.equal(GRASS_CANOPY_AO_MIN, 0.84);
  assert.equal(GRASS_CANOPY_AO_HEIGHT, 0.30);
  assert.equal(GRASS_TIP_DESATURATION, 0.14);
  assert.equal(GRASS_SEED_HEAD_DESATURATION, 0.38);
  assert.equal(GRASS_BACKLIGHT_CONTRE_JOUR, 1.2);
  // Mean archetype height stays close to 1 so the meadow neither shrinks nor towers on average.
  const stemShare = 3 / 8;
  const stemMean = stemShare * GRASS_STEM_HEIGHT + (1 - stemShare) * GRASS_STEM_TUFT_HEIGHT;
  const mean = GRASS_STEM_ARCHETYPE_SHARE * stemMean + (1 - GRASS_STEM_ARCHETYPE_SHARE);
  assert.ok(Math.abs(mean - 1) < 0.03, `mittlere Halmhöhe bleibt erhalten: ${mean}`);
  // Tallest blade must stay inside the analytic sector bounds (maxY + 2 m): base 0.52 m × 1.17 shape
  // × 1.75 max instance height × stem × re-roll.
  const tallest = 0.52 * 1.17 * 1.75 * GRASS_STEM_HEIGHT * (1 + GRASS_BLADE_HEIGHT_VARIATION);
  assert.ok(tallest < 2.0, `höchster Stängel innerhalb der Sektorbounds: ${tallest.toFixed(2)} m`);
  const source = readFileSync(new URL("../src/grass-material.ts", import.meta.url), "utf8");
  assert.ok(source.includes(".mul(distFade).mul(archetypeHeight).mul(bladeReroll)"), "Archetyp/Re-roll skalieren nur die Höhe, Wurzeln bleiben am Boden");
  assert.ok(source.includes("smoothstep(0.0, GRASS_CANOPY_AO_HEIGHT, vertexStage(ly))"), "Canopy-AO nutzt die absolute Halmhöhe als Vertex-Varying");
  assert.ok(source.includes("contreJour.mul(GRASS_BACKLIGHT_CONTRE_JOUR).add(1)"), "Gegenlicht verstärkt nur die bestehende Transluzenz");
});

test("high-tier grass budget: G7-like meadow stays within +60% triangles of the 6-blade 5.5/m² baseline", () => {
  assert.deepEqual(GRASS_QUALITY.high, { viewDistance: 96, density: 6.5 });
  assert.ok(GRASS_QUALITY.ultra.density >= GRASS_QUALITY.high.density, "ultra nie dünner als high");
  const nearRatio = clumpTriangles({ ...GRASS_CLUMP_SHAPE, curved: true }) / clumpTriangles({ blades: 6, curved: true });
  const farRatio = clumpTriangles({ ...GRASS_CLUMP_SHAPE, curved: false }) / clumpTriangles({ blades: 6, curved: false });
  assert.equal(nearRatio, farRatio, "near/far wachsen gleich, LOD-Wechsel bleibt silhouettentreu");
  const growth = nearRatio * GRASS_QUALITY.high.density / 5.5;
  assert.ok(growth <= 1.6, `Dreieckswachstum ${growth.toFixed(3)}× ≤ 1.6×`);
  // ~55% macro density reproduces bookmark G7 (baseline 92.7k instances / 62.4k visible / 666k triangles).
  const sys = new GrassSystem(uniformGrassSampler(140), () => 10, { ...GRASS_QUALITY.high, buildBudgetMs: 1e9, maxBuildPerFrame: 999 }, () => 10);
  pumpGrass(sys, 1000, 1000, 11.7);
  assert.ok(sys.stats.triangles <= 666048 * 1.6, `G7-Proxy-Dreiecke ${sys.stats.triangles}`);
  assert.ok(sys.stats.visibleInstances > 62392 * 1.1, `G7-Proxy-Sichtinstanzen ${sys.stats.visibleInstances}`);
  sys.dispose();
});

test("grass height fade starts after the count ramp and ends exactly with it", () => {
  const vd = GRASS_QUALITY.high.viewDistance;
  const start = vd * GRASS_DISTANCE_FADE_START_FRACTION, end = vd * GRASS_DISTANCE_FADE_END_FRACTION;
  const env = grassFadeEnvelope(start, end, vd * GRASS_HEIGHT_FADE_START_FRACTION);
  assert.equal(env.fadeEnd, end);
  assert.ok(env.fadeStart > start + 10, "height fade no longer shares the count-ramp start");
  assert.ok(env.fadeStart < end - 15, "a wide collapse band remains instead of a hard edge");
  assert.deepEqual(grassFadeEnvelope(40, 80, 10), { fadeStart: 40, fadeEnd: 80 }, "never earlier than the count ramp");
  assert.deepEqual(grassFadeEnvelope(40, 80, 200), { fadeStart: 79, fadeEnd: 80 });
  assert.deepEqual(grassFadeEnvelope(40, 80, NaN), { fadeStart: 40, fadeEnd: 80 });
  assert.deepEqual(grassFadeEnvelope(1000, 1001, 0), { fadeStart: 1000, fadeEnd: 1001 });
  // Instance budget is unchanged: the count ramp still uses the original envelope.
  assert.equal(grassDistanceVisibleCount(1000, start, start, end, GRASS_DISTANCE_DENSITY_FACTOR), 1000);
  assert.equal(grassDistanceVisibleCount(1000, end, start, end, GRASS_DISTANCE_DENSITY_FACTOR), 0);
});
