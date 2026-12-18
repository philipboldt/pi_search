# Agent-Report — Schritt V4: Extension typisieren + Kompat-Re-Exports auflösen

**Gate:** `npm run typecheck` (beide Projekte) ✅ · `npm run lint` ✅ ·
`npm test` 115/115 ✅ · `npm run test:offline` ✅ · `npm run check` EXIT=0 ✅
· tsx-Dry-Import der Extension ✅ (`dry-import ok: function`). Nicht committet.

## 1. devDependencies (package.json + npm install)

| Paket | Version | Quelle |
|---|---|---|
| `@earendil-works/pi-coding-agent` | `^1.10.0` (1.10.0) | globale Pi-Installation |
| `@earendil-works/pi-ai` | `^1.10.0` (1.10.0) | Pi-dep (JsonValue-Typimport) |
| `@earendil-works/pi-tui` | `^1.10.0` (1.10.0) | Pi-dep (Text-Component) |
| `@earendil-works/pi-agent-core` | `^1.10.0` (1.10.0) | Pi-dep — **zusätzlich übernommen:** `AgentToolResult.structuredContent?: JsonValue` kommt aus pi-agent-core (pi-coding-agent re-exportiert den Typ nur); die Extension-Datei wird gegen dieses Paket typgeprüft. |
| `typebox` | `^1.3.27` (1.3.27) | Pi-dep |

`npm install` läuft durch; package-lock aktualisiert.

## 2. tsconfig.extension.json-Lösung

- unverändert: `extends ./tsconfig.json`, `include: [".pi/**/*.ts", "src/**/*.ts"]`,
  `exclude: ["node_modules"]` (`.pi`-Exclude der Basis-Config wird damit
  wieder aufgehoben).
- ergänzt: explizites `"compilerOptions": { "types": ["node"] }`
  (Dokumentation/Explizitheit — erbt sonst schon aus der Basis).
- `moduleResolution: nodenext` erbt → löst die Pi-Package-`exports`-Maps
  (`types`-Felder) korrekt auf. `types`-Anpassung nötig/generisch genug.
- Script: `"typecheck": "tsc --noEmit && tsc --noEmit -p tsconfig.extension.json"`.

## 3. ESLint-Entscheidung (.pi/extensions-Block)

- **Befund:** der projectService sucht pro Datei nur das nächstliegende
  `tsconfig.json` (kein Per-File-Mapping; `defaultProject` gilt nur für
  Dateien OHNE Projekt) → `tsconfig.extension.json` wird nie gefunden
  („file not found in project").
- **Gewählt:** explizites `parserOptions.project: ["./tsconfig.extension.json"]`
  + `tsconfigRootDir` (programm-basiertes Type-Aware-Parsing statt
  projectService) + `recommendedTypeChecked` (statt syntaktischem
  recommended). Funktioniert — nachweislich: der Lauf fand den
  `require-await`-Befund im Extension-Handler (type-aware) und ist sauber.
- Kompromiss-Kommentar im Config-Kopf aktualisiert (inkl. Fallback-
  Option „syntaktisch bei Bruch").

## 4. Cast-Entscheidung (structuredContent, 2 Stellen)

- **Cast bleibt** (`as unknown as JsonValue`), je 1-Zeilen-Kommentar am
  Use-Case + Begründungsblock im Datei-Kopf:
  `AgentToolResult.structuredContent` ist `JsonValue` (pi-ai);
  `SearchResponse`/`SearchToolDetails` sind **Interfaces ohne
  Index-Signatur**, und Interfaces bekommen (anders als Type-Aliasse)
  keine implizite Index-Signatur → nicht direkt JsonValue-zuweisbar.
  Sauber vermeidbar wäre nur ein Parallelschema/dump — mehr Drift-Kosten
  als der Cast.

## 5. Extension-Aufteilung (.pi/extensions/)

- **NEU `schemas.ts` (121 Z.):** RESULT_ITEM_SCHEMA, PHASE_TIMING_SCHEMA,
  ENGINE_SECTION_SCHEMA, SEARCH_RESPONSE_SCHEMA + `parseGsearchArgs()`.
  Nur typebox + `import type` aus src/types.js (EngineId/TimeRange) —
  kein pi-coding-agent-Import. Schemas/Parser 1:1 (gleicher Code).
- **`google-search.ts` (475 → 383 Z.):** reine Verdrahtung —
  ExtensionAPI-Registrierung, beide Tool-Handler, renderCall/renderResult,
  /gsearch + /cache Commands. Importiert Schemas aus `./schemas.js`.
  Ein Verhaltens-Diff-Candidate gefunden und gegengeprüft: `session_start`-Handler
  verlor sein `async` (hatte kein await — type-aware-Lint require-await);
  semantisch identisch (Pi awaitet den Handler-Rückgabewert).

## 6. Kompat-Re-Exports → src/lifecycle.ts + Status-Umstellung

- **NEU `src/lifecycle.ts` (27 Z.):** `registerShutdownHooks()` (1:1 aus
  search.ts, Dünnschicht über state.ts) + Re-Export
  `waitForDeferredResolutions`/`getDeferredStats` aus `./deferred.js`.
- **`src/search.ts` (521 → 486 Z.):** raus: `registerShutdownHooks`,
  Deferred-Re-Export, `GOTO_DEFERRED_NOTE_RE`-Re-Export,
  `smoothCacheHitStatus`/`smoothCacheHitEngines`-Re-Export,
  Response-Form-`classifyStatus` (→ NEU `status.ts classifyStatusResponse`,
  1:1-Logik), `mapParsedResults`/`phase1CandidateHrefs`/`NUM_RESULTS_MAX`/
  `GOTO_PHASE1_CAP_MS`/`GotoResolution`-Re-Exports (→ tests importieren
  direkt aus goto.ts; Invariante erlaubt „Umstellen optional" — gemacht,
  da sonst der Re-Export-Block allein geblieben wäre).
- **engines.ts:** Eigen-Re-Export `classifyStatus`/`GOTO_DEFERRED_NOTE_RE`
  bleibt (Brief: orchestrateEngines nutzt classifyStatus intern;
  q2-Test importiert die Level-Form von dort weiter).

### Umgestellte Importstellen

| Datei | Änderung |
|---|---|
| `tools/bench-latency.ts` | `registerShutdownHooks` → `../src/lifecycle.js` |
| `tools/test-ddg-parallel.ts` | dito + `waitForDeferredResolutions` → lifecycle.js |
| `tools/validate-bundesliga.ts` | dito + `getDeferredStats` → lifecycle.js |
| `test/live.ts` | dito (alle drei) → lifecycle.js |
| `test/q2-deferred-honesty.test.ts` | `classifyStatusResponse`/`smoothStatus`/`smoothEngines` → `../src/status.js`; `GOTO_PHASE1_CAP_MS`/`phase1CandidateHrefs` → `../src/goto.js`; Regex/Level-Form bleiben via engines.js |
| `test/search-quality.test.ts` | `mapParsedResults`/`NUM_RESULTS_MAX` → `../src/goto.js` |
| `test/query-filters.test.ts` | `parseGsearchArgs` → `../.pi/extensions/schemas.js` |
| `test/state.test.ts` | **unverändert** — importiert `registerShutdownHooks` bereits direkt aus `../src/state.js` (nicht search.ts) |

Kommentar-Drift-Fixes: `src/deferred.ts` (Re-Export-Vermerk),
`src/types.ts` (SearchStatus-Kopf), Test-Kopfblobs.

## 7. Invarianten-Check

- Tool-Schemas/Flagparser: identischer Code, nur Ort wechselt ✅
- `tools/install-extension.ts`: unberührt (Pfadeinstieg bleibt) ✅
- `test/state.test.ts`: direkt bei state.ts ✅
- Laufzeitsmoke: tsx-Dry-Import von google-search.ts ok (Pi-Ladepfad
  unverändert, kein teurer Browser-Lauf nötig) ✅

## Endstand

- `tsc --noEmit` ✅ · `tsc --noEmit -p tsconfig.extension.json` ✅
- `eslint .` ✅ (0 Errors)
- `tsx --test test/*.test.ts`: 115 tests, 115 pass, 0 fail
- `npm run test:offline` ✅ (Bosch-News-Smoke, AI-Overview-Flag wie üblich)
- `npm run check`: EXIT=0
