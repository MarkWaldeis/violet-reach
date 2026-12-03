# Trellis-Asset-Bibliothek — Audit, Nachbearbeitung und Trellis-first-Produktionsplan

**Stand: 2026-12-02.** Dieses Dokument ist der verbindliche Plan für die Nutzung der Trellis-2-Lieferung in Violet Reach. Es ergänzt `GRAFIK_PLAN.md` und `docs/grafik/MESHY.md` und hat bei künftigen Asset-Entscheidungen Vorrang vor einem reflexartigen Meshy-Neukauf.

## 1. Quelle, Umfang und Duplikate

- **Quelle:** `C:\Users\Mark Waldeis\Downloads\Violet Reach 3D Assets-20261202T104421Z-1-001.zip` (708,7 MB).
- **Rohablage außerhalb des Repos:** `C:\Users\Mark Waldeis\Desktop\Violet Reach Trellis\`. Dort liegen die unveränderten GLB/PNG-Paare, `README.md` und der vollständige Inventar-CSV `trellis_asset_catalog.csv`.
- **Umfang:** 111 GLB/PNG-Paare; davon **96 neue Trellis-Assets** und **15 byteidentische Duplikate bereits exportierter Spiel-Assets**. Die Duplikate sind keine neue Versorgung: `arch_sandstone_a`, `boulder_chalk_a`, `boulder_chalk_c`, `cliff_chalk_corner_a`, `cliff_chalk_wall_a`, `cliff_chalk_wall_b`, `rock_pillar_chalk_a`, `rock_slab_a`, `ruin_wall_a`, `shore_rocks_wet_a`, `skyship_pod_a`, `skyship_pod_b`, `trunk_acacia_a`, `trunk_acacia_b`, `trunk_baobab_a`.
- **Visuelle Kontrolle:** alle 111 PNG-Referenzen wurden per Kontaktbogen gesichtet; die Bögen liegen unter `C:\Users\Mark Waldeis\devin-screenshots\violet-reach\trellis-assets\reference_sheet_1.png` bis `_4.png`. Problematische und heroische Einzelassets wurden zusätzlich in voller Auflösung geprüft.
- **Die 96 neuen Assets sind eine Rohbibliothek, keine automatische Platzierungsliste.** Sie werden batchweise übernommen, damit Speicher-, Shader- und Streamingkosten kontrolliert bleiben.

## 2. Technischer Befund: Trellis ist brauchbar, aber nicht game-ready

- Neue GLBs: zusammen ca. **500,0 MB** Dateigröße, davon grob **448,8 MB komprimierte eingebettete Texturdaten**; LOD0-Summe ca. **2,81 Mio. Dreiecke** über 96 Assets.
- Jedes neue Asset enthält bereits `*_LOD0`, `*_LOD1`, `*_LOD2`; LOD1/LOD2 sind grundsätzlich nützlich. LOD0 liegt aber fast immer bei **19k–32k Dreiecken** — auch bei kleinen Stümpfen oder Felsen — und ist daher für den eigentlichen Nah-LOD meist zu teuer.
- **Alle 96 neuen Assets verwenden separate LOD-Materialien und duplizieren Textursets pro LOD** (typisch 2048²/1024²/512² für BaseColor/Normal/ORM). 52 Assets haben 2048² als größte Textur, 44 Assets 1024². Diese Struktur ist im Spielexport nicht akzeptabel und muss dedupliziert oder rebaked werden.
- Es gibt **kein LOD3/Impostor**. Für Bäume und weit sichtbare Floating Assets muss die bestehende LOD3-/Impostor-Strategie ergänzt werden.
- Viele Materialien sind doppelseitig. Das muss im Export geprüft und auf die bestehende Materialkonvention reduziert werden.
- Blender 5.2.2 kann die Originaldateien nicht direkt laden: `KHR_texture_basisu is not available on this addon version`. Der Import ist erst nach temporärer Umwandlung mit `gltf-transform` möglich.
- Positiv: Die Assets sind bereits in plausiblen Meterdimensionen, meist bodennah, haben erkennbare UVs/Texturen und visuell überwiegend gute Silhouetten. Der Aufwand liegt primär in **Pipeline-Normalisierung, Material- und Budgetkontrolle**, nicht in kompletter Neuformmodellierung.

## 3. Trellis-first-Regel

**Vor jeder neuen Meshy-Generation muss zuerst diese Bibliothek geprüft werden.** Für alle bereits vorhandenen Familien — Felsen, Cliffs, Shore-Rocks, Ruinen, Trümmer, Baumstämme, Totholz, Kristalle, Floating Rocks und Skyship-Bauteile — ist Trellis der Standardlieferant. Meshy ist die Ausnahme, nicht der Default.

Konkret ersetzt die Lieferung fast alle noch geplanten Meshy-Queue-Einträge:

| Geplanter Meshy-Eintrag | Trellis-Alternative | Entscheidung |
|---|---|---|
| `ruin_wall_b` | `ruin_wall_b` | direkt ersetzt |
| `monument_obelisk_a` | `monument_obelisk_a` | direkt ersetzt |
| `pavilion_shore_a` | `pavilion_shore_a` | direkt ersetzt |
| `rib_base_ornament_a` | `rib_base_ornament_a` | direkt ersetzt |
| `column_broken_a` | `column_broken_b` | ersetzt durch Variante |
| `ruin_blocks_a` / `ruin_blocks_b` | gleichnamige Trellis-Assets | direkt ersetzt |
| `capital_fallen_a` | `capital_fallen_a` (+`_b`) | direkt ersetzt |
| `stair_fragment_a` | `stair_fragment_a` (+`_b`) | direkt ersetzt |
| `crystal_giant_a` | `crystal_giant_a` (+`_b`) | direkt ersetzt |
| `crystal_shards_a` | `crystal_shards_b`/`c` | ersetzt durch Varianten |
| `floating_rock_a` / `floating_rock_b` | gleichnamige Trellis-Assets | direkt ersetzt |
| `energy_core_a` | `energy_core_b` | **nur bedingt**: Form vorhanden, aber dunkel/rauschig; nach Material-Fix entscheiden |

Bei den üblichen Meshy-Kostenannahmen (Klasse A: 9 Bild + 30 Modell = 39 Credits; Klasse B: 9 Bild + 15 Modell = 24 Credits) entsprechen die sechs geplanten A- und acht geplanten B-Einträge bis zu **426 nicht ausgegebenen Credits**. Konservativ ohne `energy_core_a` bleiben **ca. 387 Credits** Vermeidungspotenzial. Angesichts des bereits hohen Verbrauchs von **1023/2000 Credits laut `ledger.csv` (Stand 2026-12-02)** ist diese Vermeidung verbindlich.

### Wann Meshy trotzdem sinnvoll ist

Meshy bleibt erlaubt, aber nur mit dokumentierter Trellis-Prüfung:

1. **Kein Trellis-Kandidat** existiert für die benötigte Form/Silhouette und Blender-Kitbash reicht nicht.
2. **Nahkontakt-Hero mit höherer geometrischer Präzision** als ca. 30k Smart-Topology-Dreiecke nötig ist — Beispiel: ein neues, sehr spezifisches Zentralmonument in 1–3 m Betrachtungsdistanz.
3. **Exakte mechanische/proportionale Vorgaben** — etwa ein neues Luftschiff-Design, das nicht aus `airship_white_violet_*`, `skyship_hull_a`, `skyship_gondola_a` und `skyship_fin_gold_a` kitbaschbar ist.
4. **Trellis-Kandidat fällt zweimal durch das unabhängige Qualitätsgate**, obwohl Blender-Reparatur, Materialgrading und LOD-Rebudgeting versucht wurden.
5. **Spezialfall `energy_core_a`:** Wenn `energy_core_b` nach Materialbearbeitung weiterhin zu dunkel/rauschig ist und der Core ein wichtiger Nah-Hero wird, darf ein Meshy-A-Modell beantragt werden. Vorher kein Credit-Einsatz.

Nicht erlaubt sind neue Meshy-Credits für kleinere Varianten von bereits vorhandenen Felsen, Ruinenstücken, Baumstämmen, Logs, Snags, Kristallen, Floating Rocks oder Ship-Parts. Für diese Fälle sind Trellis, Blender-Kitbash oder bestehende Assets zu verwenden.

### Dokumentierte Ausnahme 2026-12-03: Statuen-Tal (Dornengang Südpassage, 18 Assets)

Für die geplante Passage **Statuen-Tal / Wächterpass** (`docs/grafik/STATUE_VALLEY_PLAN.md`) im **Dornengang** wurde der vollständige 96-Asset-Katalog (`trellis_asset_catalog.csv`) geprüft: **0 von 18** Motiven (Trilithon-Portal mit violetter Rinne, stehende/kniende Kapuzenstatuen, Untertassen-Luftschiffe, violette Camp-Zelte, Siegel-Banner, Kristallfeuer-Schalen, Lagerfeuer, Camp-Kisten/-Truhen, Lavendelstrauch, Markierungsstein, leerer Stufensockel) sind in Trellis vorhanden. Gemäß Ausnahmebedingung #1 wurden daher am 03.12.2026 alle 18 Meshy-3D-Rohmodelle (`330` Credits, `0` Bild-Credits, Ledger `1353/2000`) außerhalb des Repos unter `C:\Users\Mark Waldeis\Desktop\Violet Reach Meshy\statue_valley\` vorproduziert. Sie werden erst in Phase 7 in Blender aufbereitet, gegated und platziert.

## 4. Verbindliche Blender-Ingestion- und Nachbearbeitungspipeline

Die Original-GLBs bleiben unverändert in der externen Rohablage. Konvertierte Zwischendateien werden **niemals ins Repo oder in die Rohablage** kopiert.

### 4.1 Technischer Import in Blender

```powershell
# pro Asset, in einem Temp-Verzeichnis
gltf-transform ktxdecompress input.glb temp_png.glb
gltf-transform dequantize temp_png.glb temp_blender.glb
# erst danach in Blender importieren
```

Validiert am 2026-12-02 mit `stump_roots_b`: Blender importierte danach `stump_roots_b_LOD0/1/2`, korrekte Dimensionen (ca. 1,44 × 1,34 × 1,27 m) und PNG-Texturen. Vor der Umwandlung schlägt der Import wegen KTX2/BasisU fehl.

### 4.2 Verarbeitungsschritte je Asset

1. **Hash/Provenienz prüfen:** SHA-256 der Original-GLB gegen `trellis_asset_catalog.csv`; Assetname und Quelle in `trellis.json` beziehungsweise einer verallgemeinerten Source-Metadatei festhalten.
2. **Import konvertieren** wie oben; temporäre GLBs nach erfolgreichem Import löschen.
3. **Nodes konsolidieren:** LOD0/1/2 erkennen, sauber umbenennen, hierarchisch ordnen; keine doppelten Import-Empties oder falschen Parent-Strukturen.
4. **Orientierung und Maßstab:** Meter, Up-/Forward-Achsen und Pivot prüfen; Bodenassets auf `z=0` beziehungsweise kontrollierter Burial-Tiefe normalisieren; Floating-/Ship-Assets erhalten Mittelpunkt- oder Anker-Pivots statt Bodenpivot.
5. **Mesh-Hygiene:** lose Fragmente entfernen oder bewusst als Trümmer erhalten, doppelte Vertices/Normals reparieren, Backface/Doppelseitigkeit reduzieren, offensichtliche Innenflächen entfernen.
6. **Material-Konsolidierung:** ein gemeinsames Material/Texturset pro Asset oder Familie; keine per-LOD-duplizierten Texturen. BaseColor delighten/graden, Roughness/Metallic in Projektgrenzen, Emission nur wo gewünscht.
7. **Textur-Rebudgeting:** Heroes 1024²–2048², normale Props 512²–1024²; Familienatlanten für Ruinen-, Holz-, Fels- und Kristallvarianten prüfen. KTX2 erst beim finalen Export erzeugen.
8. **LOD-Rebudgeting:** Trellis-LOD1/LOD2 als Ausgangspunkte nutzen, aber nicht unkontrolliert übernehmen. Zielbudgets siehe unten; bei Bedarf Blender-Decimate/Remesh. LOD3/Impostor für Vegetation und weit sichtbare Sky-Assets ergänzen.
9. **Integration:** Burial-Skirts/Steinsockel für Bodenkontakt; bei Cliffs Terrainverschnitt, bei Ruinen Schutt/Paving, bei Floating Islands Gras-/Terraincap und Sky-Placement-Metadaten.
10. **Spezialfälle:** `rock_pillar_chalk_b` hat eine negative Basis um ca. −4,9 m; `log_fallen_b` ist sehr dunkel/flach; `gate_arrow_a` braucht Reform der Mittelmasse; `energy_core_b` braucht Material-Rebuild; `floating_island_a` braucht ein Oberflächen-Kitbash.
11. **Review/Export:** bestehende Roundtrip-Gates in `tools/vr.py`, Render-Sheet, unabhängige Review und erst danach Export/Sync in `web/public/assets`. Kein Direkt-Import ins Spiel.

### 4.3 Zielbudgets nach Familie

| Familie | LOD0-Ziel | LOD1-Ziel | LOD2-Ziel | Texturziel | Besondere Auflagen |
|---|---:|---:|---:|---:|---|
| Kleine Felsen/Shore/Scree | 1,5k–4k | 0,6k–1,5k | 150–500 | 512²–1024² oder Felsatlas | Burial-Skirt, Nass/Trocken über Roughness |
| Große Cliffs/Canyon | 12k–20k | 5k–8k | 1,5k–3k | 2048² Hero, sonst 1024² | Terrainverschnitt, Strata erhalten, keine Floating-Kanten |
| Ruinen-Trümmer klein | 1,5k–4k | 0,5k–1,2k | 150–400 | 512²–1024²/Familienatlas | monumentweißes Grading, Schuttintegration |
| Ruinen-Heroes/Gates/Pavillons | 6k–15k | 2k–5k | 0,6k–1,5k | 1024²–2048² | Silhouette wichtiger als Mikrogeometrie; metallic=0 |
| Baumstämme/Snags | 5k–10k | 2k–4k | 0,6k–1,2k + LOD3 | 1024²–2048² Rindenatlas | Canopy separat; keine Trellis-Blätter nötig |
| Logs/Stümpfe/Treibholz | 2k–5k | 0,8k–1,8k | 200–600 | 512²–1024² | Delighting, Burial, nasse/trockene Variante |
| Kristalle/Energie | 2k–6k | 0,8k–2k | 200–600 | 512²–1024² gemeinsames Kristallmaterial | Emission/Bloom kontrollieren, Facetten reichen statt hoher Polycount |
| Skyships/Floating | 3k–12k | 1k–4k | 300–1k + Fernimpostor | 1024²–2048² nur Heroes | Pivot/Forward/Up, Metall/Roughness korrigieren, LOD3 für Fernsicht |

Diese Budgets sind Eingangswerte für den Piloten. Nach dem ersten Performance-Lauf können sie einmalig kalibriert werden; nicht assetweise improvisieren.

## 5. Priorisierung und Batch-Rollout

**Prioritäten:** A = bevorzugt nutzen (58), B = selektiv/Variante (29), C = Kitbash/Reserve (8), X = derzeit nicht verwenden (1).

**Batches:** T0 Pilot (7), T1 M1-Detailrollout (46), T2 Landmarken/Heroes (11), T3 M2-Regionalrollout (23), R Reserve (9).

### T0-Pilot — zuerst komplett durch die Pipeline

Die folgenden sieben Assets decken alle wichtigen Pipelineprobleme ab und müssen vor dem Massenrollout verarbeitet werden:

- `trunk_broadleaf_a` — Vegetation/Canopy-Anbindung und LOD3.
- `stump_roots_b` — kleines Holzprop, Import bereits technisch validiert.
- `boulder_chalk_b` — kleines Felsprop und Textur-Deduplizierung.
- `ruin_arch_a` — Ruinenmaterial, Orientierung und Burial.
- `crystal_giant_a` — Emission/Roughness/Bloom.
- `cliff_chalk_wall_c` — große Cliff-Einbettung und 2048²-Budget.
- `airship_white_violet_a` — Pivot/Orientation/Fernsicht bei Sky-Assets.

**Pilot-Abnahme:** alle sieben müssen gemeinsam exportiert, in einer Testszene gerendert und im Explorer mit realem Frame-Time-/Draw-Call-/Speicherbudget geprüft werden. Erst danach T1 freigeben.

## 6. Asset-Tabelle der 96 neuen Trellis-Assets

Maße sind Breite×Tiefe×Höhe aus dem Catalog (Meter); Dreiecke sind LOD0/LOD1/LOD2. „Nutzen“ heißt nach erfolgreicher Blender-/Gate-Pipeline, nicht roh.

| Asset | Maße m | Tris L0/L1/L2 | GLB MB | Prio | Batch | Familie | Einsatz / Nachbearbeitung |
|---|---:|---:|---:|:--:|:--:|---|---|
| `airship_white_violet_a` | 48.0×18.6×31.1 | 31.4k/9.9k/3k | 7.9 | A | T0 | Sky/Floating | Hero-Luftschiff; horizontale Ausrichtung und Schwerpunkt in Blender korrigieren. |
| `airship_white_violet_b` | 16.0×7.1×9.7 | 28.2k/7.3k/1.8k | 2.5 | B | T3 | Sky/Floating | Kleinere Fernvariante; nur mit reduzierter Textur und LOD-Kette. |
| `arch_sandstone_b` | 28.0×14.0×15.6 | 29.9k/9k/2.5k | 8.0 | B | T3 | Cliff/Canyon | Canyon-Bogenvariante; erst prüfen, ob sie neben arch_sandstone_a eigenständig wirkt. |
| `boulder_chalk_b` | 2.0×2.4×2.1 | 30k/8k/2k | 2.2 | A | T0 | Fels/Shore | Kleiner Chalk-Fels; idealer Pilot für LOD-/Textur-Deduplizierung. |
| `boulder_chalk_d` | 1.6×1.5×2.9 | 30k/8k/2k | 1.8 | C | R | Kitbash/Reserve | Liest sich eher als Quader/Block; nicht als natürlicher Boulder einsetzen. |
| `boulder_sandstone_a` | 3.0×3.0×2.1 | 30k/8k/2k | 2.2 | A | T3 | Fels/Shore | Guter Sandsteinbrocken für Canyon; warmes Grading und Burial-Skirt. |
| `boulder_sandstone_b` | 2.4×2.6×0.6 | 29.9k/8k/2k | 2.6 | B | T3 | Fels/Shore | Flache Sandsteinplatte; als Ergänzung, nicht als Hauptvariante. |
| `canyon_buttress_a` | 16.1×11.4×22.1 | 30k/8k/2.4k | 7.7 | A | T3 | Cliff/Canyon | Große Canyon-Stützwand; in Terrain einbetten und Nahsicht prüfen. |
| `canyon_overhang_a` | 14.2×14.0×5.5 | 29.3k/8.9k/2.5k | 8.2 | B | T3 | Cliff/Canyon | Spektakulär, aber integrationskritisch; Unterseite/Schattenwurf testen. |
| `capital_fallen_a` | 2.2×2.4×2.2 | 29.9k/7.9k/2k | 2.4 | A | T1 | Ruine/Architektur | Sehr gutes Ruinen-Detail; kleine Budgets und monumentweißes Grading. |
| `capital_fallen_b` | 1.7×1.7×2.0 | 29.9k/7.9k/2k | 2.5 | A | T1 | Ruine/Architektur | Zweite Kapitellvariante; zusammen mit A als Trümmerfamilie nutzen. |
| `cave_mouth_chalk_a` | 14.0×8.2×10.8 | 29.9k/9k/2.5k | 6.7 | B | T3 | Cliff/Canyon | Nur als regionspezifische Terrain-Fügung; Höhleninnenraum und Kollision klären. |
| `cliff_chalk_corner_b` | 38.2×40.0×31.6 | 30k/10k/3k | 7.8 | A | T2 | Cliff/Canyon | Großer Chalk-Corner; ergänzt vorhandene Cliffline, aber einzeln budgetieren. |
| `cliff_chalk_wall_c` | 34.0×33.1×30.0 | 29.9k/10k/3k | 8.1 | A | T0 | Cliff/Canyon | Repräsentativer großer Cliff; Pilot für Einbettung, Normals und Texturgröße. |
| `cliff_sandstone_wall_a` | 35.1×18.4×26.1 | 30k/10k/3k | 7.6 | A | T3 | Cliff/Canyon | Starke Sandsteinwand; Canyon-Phase, Strata lesen gut. |
| `cliff_terrace_a` | 16.1×15.2×7.0 | 30k/8k/2k | 7.5 | B | T3 | Cliff/Canyon | Nützlich für große Terrassen; Topfläche muss begehbar/bepflanzbar wirken. |
| `column_broken_b` | 4.9×5.5×1.7 | 28.7k/7.8k/1.9k | 7.7 | A | T1 | Ruine/Architektur | Klare gebrochene Säule; Ersatz für geplante Meshy-Spalte. |
| `column_drum_fallen_a` | 1.8×1.2×1.3 | 30k/8k/2k | 1.8 | A | T1 | Ruine/Architektur | Sehr guter Trümmerbaustein; niedrige Dreiecksbudgets möglich. |
| `crater_rim_rock_a` | 16.0×7.3×4.5 | 29.6k/7.8k/2.3k | 8.2 | B | T3 | Fels/Shore | Spezieller Krater-Randfels; nur mit lokaler Kratergestaltung verwenden. |
| `crystal_geode_a` | 3.2×3.1×1.1 | 30k/8k/2k | 7.8 | A | T1 | Kristall/Energie | Gute Geodenform; Material wichtiger als hohe Polygonzahl. |
| `crystal_giant_a` | 6.3×6.6×10.0 | 29.7k/8.9k/2.5k | 7.1 | A | T0 | Kristall/Energie | Kristall-Pilot; violette Emission/Roughness kalibrieren. |
| `crystal_giant_b` | 5.2×4.6×9.0 | 29.7k/8.9k/2.5k | 6.9 | A | T1 | Kristall/Energie | Große Kristallvariante; vorhandene Kristalle ergänzen, nicht ersetzen. |
| `crystal_needle_a` | 2.5×2.1×6.0 | 30k/8k/2k | 2.2 | A | T1 | Kristall/Energie | Schlanke Nadel; ideal als wiederholbarer Energieakzent. |
| `crystal_shards_b` | 3.0×2.9×2.3 | 29.7k/7.8k/1.9k | 2.7 | A | T1 | Kristall/Energie | Kleine Shard-Gruppe; deckt geplanten Meshy-Bedarf ab. |
| `crystal_shards_c` | 1.9×1.9×2.6 | 29.9k/8k/2k | 2.6 | B | T1 | Kristall/Energie | Zweite Shard-Variante; selektiv streuen, nicht massenhaft. |
| `crystal_spire_b` | 4.1×4.2×8.0 | 27.4k/7.6k/1.8k | 8.3 | B | T2 | Kristall/Energie | Großer Spire-Kandidat; nur nach Vergleich mit bestehendem crystal_spire_a übernehmen. |
| `crystal_vein_shelf_a` | 8.0×5.7×3.8 | 29.8k/8.8k/2.4k | 8.7 | B | T3 | Kristall/Energie | Spezialform für Krater/Vein-Shelf; Terrainintegration entscheidend. |
| `driftwood_log_a` | 4.5×1.6×1.5 | 29.8k/7.9k/1.9k | 2.6 | A | T1 | Holz/Vegetation | Shore-Treibholz; nass/trocken über Roughness steuern. |
| `energy_core_b` | 12.0×10.9×6.2 | 28.2k/7k/2.4k | 7.8 | B | T3 | Kristall/Energie | Dunkel und texturrauschig; nur nach starker Materialüberarbeitung, sonst Meshy-Ausnahme. |
| `energy_filament_pillar_a` | 6.6×6.4×14.0 | 28.7k/7.9k/2.4k | 8.5 | C | R | Kristall/Energie | Zu künstlich/flach; höchstens als ferner abstrakter Energiepfahl. |
| `floating_arch_a` | 24.0×6.0×14.4 | 30k/8k/2.4k | 6.1 | C | R | Kitbash/Reserve | Sehr glatt und detailarm; nur als Sky-Ruin-Kitbash mit zusätzlichem Material. |
| `floating_block_white_a` | 28.0×23.6×24.6 | 30k/9k/2.5k | 7.1 | B | T3 | Sky/Floating | Großer Floating-Block; in Gruppen/Rotationen als Sky-Ruin nutzbar. |
| `floating_block_white_b` | 22.0×9.2×14.0 | 29.7k/8k/2.4k | 8.2 | B | T3 | Sky/Floating | Kleinere Variante; besser als A für wiederholte Fragmente. |
| `floating_block_white_c` | 9.2×10.0×9.8 | 30k/8k/2k | 1.7 | C | R | Kitbash/Reserve | Fast featureless; nicht sichtbar als eigenständiges Hero-Asset. |
| `floating_island_a` | 60.0×57.7×50.4 | 32k/10k/3k | 7.7 | A | T2 | Sky/Floating | M2-Sky-Hero; Oberseite mit Terrain/Gras/Vegetation kitbashed ergänzen. |
| `floating_rock_a` | 37.5×40.1×27.0 | 29.9k/8.9k/2.5k | 8.4 | A | T2 | Sky/Floating | Großer schwebender Fels; direkte Deckung des geplanten Meshy-Assets. |
| `floating_rock_b` | 14.0×9.9×6.4 | 29.9k/8k/2k | 2.6 | A | T1 | Sky/Floating | Kleiner Sky-Fels; direkte Deckung des geplanten Meshy-Assets. |
| `floating_rock_c` | 16.0×11.0×3.9 | 30k/8k/2k | 2.1 | B | T1 | Sky/Floating | Zusatzvariante für Fernfelder; LOD3/Impostor prüfen. |
| `floating_rock_d` | 11.0×12.0×3.9 | 30k/8k/2k | 2.6 | B | T1 | Sky/Floating | Zusatzvariante für Fernfelder; nicht als Nahsicht verwenden. |
| `gate_arrow_a` | 33.0×13.6×42.0 | 31.7k/9.9k/3k | 7.0 | C | R | Ruine/Architektur | Pfeiler gut, Mittelmasse grob; nur nach Blender-Reform als Tor nutzen. |
| `gate_waterfall_a` | 37.8×11.9×40.0 | 31.5k/9.8k/2.9k | 7.2 | A | T2 | Ruine/Architektur | Sehr starkes Waterfall-Tor; Hero-Landmarke, sorgfältig einbetten. |
| `lake_islet_rock_a` | 15.7×15.9×3.0 | 29.9k/8k/2k | 8.0 | A | T1 | Fels/Shore | Sehr passend für Shore/Inseln; Wasserlinie und nasser Rock-Look prüfen. |
| `lintel_fallen_a` | 5.5×1.2×1.5 | 30k/8k/2k | 2.1 | A | T1 | Ruine/Architektur | Guter Architrav/Trümmerstein; kleine LOD-Budgets. |
| `log_fallen_a_t2` | 4.1×1.7×1.9 | 26.7k/7.1k/1.8k | 2.8 | A | T1 | Holz/Vegetation | Trellis-Variante zu vorhandenem log_fallen_a; Vergleichspilot im Vegetationsbatch. |
| `log_fallen_b` | 6.5×2.2×2.6 | 29.2k/7.6k/2k | 2.4 | C | R | Holz/Vegetation | Sehr dunkel/flach; nur nach Delighting und Profilprüfung verwenden. |
| `log_fallen_c` | 3.7×1.5×1.6 | 23.3k/6.8k/1.7k | 2.5 | A | T1 | Holz/Vegetation | Gute Log-Variante; Wurzeln/Enden im Gelände versenken. |
| `menhir_white_a` | 5.0×4.4×8.1 | 30k/8k/2k | 6.8 | A | T2 | Ruine/Architektur | Klare Menhir-Silhouette; monumentweißes Material kalibrieren. |
| `monolith_split_b` | 6.3×6.3×8.1 | 30k/8k/2.4k | 4.2 | X | R | Ruine/Architektur | Trotz Namens fast featureless; aktuell kein produktiver Einsatz. |
| `monument_obelisk_a` | 4.0×3.7×14.8 | 30k/8k/2.4k | 5.8 | B | T2 | Ruine/Architektur | Schlicht, aber brauchbar; deckt geplante Meshy-Ausgabe ab. |
| `monument_obelisk_b` | 3.2×3.0×11.1 | 29.9k/8k/2.4k | 6.8 | B | T3 | Ruine/Architektur | Alternativ-Obelisk mit mehr Ornament; Vergleich im Monumentenbatch. |
| `monument_ring_fragment_a` | 14.0×6.8×14.1 | 29.6k/8.9k/2.5k | 6.8 | C | R | Kitbash/Reserve | Ring nicht lesbar; nur als abstraktes gebogenes Fragment in einer Gruppe. |
| `pavilion_shore_a` | 16.0×16.0×11.6 | 29.7k/9k/2.5k | 7.0 | A | T2 | Ruine/Architektur | Sehr passender Shore-Pavillon; direkter Ersatz der geplanten Meshy-Ausgabe. |
| `pavilion_shore_b` | 10.4×3.2×12.1 | 28.1k/7.7k/2.3k | 8.1 | B | T3 | Ruine/Architektur | Wirkt eher wie Tor/Kolonnade als Pavillon; unter neuem Zweck prüfen. |
| `paving_broken_a` | 5.0×5.0×0.7 | 29.9k/7.9k/1.9k | 2.2 | A | T1 | Ruine/Architektur | Sofort nützlich als Bodenfragment; Kollision und Begehbarkeit prüfen. |
| `portal_ring_a` | 12.0×3.6×12.5 | 29.4k/8.9k/2.5k | 7.8 | A | T2 | Ruine/Architektur | Große klare Ringform; wichtige Portal-/Ruinenlandmarke. |
| `rib_base_ornament_a` | 11.5×11.2×12.0 | 29.6k/8k/2.4k | 8.2 | A | T2 | Ruine/Architektur | Passt zum Rib-Crown-Set; direkter Ersatz der geplanten Meshy-Ausgabe. |
| `rib_base_ornament_b` | 9.4×10.0×7.6 | 29.9k/8k/2.4k | 7.7 | B | T3 | Ruine/Architektur | Alternativornament; nach Vergleich mit A auswählen. |
| `river_boulder_a` | 3.2×3.2×1.6 | 30k/8k/2k | 2.5 | A | T1 | Fels/Shore | Guter Wasser-/Shore-Fels; Roughness-Nässe und Burial kontrollieren. |
| `rock_pillar_chalk_b` | 14.6×14.7×38.1 | 29k/7.7k/2.3k | 6.5 | A | T2 | Cliff/Canyon | Großer Chalk-Pfeiler; negative Basis (-4.9 m) zuerst normalisieren. |
| `rock_pillar_chalk_c` | 18.1×17.9×24.1 | 29.8k/7.9k/2.4k | 7.4 | A | T3 | Cliff/Canyon | Weitere Pfeilervariante; skyline-tauglich nach Grading. |
| `rock_pillar_chalk_d` | 6.2×6.6×11.1 | 29.8k/8k/2k | 2.5 | B | T3 | Cliff/Canyon | Kleinere Pfeilervariante; für Mittelgrund, nicht als Hauptklippe. |
| `rock_slab_b` | 3.2×1.9×1.5 | 30k/8k/2k | 2.2 | A | T1 | Fels/Shore | Sehr nützliche Platte; direkt neben vorhandenem rock_slab_a einsetzbar. |
| `rock_slab_c` | 4.2×2.8×1.1 | 30k/8k/2k | 2.2 | A | T1 | Fels/Shore | Weitere Slab-Variante; Bruchkanten und Unterseite prüfen. |
| `ruin_arch_a` | 8.0×2.0×6.9 | 28.9k/7.8k/2.3k | 8.2 | A | T0 | Ruine/Architektur | Architektur-Pilot; klare Silhouette und typische Trellis-Probleme. |
| `ruin_blocks_a` | 7.1×7.2×4.3 | 28.5k/7.7k/1.9k | 2.6 | A | T1 | Ruine/Architektur | Trümmerblock; direkte Deckung geplanter Meshy-Ausgabe. |
| `ruin_blocks_b` | 6.1×6.5×2.9 | 29.8k/7.9k/2k | 2.5 | A | T1 | Ruine/Architektur | Trümmerblock; direkte Deckung geplanter Meshy-Ausgabe. |
| `ruin_blocks_c` | 6.0×3.1×3.4 | 29.4k/7.9k/1.9k | 2.2 | B | T1 | Ruine/Architektur | Eigenwillige T-Form; nur als seltene Variante. |
| `ruin_blocks_d` | 3.1×3.2×1.5 | 27.6k/7.4k/1.8k | 2.6 | A | T1 | Ruine/Architektur | Gute Trümmergruppe; sehr gut für Ruinenstreuen. |
| `ruin_corner_a` | 5.0×5.0×4.8 | 29.7k/7.9k/2k | 7.8 | A | T1 | Ruine/Architektur | Nützlicher Corner; modulare Wände ergänzen. |
| `ruin_doorway_a` | 3.1×1.0×4.2 | 28k/7.4k/1.8k | 7.8 | A | T1 | Ruine/Architektur | Gute Tor-/Durchgangsform; Mauerreste und Burial hinzufügen. |
| `ruin_wall_b` | 8.0×1.1×7.2 | 29.3k/7.8k/1.9k | 7.5 | A | T1 | Ruine/Architektur | Direkte Deckung der geplanten Meshy-Wand; hohe Priorität. |
| `ruin_wall_c` | 7.0×1.9×6.8 | 27.9k/7.5k/1.8k | 7.8 | B | T1 | Ruine/Architektur | V-förmiges Fragment; nur situativ als Ruinenrest. |
| `scree_pile_b` | 4.4×5.0×1.7 | 29.8k/7.9k/2k | 2.7 | A | T1 | Fels/Shore | Kleiner Chalk-Schutt; ideal für Cliffbasen. |
| `scree_pile_c` | 4.0×4.0×2.3 | 29.8k/7.9k/1.9k | 2.8 | B | T3 | Fels/Shore | Sandsteinschutt; für Canyon/Dry-Regionen reservieren. |
| `shore_rocks_dry_a` | 3.4×3.3×1.8 | 29.8k/8k/2k | 2.5 | A | T1 | Fels/Shore | Sehr passende Dry-Shore-Gruppe; mit vorhandenen Wet Rocks kombinieren. |
| `shore_rocks_wet_b` | 3.6×4.0×0.7 | 30k/8k/2k | 2.4 | A | T1 | Fels/Shore | Wet-Shore-Variante; Roughness und Wasserlinie feinjustieren. |
| `skyship_fin_gold_a` | 2.5×1.4×5.0 | 29.9k/7.8k/2k | 1.8 | C | R | Kitbash/Reserve | Nur Bauteil, kein Standalone; für Luftschiff-Varianten in Blender montieren. |
| `skyship_gondola_a` | 8.0×3.0×3.7 | 28.8k/7.5k/1.9k | 2.7 | B | T3 | Sky/Floating | Gondel-Bauteil; mit hull/fin zu Varianten kombinieren. |
| `skyship_hull_a` | 42.0×20.4×20.4 | 29.6k/8.9k/2.5k | 6.0 | B | T3 | Sky/Floating | Hull-Bauteil; wertvoll für 0-Credit-Schiffsvarianten, aber nicht standalone. |
| `snag_dead_a` | 2.9×2.9×8.1 | 29.2k/7.7k/1.8k | 2.7 | A | T1 | Holz/Vegetation | Totholz mit klarer Silhouette; Rindenatlas und LOD3 nötig. |
| `snag_dead_b` | 2.7×4.0×7.1 | 27.7k/7.5k/1.9k | 2.6 | B | T1 | Holz/Vegetation | Zweite Snag-Variante; Silhouette und Fußverankerung prüfen. |
| `snag_dead_c` | 1.8×2.3×4.1 | 19k/5.7k/1.4k | 2.5 | A | T1 | Holz/Vegetation | Kleine Snag; geringste LOD0-Dichte, guter Budget-Kandidat. |
| `stair_fragment_a` | 1.4×3.0×1.8 | 27k/6.5k/1.5k | 2.4 | B | T1 | Ruine/Architektur | Nutzbar, aber Form/Orientierung in Blender korrigieren. |
| `stair_fragment_b` | 4.5×1.8×3.0 | 30k/8k/2k | 2.3 | A | T1 | Ruine/Architektur | Klare Treppenruine; gute Shore-/Ruinenergänzung. |
| `stump_roots_a_t2` | 1.5×1.4×1.5 | 29.4k/5.7k/1.2k | 2.6 | A | T1 | Holz/Vegetation | Trellis-Variante zu vorhandenem stump_roots_a; Vergleich im Vegetationsbatch. |
| `stump_roots_b` | 1.4×1.3×1.3 | 29.6k/5.8k/1.3k | 2.5 | A | T0 | Holz/Vegetation | Kleiner Vegetationspilot; Blender-Import bereits erfolgreich validiert. |
| `stump_roots_c` | 2.0×2.0×1.8 | 22.8k/5.7k/1.4k | 2.5 | A | T1 | Holz/Vegetation | Weitere Stumpfvariante; Burial und Rindengrading. |
| `temple_ridge_a` | 24.0×24.0×13.5 | 31.2k/9.2k/2.5k | 8.4 | A | T3 | Ruine/Architektur | Sehr starke kreisförmige Tempelruine; M2-Hero-Landmarke. |
| `trunk_acacia_c` | 10.0×6.8×9.6 | 28.9k/8.7k/2.4k | 8.2 | A | T1 | Holz/Vegetation | Acacia-Variante; Krone über bestehendes Canopy-System ergänzen. |
| `trunk_acacia_d` | 7.4×4.3×7.1 | 26.9k/8.2k/2.2k | 8.6 | A | T1 | Holz/Vegetation | Acacia-Variante; Krone über bestehendes Canopy-System ergänzen. |
| `trunk_baobab_b` | 9.0×8.7×13.1 | 29.5k/8.8k/2.4k | 8.3 | A | T1 | Holz/Vegetation | Baobab-Variante; massive Silhouette gut, Krone/Canopy separat. |
| `trunk_broadleaf_a` | 12.8×13.2×12.1 | 28.6k/8.6k/2.4k | 8.7 | A | T0 | Holz/Vegetation | Baum-Pilot; Endpunkte für bestehendes Canopy-System markieren. |
| `trunk_broadleaf_b` | 10.2×5.9×11.1 | 28.6k/8k/2.5k | 8.2 | B | T1 | Holz/Vegetation | Variante mit sparserem Astwerk; nur nach Canopy-Test verwenden. |
| `trunk_broadleaf_c` | 10.0×5.3×13.1 | 29.4k/8.3k/2.4k | 8.3 | B | T1 | Holz/Vegetation | Sehr sparsame Krone/Aststruktur; als seltene Silhouette. |
| `trunk_broadleaf_d` | 10.0×7.8×14.1 | 27.7k/9k/2.5k | 7.5 | A | T1 | Holz/Vegetation | Breitester Broadleaf; ersetzt geplanten Meshy-/Extern-Baum-Workflow, wenn Canopy passt. |
| `waterfall_pool_rocks_a` | 5.6×6.0×2.9 | 30k/8k/2k | 2.0 | A | T1 | Fels/Shore | Sehr passende Pool-Felsen; mit gate_waterfall_a und Shore kombinieren. |

## 7. Provenienz und Projektintegration

- Für jedes übernommene Asset wird im Asset-Ordner eine `trellis.json` (oder später eine verallgemeinerte `source.json`) angelegt. Mindestfelder: `source_type: "trellis2"`, `source_glb_sha256`, `source_png_sha256`, `catalog_version`, `reference_png_path`, `trellis_priority`, `trellis_batch`, `meshy_credits_avoided`, `meshy_exception` (false oder Begründung), `conversion` mit den beiden `gltf-transform`-Schritten und `lod_rebudget`.
- `asset.json` bleibt die Gate-Wahrheit. Trellis-Metadaten ersetzen nicht Review-Status, Dimensionen, Materialklasse oder Export-Hashes.
- Die externe Rohbibliothek bleibt außerhalb von Git. Exportierte GLBs gehen wie bisher über Git LFS; deshalb werden nicht alle 96 gleichzeitig exportiert. T0/T1 zuerst, dann anhand von Streaming-/LFS-Budget entscheiden.
- Die 15 byteidentischen Duplikate werden nicht erneut durch die Pipeline geschickt. Sie können als Hash-/Format-Kontrollgruppe dienen, sind aber produktiv irrelevant.

## 8. Akzeptanzkriterien

Ein Trellis-Asset gilt erst dann als nutzbar, wenn alle Punkte erfüllt sind:

1. Import aus konvertierter GLB erfolgreich, sauberer `.blend`-Stand vorhanden.
2. Keine per-LOD-duplizierten Texturen im finalen Export; Texturbudget dokumentiert.
3. LOD0/1/2 innerhalb des Familienbudgets; Vegetation/ferne Sky-Assets haben LOD3 oder dokumentierten Verzicht.
4. Pivot, Maßstab, Orientierung und Boden-/Floating-Integration korrekt.
5. Materialfarbe passt zur Violet-Reach-Palette; kein ungewolltes metallic/glänzendes Plastik, keine übermäßige Bloom-/Emission.
6. Render-Sheet und unabhängiges Review bestehen das bestehende Qualitätsgate.
7. In-Game-/Explorer-Test zeigt keine auffälligen Streaming-, Draw-Call- oder Frame-Time-Regressionen.

## 9. Offene Entscheidungen vor T1

- Ob der Dateiname `trellis.json` oder sofort eine generalisierte `source.json` verwendet wird; technisch ist `source.json` langfristig sauberer, aber `trellis.json` ist für diese Lieferung eindeutiger.
- Ob Ruinen und Holz sofort auf Familienatlanten rebaken oder im Pilot zunächst pro Asset dedupliziert werden. Empfehlung: Pilot pro Asset, parallel Atlas-Machbarkeit messen.
- Ob `energy_core_b` nach Materialbearbeitung ausreicht; falls nicht, ist dies die wahrscheinlichste einzelne Meshy-Ausnahme.
- Ob `floating_island_a` mit bestehenden Terrain-/Graswerkzeugen oder als reine Sky-Deko ohne begehbare Oberfläche eingesetzt wird.
