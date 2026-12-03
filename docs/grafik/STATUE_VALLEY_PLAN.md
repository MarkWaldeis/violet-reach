# Violet Reach — Ausbauplan „Statuen-Tal“ (Dornengang Südpassage)

Stand: 03.12.2026 · **Status: Vollständig im Spiel eingebaut, durch das Asset-Gate exportiert (`56 / 56`), per WebGPU-QA (`statue-valley-final`) abgenommen und verifiziert.**

Dieser Plan beschreibt die Einbindung der Referenzszene (`image.png` + 18 freigestellte Quellbilder aus `meshy-statue-valley.zip`) in die 8 × 8 km große Welt von Violet Reach sowie den aktuellen Vorproduktionsstand der zugehörigen Meshy-3D-Rohmodelle außerhalb des Repositories.

---

## 1. Standortentscheidung: Region 3 — Dornengang (Südpassage „Statuen-Tal / Wächterpass“)

### 1.1 Geprüfte Weltkoordinaten & Messwerte (`world/terrain/runtime/*.r16`, `macro_grass.webp`, `macro_weights_b.webp`)

Konvention (Runtime): **X = Ost, Y = Oben, Z = Süd** (`blender.y = -runtime.z`).

| Bereich | Koordinaten `(x, z)` | Geländehöhe `H` | Hangneigung | Talboden-Breite | Abstand `Dornbach` | Gras-Dichte (`macro_grass`) |
|---|---|---:|---:|---:|---:|---:|
| Nord-Zugang / Vordergrund-Lager | `(-2325, 3030)` | `282,3 m` | `1,5°` | `88 m` | `~315 m` | `0,98` |
| Pass-Mitte (Statuen-Allee & Camp) | `(-2290, 3175)` | `261,5 m` | `5–10°` | `44–72 m` | `~380 m` | `0,87–0,99` |
| **Portal-Schwelle (`portal_trilithon_violet_a`)** | **`(-2250, 3310)`** | **`290,8 m`** | **`2,9°`** | **`80 m`** | **`~465 m`** | **`1,00`** |
| Westgrat-Flanke | `x ≈ -2580..-2460` | `709–809 m` (`+419..+549 m`) | steil, Schichtfels | — | — | Fels (`macro_weights_b`) |
| Ostgrat-Flanke | `x ≈ -2150..-2016` | `526–704 m` (`+261..+408 m`) | steil, Schichtfels | — | — | Fels (`macro_weights_b`) |

### 1.2 Begründung gegenüber allen sechs Weltregionen

1. **Kanonische Weltrolle:** `world/regions/regions.json` definiert `dornengang` explizit als *„Enger Pass zwischen steilen Graten; Wächtertore und Kristallspitzen“*, `world/README.md` als *„schmaler Pass zwischen steilen Parallelgraten“*, `GRAFIK_PLAN.md` §9.1 nennt bereits ein *„Wächtertor im Dornengang“* und `PLAN.md` §1 das Gebiet *„Spießrutenlauf“*.
2. **Trockener, grüner Talgrund statt Flussbett:** Der `Dornbach` fließt durch den nördlichen Teil des Dornengangs und knickt zwischen `z ≈ 2800` und `2900` nach Osten zum `Hirschweiher` / `Spiegelsee` ab. Südlich davon (`z = 2900..3350`) liegt ein **100 % trockener, grasbewachsener Passboden** (`rivD = 217–492 m`, `grassD = 0,87–1,00`), flankiert von nahezu symmetrischen, **+360 bis +550 m hohen Kreide-/Schichtfels-Parallelgraten** — genau die V-förmige Fels-Trichter-Silhouette aus `image.png`.
3. **Passendes Sonnenlicht (`web/explore/src/atmosphere.ts`):** `sunDirection = normalize(-0.56, 0.52, -0.62)` (Nordwest-Sonne). Beim Blick nach SSE durch die Statuen-Allee auf das Trilithon-Portal bei `(-2250, 3310)` wird die Portalfront direkt beleuchtet (`dot = +0.76`) mit Lichteinfall von **links-oben** (`sun_side = LEFT, -0.38`) — identisch zur Lichtstimmung von `image.png`.
4. **Natürliche Erkundungsroute:** Vom M1-Spiegelsee-Ausschnitt führt die Erkundung flussaufwärts über `Spiegelsee → Hirschweiher → Dornbach → Dornengang-Nordmund` direkt in diese Südpassage (~2,8–3,1 km Luftlinie vom Wanderstart).
5. **Abgrenzung zu den übrigen fünf Regionen:**
   - *Spiegelsee:* Offenes Seebecken mit bereits verbauten M1-Monumenten (`gate_white_a`, `bridge_arch_a`, `monument_rib_crown_a`).
   - *Lyrenschlucht:* 44 steile Felspfeiler im Amphitheater ohne durchgehende Gras-Passallee.
   - *Aschgrat-Canyon:* Durchgehender Flusscanyon (`Aschenlauf`), reserviert für Viadukte und Natur-/Sandsteinbögen.
   - *Weißwall:* Einseitige 490-m-Steilstufe mit Wasserfall (`gate_waterfall_a`).
   - *Mondsichel:* Weites Sichel-Amphitheater für den runden Grattempel (`temple_ridge_a`); ein schmaler Nebenpass am äußersten Ostrand `(3560, 1460)` ist ein schräger Abhang (`22,6°`) am Rand der Karte.

### 1.3 Späterer Phase-7-Feinschliff (noch NICHT umgesetzt)

- **Sattelkerbe hinter dem Portal (optional in `build_world.py` / `geology_pass.py`):** Südlich von `z = 3450` steigt der Welt-Bergrand aktuell auf `~900–1000 m` an (`+23°..+29°` Höhenwinkel hinter dem Portal). Damit der Trilithon-Sturz bei `(-2250, 3310)` wie in `image.png` frei gegen den blauen Himmel steht, kann in Phase 7 ein gezielter Passdurchbruch südlich `z > 3450` oder ein etwas erhöhtes Portal-Plateau geprüft werden.
- **Trampelpfad:** In `build_macromap.py` (Makro-Pfadmaske) einen `2,5–3,5 m` breiten geschwungenen Pfad von `(-2325, 3030)` durch die Allee bis durch die Portalöffnung `(-2250, 3310)` eintragen.
- **Spätere VFX (keine Meshes):** Senkrechte violette Lichtsäule im Portal (`light_columns`), lodernde Kristallfeuer über `09–11` (`crystal_glows` + Flammen-Partikel/Billboard) sowie Feuer/Glut über `12_campfire_stone_pit_a`.

---

## 2. Szenen-Komposition & geplante M2-Lesezeichen

Entlang der ~280-m-Achse `(-2325, 3030) → (-2250, 3310)` (Blickrichtung SSE, `yaw ≈ -2,84 rad`):

1. **Hintergrund & Landmarke:** `portal_trilithon_violet_a` (`20 × 7 × 24 m`) quer zum Pass bei `(-2250, 3310)`, Durchlass in Passrichtung geöffnet; dazu zwei `skyship_saucer_large_a` (`32 × 24 × 8 m`) und begleitende `skyship_saucer_small_a` (`12 × 9 × 3,5 m`) hoch über den beiden Parallelgraten.
2. **Statuen-Allee:** Links und rechts des geschwungenen Pfades zwei vordere große `statue_hooded_standing_a` (`100 %`, `6,0 m` hoch) und weiter talaufwärts zwei kleinere Instanzen (`~70 %`, `~4,2 m` hoch); rechts der Wegmitte eine `statue_hooded_praying_a` (`2,8 m` hoch, Richtung Wegmitte gedreht). Leere `plinth_stepped_white_a` als Podeste entlang des Weges.
3. **Expeditionscamps (Vordergrund links & rechts sowie Mittelgrund):** `tent_violet_ridge_a` und kleinere `tent_violet_small_a`, davor `banner_pole_violet_sigil_a`, `campfire_stone_pit_a`, `brazier_crystal_pedestal_a` (Wegrand), `brazier_crystal_altar_a` (linkes Camp), `brazier_crystal_crate_a` (rechtes Camp), ergänzt durch `crate_wood_weathered_a`, `chest_wood_camp_a` und `crate_stack_camp_a`.
4. **Boden-Dressing:** Cluster von `bush_lavender_bloom_a` (leicht gedreht/skaliert) an Zelt-, Weg- und Statuenrändern sowie verstreute `marker_stone_white_a` entlang der Wiese und des Pfads.

**Geplante M2-Lesezeichen für Phase 7 (noch nicht in `world/bookmarks.json` eingetragen):**
- **`DG1` (Boden, `mode: walk`):** `(-2325, 3030)`, `agl: 1.7`, Blick SSE entlang der Statuen-Allee durch Lager, Statuen und Lavendel auf das Trilithon-Portal.
- **`DG2` (Überflug, `mode: fly`):** `(-2390, 2750)`, `agl: 120`, Blick SSE über den Passmund auf beide Zwillingsgrate, Portal und Untertassen-Luftschiffe.

---

## 3. Inventar der 18 vorproduzierten Meshy-3D-Rohmodelle

**Ablageort (außerhalb des Repos):** `C:\Users\Mark Waldeis\Desktop\Violet Reach Meshy\statue_valley\`  
**Trellis-Prüfung (`docs/grafik/TRELLIS.md`):** 0 von 18 Assets existieren in der 96er-Trellis-Bibliothek (`Violet Reach Trellis/trellis_asset_catalog.csv`). Alle 18 sind damit nach Ausnahmebedingung #1 legitimiert.  
**Bild-Credits:** `0` (ausschließlich die 18 gelieferten 1024×1024-RGBA-Quellbilder aus `meshy-statue-valley.zip` verwendet).  
**3D-Credits:** `330` (`4 × 30` Klasse A + `14 × 15` Klasse B), `ledger.csv` Zeilen `64–81`, Kontostand danach `1677`, Ledger-Summe `1353 / 2000`.

| Nr. | Asset-ID | Kl. | Posten | Meshy Task-ID | Cr. | Dreiecke (Roh) | Zielmaße (m) | Vorschau-Befund & Blender-Hinweis (Phase 7) |
|---:|---|---|---|---:|---:|---:|---|---|
| 01 | `portal_trilithon_violet_a` | A | `class_a` | `01a23c4e-8174-7189-8ab9-1ab88cf8cf80` | 30 | 241.618 | `20 × 7 × 24` | Öffnung sauber offen, Kristallrinne sichtbar; Elfenbein-Grading & Innenlaibung-Delight in `build.py` |
| 02 | `statue_hooded_standing_a` | A | `class_a` | `01a23c50-9076-7404-84bb-b2f053782d30` | 30 | 469.430 | `2,2 × 2,2 × 6,0` | Facettierung, Kapuze, Brustkristall & Stufensockel sauber; High-to-Low-Bake + Palette |
| 03 | `statue_hooded_praying_a` | A | `class_a` | `01a23c50-aef7-73c0-a33e-e88838bf3340` | 30 | 405.492 | `1,8 × 1,6 × 2,8` | Kniepose & Kristall in Händen sauber; Kristall-Emission in Blender begrenzen |
| 04 | `skyship_saucer_large_a` | A | `class_a` | `01a23c50-cef0-75ea-9304-5360c6ebe955` | 30 | 735.944 | `32 × 24 × 8` | Platten oben & Kiele unten deutlich; Unterseite auf Geschlossenheit prüfen, Zentrumspivot |
| 05 | `skyship_saucer_small_a` | B | `class_b` | `01a23c4e-9d2e-7389-9e4d-0deae72e7a89` | 15 | 31.663 | `12 × 9 × 3,5` | Gute Scheibenform; 1 feines loses Kantenfragment unten rechts per `drop_loose`/Cleanup entfernen |
| 06 | `tent_violet_ridge_a` | B | `class_b` | `01a23c50-ef89-705e-a1ff-773474d66c79` | 15 | 29.494 | `3,5 × 2,4 × 2,2` | Vollständige Zeltform; 2 kleine Schlitze im Tuch & Saumlücken in Blender schließen, Stoff/Leinen stärken |
| 07 | `tent_violet_small_a` | B | `class_b` | `01a23c51-0a01-7657-a094-1b938de5d688` | 15 | 30.107 | `2,4 × 1,8 × 1,6` | Sauberes A-Frame; winziges Loch oben links im Tuch in Blender flicken |
| 08 | `banner_pole_violet_sigil_a` | B | `class_b` | `01a23c53-4516-7406-9175-8d2ef8a6a3fc` | 15 | 28.238 | `0,8 × 0,3 × 4,0` | Sehr sauber (Mast, Stoff, Goldsiegel); Stoffdicke & `burial_skirt` am Holzfuß prüfen |
| 09 | `brazier_crystal_pedestal_a` | B | `class_b` | `01a23c53-5e14-759a-a582-4bd490fb6126` | 15 | 31.631 | `0,7 × 0,7 × 1,4` | Säule, Schale & Amethystkristall ohne Flamme sauber |
| 10 | `brazier_crystal_altar_a` | B | `class_b` | `01a23c53-7c5f-720e-b056-9699d613e57e` | 15 | 30.817 | `1,0 × 1,0 × 1,2` | Quader-Altar & Kristall sehr sauber |
| 11 | `brazier_crystal_crate_a` | B | `class_b` | `01a23c53-9766-7321-bdc0-b52a9ddf347b` | 15 | 29.606 | `0,8 × 0,7 × 1,3` | Holzkiste & Kristall sehr sauber |
| 12 | `campfire_stone_pit_a` | B | `class_b` | `01a23c53-b26f-7116-9c04-9b32e54e3dcf` | 15 | 31.374 | `1,0 × 1,0 × 0,5` | Steinring & Scheite sauber ohne Flamme |
| 13 | `crate_wood_weathered_a` | B | `class_b` | `01a23c53-cb86-7700-b3b8-5ef41deb7907` | 15 | 27.840 | `0,7 × 0,55 × 0,5` | Sauberes geschlossenes Kisten-Volumen |
| 14 | `chest_wood_camp_a` | B | `class_b` | `01a23c55-d3b6-7100-9dae-f24b3cd7cfcf` | 15 | 30.382 | `0,9 × 0,5 × 0,4` | Truhe mit Beschlägen sauber |
| 15 | `crate_stack_camp_a` | B | `rollout` | `01a23c55-ed32-760c-a7e7-b446bbe99858` | 15 | 30.449 | `1,2 × 0,8 × 0,9` | 3er-Kistenverbund sauber |
| 16 | `bush_lavender_bloom_a` | B | `rollout` | `01a23c56-0714-7551-8148-6f39231d0828` | 15 | 23.160 | `1,4 × 1,2 × 0,7` | Blütenähren gut erkennbar; in Blender auf LOD-Budgets reduzieren & dünne Stängel prüfen |
| 17 | `marker_stone_white_a` | B | `rollout` | `01a23c56-20ee-72ab-be64-ea1fae3ed470` | 15 | 31.519 | `0,4 × 0,35 × 0,8` | Gebrochener Kreidestein sauber; für kleines Prop in Blender stark dezimieren |
| 18 | `plinth_stepped_white_a` | B | `rollout` | `01a23c56-3ee9-75f4-bfa9-0e0d9cbdf25d` | 15 | 31.606 | `2,2 × 2,2 × 1,2` | Gestufter leerer Sockel sauber |

Alle Modelle besitzen im Unterordner `<asset_id>\model\<A|B>-v1\` neben `model.glb` auch das Meshy-Sidecar `meta.json` sowie `thumbnail.png` und im Wurzelordner `statue_valley\manifest.json` + `preview_contact_sheet.jpg`. Keine Rohdatei wird vor der Blender-Aufbereitung (`build.py` → `vr.py` Gate → Export) ins Spiel übernommen.

---

## 4. Umgesetzter Stand im Spiel (Dornengang Südpassage, 03.12.2026)

1. **Alle 18 Assets durch das Blender-Gate geprüft & exportiert (`vr.py build` → `sheet --samples 16` → `review` >= 8/10 → `export`):** Gesamtgröße der 18 neuen KTX2/Meshopt-GLBs in `web/public/assets/` beträgt `29,99 MB` (`vr.py check`: `gate ok: 56 assets checked`).
2. **Terrain-Sculpt, Makromap & Farveg:** `tools/world/statue_valley_pass.py` formt deterministisch ausschließlich die 9 Dornengang-Tiles (`tx 2..4, tz 13..15`, Kacheln außerhalb 100 % unverändert zu `4871249`) mit Passboden (`275,3–286,0 m`), V-Alpen-Kreiderücken, Sattelkerbe hinter dem Portal (`240 m` bei `500 m`) sowie geschwungenem 2,4-m-Pfad (`world/slice.json`). `build_farveg.py` schließt `slice.zones` (`dornengang_statue_valley`, `[-2650..-1850] × [2960..3650]`) hart aus (`0` Farveg-Bäume im Talgrund).
3. **Szenen-Platzierung & Runtime-VFX (`tools/world/place_statue_valley.py`):** 97 Instanzen in `world/placements.json` (`portal_trilithon_violet_a`, 4× `statue_hooded_standing_a` auf `plinth_stepped_white_a`, 1× `statue_hooded_praying_a`, linkes & rechtes Zeltlager inkl. Bannern/Kisten/Truhen/Kohlenpfannen/Lagerfeuern, `bush_lavender_bloom_a` auf `LOD0`/`DoubleSide`, `marker_stone_white_a`, geschichtete `cliff_chalk_*` & `rock_pillar_chalk_a`-Flanken sowie 3 `skyship_saucer_*`), `light_columns` (`dornengang_portal_beam`), `crystal_glows` und neue Lagerfeuer-`fire_glows` in `world/slice.json`.
4. **Live-WebGPU-QA (`statue-valley-final` auf `WebGPU · amd rdna-2`, Port `5198`):** `DG1`, `DG2`, `DG3` sowie `G1`, `F1` (keine Regression am Spiegelsee) visuell geprüft (`C:\Users\Mark Waldeis\devin-screenshots\violet-reach\statue-valley-final\`).
