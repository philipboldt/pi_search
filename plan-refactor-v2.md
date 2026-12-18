# Plan: Refactoring v2 (Struktur nach R1–R7 / D1–D3 / Q1–Q3)

> **Status (V8-Abschluss, 2026-12-18): V1–V8 erledigt.** Branch
> `refactor/v2-status` = Abschluss-Smoke grün (Vollgate 130/130,
> Extension-Boot ohne Fehler, Live-Google „Volleyball" ok, DDG-Parität ok,
> Cache-Readback ok — Belege: `test-artifacts/v8-smoke/`). Branch bereit
> zum Merge nach `main` (Orchestrator mergt nach Log-Sichtung).

**Stand:** 2026-12-18 (V8). Alle Gates grün: lint ✅, typecheck ✅ (beide
Projects), 130/130 Tests ✅, `test:offline` ✅, Live-Smoke ✅.
Vorheriger Plan: `plan-refactoring.md` (R1–R7, erledigt). Dieser Plan ist die
Folge-Arbeit: die D-Q-Features haben wieder Struktur-Schulden hinterlassen.

**Methodik wie gehabt:** ein Agent pro Schritt (`tools/agent-prompts/S<n>.md`
via `tools/run-agent.sh`), Gate `npm run check` nach jedem Schritt, Commit vom
Orchestrator. Öffentliche API (`googleSearch()`, `SearchResponse`, Tool-
Verhalten) bleibt durchgehend unverändert — bis S4 bewusst (da: Re-Exports).

---

## Ist-Analyse (Belege)

1. **Q2-Status-Semantik ist dreifach kodiert:**
   `GOTO_DEFERRED_NOTE_RE`/`classifyStatus()` in `src/engines.ts:116-122`,
   `DEFERRED_INFO_NOTE_RE`/`statusLevelFromNotes()` in `src/persist.ts:240-249`
   (Kommentar: „Spiegelt classifyStatus()") und `smoothCacheHitStatus/
   smoothCacheHitEngines` + `classifyStatus`-Wrapper in `src/search.ts:53-110`.
   Drei Kopien derselben Regel + derselben Regex.
2. **search.ts ist wieder angewachsen (701 Zeilen)** — nach R3-Ziel <300.
   Enthält heute zusätzlich: Cache-Hit-Glättung (3 Funktionen), Q2-Phase-1-
   Scope-Logik, `mapParsedResults`, `assembleResults`-Note-Rechnung, 4
   Kompatibilitäts-Re-Exports (`registerShutdownHooks`,
   `waitForDeferredResolutions`, `getDeferredStats`, `GOTO_DEFERRED_NOTE_RE`)
   plus `NUM_RESULTS_MAX`/`GOTO_PHASE1_CAP_MS` für Konstanten-Tests.
3. **`.pi/extensions/google-search.ts` (475 Zeilen) ist totalsemblich:**
   liegt außerhalb des tsconfig-Programms (eslint: nur syntaktisches
   `recommended`; `tsconfig.extension.json` existiert, wird aber von KEINEM
   Script/Config referenziert). `typebox`/`type` ist nicht mal in
   package.json — nur via Pi's node_modulesauflösung. Schema, `/gsearch`-
   Flagparser und Render-Logik sind dorthandgeschrieben; `structuredContent`
   geht durch 2× `as unknown as JsonValue`.
4. **Duplikate im Browser-Rand:** `src/broker.ts` hat eigenes `sleep()`
   (216), `src/duckduckgo.ts` hat eigenes `raceAbort()` + step/aborted-
   Muster (118-233), `src/resolveGoto.ts` hat eigenes `sleep()` (371) +
   `mapLimit()` (350). `src/browser.ts:15` re-exportiert `brokerWasCold`
   aus `state.ts` (Indirektionsschicht).
5. **Zwei DOM-Evaluate-Kernel-Pfade** mit unterschiedlichen Konventionen:
   `parser.ts` scrubbt tsx-`__name`-Helper (Regex am String), `parserDom.ts`
   scrubbt zusätzlich selbst (`stripTranspilerNameHelpers`), `ddgDom.ts`
   verlässt sich auf saubere Serialisierung. `evaluateDom.d.ts` ist eine
   manuelle Ambient-Brücke, weil `lib` nur ES2024 ist.
6. **Doku-Drift:** Root hat `README.md` (22 KB) + `project.md` (43 KB) +
   `next.md` + 6 `plan-*.md`; `next.md` referenziert `parserDom.js` (seit R4
   `.ts`), `plan.md` (existiert nicht mehr) und veraltete Branch-Stände.
   `tools/agent-prompts/` hat 36Briefs erledigter Pläne (S/D/L/H/Q/R).
7. **Kleinigkeiten:** `browser.ts` exports `withBrowserLock` nur noch für
   `aiSearch.ts` (Rest ist Page-pro-Suche); `GOTO_NOTE_RE` (persist) und
   `DEFERRED_INFO_NOTE_RE` (persist) + `GOTO_DEFERRED_NOTE_RE` (engines)
   sind sich überlappende Regex-Familien; `tools/validate-bundesliga.ts`
   (347 Zeilen) und `tools/bench-latency.ts` (238) importieren beide
   Kompatibilitäts-Re-Exports aus search.ts.

---

## Ziel-Architektur (Soll)

```
src/
  status.ts      NEU (S1): SSOT der Status-Semantik —
                 GOTO_DEFERRED_NOTE_RE, classifyStatus(),
                 smoothStatus()/smoothEngines(), Note-Builder
                 (deferredNote(n), unresolvedGotoNote(n), droppedNote(n),
                 canaryDriftNote(engine), deadlineCutNote(phase))
  engines.ts     classifyStatus + Regex → status.ts (Re-Export oder Move)
  persist.ts     statusLevelFromNotes + eigene Regex → status.ts
  search.ts      < 450 Zeilen: Orchestrator + Engine-Runner; Kompat-
                 Re-Exports wandern zu src/lifecycle.ts (S4)
  lifecycle.ts   NEU (S4): registerShutdownHooks/
                 waitForDeferredResolutions/getDeferredStats — Import-
                 quelle für tools/* + test/*; search.ts verweist dorthin
  browser.ts     brokerWasCold-Re-Export raus (Direktimport aus state.ts)
  runtime.ts     NEU (S5): sleep(), raceAbort(), abortedError(), step()-
                 Factory (onProgress+signal) — browser-/playwright-frei
  domKernel.ts   NEU (S6): __name-Scrub einmal dort (parser.ts +
                 parserDom.ts-convention), evaluateDom.d.ts-Brücke
                 dokumentiert oder durch lib.dom-Aliasse im Kernel-Scope
                 ersetzt (Agent wählt, kein lib-Split)
.pi/extensions/
  google-search.ts   dünne Schicht: Pi-API-Verdrahtung + renderCall/
                     renderResult
  schemas.ts         NEU (S4): TypeBox-Schemas + /gsearch-Flagparser,
                     aus types.ts abgeleitet (Dokumentation der Parität)
tsconfig.extension.json   in `npm run typecheck` verdrahtet:
                          tsc --noEmit -p tsconfig.json -p tsconfig.extension.json
                         (bzw. tsc --build mit zwei Projekt-Referenzen)
eslint               .pi/extensions: projectService-fähig machen, sobald
                     im Extension-Programm (S4-Gate)
Doku (S7)          next.md + 5 plan-*.md → docs/archive/, README/
                   project.md-Querverweise korrigieren, agent-prompts/
                   archivieren (tools/agent-prompts/archive/)
```

**Invarianten (jeder Schritt):**
- Öffentliche API + `SearchResponse`-JSON-Form unverändert (Cache-Snapshots
  bleiben lesbar — keine Feld-Änderung, nur Code-Umzug).
- parserDom/ddgDom bleiben page.evaluate-serialisierbar (erasable Syntax).
- `npm run check` (+ ab S4: Extension-Typecheck) grün NACH jedem Schritt.
- Ein Live-Smoke (`npm run test:live "Volleyball"`) nur am Ende (S8) oder
  nach S4/S6 — nicht pro Schritt (Google-Verbrauch).

---

## Schritt S1 — Status-Semantik zentral (`src/status.ts`)

**Aufwand: klein · Risiko: niedrig · Testbar: unit (browserfrei)**

- NEU `src/status.ts`:
  - `GOTO_DEFERRED_NOTE_RE` (eine Quelle; engines.ts re-exportiert oder
    Import umstellen),
  - `classifyStatus(notes)` (Logik wandert von engines.ts),
  - `smoothStatus(status)` / `smoothEngines(engines)` (aus search.ts),
  - Note-Builder-Funktionen für die in search.ts/duckduckgo.ts verstreuten
    String-Templates (deferred/unresolved/dropped/canary-drift/deadline-cut)
    — die Regex-Familie hat genau diese Erzeuger.
- `engines.ts` importiert `classifyStatus` aus status.ts (Re-Export aus
  engines.ts bleibt, solange Tests/importieren — oder Tests umstellen).
- `persist.ts`: `statusLevelFromNotes` + `DEFERRED_INFO_NOTE_RE` +
  `GOTO_NOTE_RE`-Verwendung auf status.ts umstellen.
- `search.ts`: `classifyStatus/smoothCacheHitStatus/smoothCacheHitEngines`
  → status.ts (search.ts hält die Response-Form, aber nutzt die SSOT).
- Tests: `test/status.test.ts` — Regex-Matching (Singular/Plural),
  deferred-only → "ok", gemischte Notes → "degraded", Glättung von
  top-level + Sektionen, unbekannte Notes durchgehen.
- Gate: `npm run check` + Commit.

## Schritt S2 — search.ts: Note-Rechnung + Cache-Hit herausziehen

**Aufwand: mittel · Risiko: niedrig**

- `assembleResults()`-Note-Block (cutPhase/gotoFailed/deferred/dropped/
  canary/0-Treffer) → `src/status.ts`-Nutzer bzw. eigene Funktion
  `buildRunNotes(...)` in einem browserfreien Modul (Tests ohne Browser).
- Cache-Hit-Pfad aus `googleSearch()` → eigene Funktion
  `cacheHitResponse(cached, numResults, tracker)` (in search.ts oder
  persist-seitig — Agent prüft Import-Richtung persist↔status).
- Ziel: `googleSearch()` liest sich wie die Doku im Kopf (cache → connect →
  warmup → orchestrate → snapshot), < 550 Zeilen gesamt.
- Tests: buildRunNotes-Tabellenfall (jede Note einzeln + Kombis), Cache-
  Hit-Slice/Glättung (bestehende q2-deferred-honesty-Tests laufen weiter).
- Gate: `npm run check` + Commit.

## Schritt S3 — `mapParsedResults` + Goto-Phase-1 nach `goto.ts`

**Aufwand: mittel · Risiko: niedrig**

- NEU `src/goto.ts` (oder Umbenennung eines Unterbringungs-Kandidaten):
  `mapParsedResults()` (Q1, aus search.ts), `phase1CandidateHrefs()` (Q2),
  `GOTO_PHASE1_CAP_MS`, `NUM_RESULTS_MAX` und die gotoPhase-Orchestrierung
  aus `search.ts` (Suche nach Phase-1-Scope + abortedGotoPending-
  Zusammenführung ist eigenständiges Fachwissen, kein Orchestrierungs-Flow).
- `search.ts` ruft `resolveGotoPhase(run, parsed)` auf.
- Tests: `test/search-quality.test.ts` + `q2-deferred-honesty.test.ts`
  importieren von goto.ts (Re-Export aus search.ts optional ein Schritt
  lang, dann raus).
- Gate: `npm run check` + Commit.

## Schritt S4 — Extension typisieren + Kompat-Re-Exports auflösen

**Aufwand: mittel-groß · Risiko: mittel (einziger Schritt mit Extension-
LaufzeitBezug — Pi muss die Extension weiter laden; kein Copying, Pfad-
Installation bleibt)**

- `tools/install-extension.ts` bleibt wie-is (Pfadeinstieg, kein Drift).
- NEU `.pi/extensions/schemas.ts`: TypeBox-Schemas + `parseGsearchArgs()`
  (Flagparser) aus google-search.ts heraus; google-search.ts wird
  Verdrahtungs-Schicht (Tools/Commands/Renderer).
- Typecheck-Lücke schließen: `tsconfig.extension.json` aktiv verdrahten —
  `typecheck`-Script läuft beide Projekte
  (`tsc --noEmit && tsc --noEmit -p tsconfig.extension.json`).
  `typebox` + Pi-Pakete als devDependencies in package.json (jetzt implizit
  über Pi's node_modules — fragile Auflösung).
- ESLint: `.pi/extensions`-Block auf projectService-Fähigkeit heben, sobald
  das Programm steht (dann verschwindet der „file not found in project"-
  Kompromiss aus dem Config-Kommentar).
- Kompat-Re-Exports aus search.ts nach `src/lifecycle.ts`:
  `registerShutdownHooks`, `waitForDeferredResolutions`,
  `getDeferredStats`; Importstellen in `tools/*` (bench-latency,
  test-ddg-parallel, validate-bundesliga) und `test/live.ts`,
  `test/state.test.ts` umstellen. Re-Export in search.ts kann in diesem
  Schritt entfallen (Konsumanten sind alle im Repo).
- `browser.ts`-Re-Export `brokerWasCold` (Zeile 15) raus → Direktimport
  aus `state.ts` in search.ts/aiSearch.ts.
- Smoke: Pi-Start mit installierter Extension + ein Tool-Call
  (manuell oder `test:live`), damit die Extension-Pflicht-Ladephosen
  abgedeckt sind.
- Gate: `npm run check` (beide tsconfigs) + Commit.

## Schritt S5 — Browser-Rand-Duplikate (`src/runtime.ts`)

**Aufwand: klein · Risiko: niedrig**

- NEU `src/runtime.ts`: `sleep(ms, signal?)`, `raceAbort(promise, signal?)`,
  `abortedError()`/step-Factory (`makeStep(options)` → die in search.ts,
  aiSearch.ts, duckduckgo.ts dreifach existierende
  onProgress+signal-Prüfung).
- `broker.ts`/`resolveGoto.ts`-`sleep()` und `duckduckgo.ts`-`raceAbort()`
  darauf umgestellt; step-Closure in den drei Orchestrierungen vereinheitlicht.
- Tests: sleep-Abort, raceAbort-Abbruch, step-Abbruch (unit, browserfrei).
- Gate: `npm run check` + Commit.

## Schritt S6 — DOM-Evaluate-Kernel-Konventionen

**Aufwand: klein-mittel · Risiko: mittel (Serialisierung ist live-
sensible — zuerst `npm run test:offline`)**

- Agent entscheidet zwischen zwei Optionen (keine lib-Splittei ohne Grund):
  - **A (konservativ):** `__name`-Scrub einmal in `domKernel.ts`
    (parser.ts + parserDom.ts rufen denselben Helper auf;
    stripTranspilerNameHelpers-Dopplung weg), `evaluateDom.d.ts` bleibt,
    Kopf-Kommentar dokumentiert die Brücken-Verantwortung.
  - **B (schöner):** Kernel-Scope bekommt eigene schmale DOM-Typen wie
    parserDom.ts (elementLike/TextLike) — `evaluateDom.d.ts` fällt weg.
- `parserDom.ts`/`ddgDom.ts`: gemeinsame Konvention im Kopf-Kommentar
  (erasable-only, keine Module-Scope-Konstanten, ein Kernel-Export pro
  Engine), kein Refactor der Selektor-Logik (die ist Fachwissen).
- Gate: `npm run check` + `npm run test:offline` + Commit.

## Schritt S7 — Doku-Triage

**Aufwand: klein · Risiko: none**

- `next.md` + `plan.md`-Referenzen + `plan-refactoring.md`,
  `plan-latency.md`, `plan-headless.md`, `plan-ddg-parallel.md`,
  `plan-search-quality.md` → `docs/archive/` (Historie, Header-Vermerk
  „erledigt, archiviert"). `next.md` bleibt als lebende Datei (nur die
  offenen Punkte: R6-Pagination, R8-Fallback-Provider, CI-Kette,
  KI-Summary-Flakiness, A1-Cold-Start).
- Drift-Fixes: `parserDom.js` → `.ts`-Erwähnungen, `plan.md`-Tote
  Referenzen, README-Architekturbaum gegen den Ist-Stand prüfen
  (search.ts-Zeilenangabe, lifecycle.ts, status.ts).
- `tools/agent-prompts/` (36 Briefe) → `tools/agent-prompts/archive/`.
- Gate: `npm run check` + Commit.

## Abschluss (S8)

```
npm run check                    # finales Gate (inkl. Extension-Typecheck)
npm run test:offline             # Parser gegen Snapshots
npm run test:live Volleyball     # ECHTE Websuche: Treffer + AI-Summary
npm run test:live "Bosch News" engines+ddg   # Engine-Parität (manuell)
```
Erwartung: `status.level: "ok"`, deferred-Notes korrekt klassifiziert,
Cache-Hit glättet, Extension lädt in Pi, kein Re-Export mehr aus search.ts.

---

## Reihenfolge-Begründung

- **S1 zuerst:** dreifache Regex/Klassifizierung ist der akute Drift-
  Kandidat (Q2-Notes-Text wurde schon einmal in drei Dateien geschrieben).
- **S2–S3 vor S4:** Re-Export-Auflösung ist am saubersten, wenn search.ts
  vorher schon entschlackt ist.
- **S4 ist der größte** (einziger mit Extension-Runtime) — deshalb nach
  den reinen src-Schritten, isoliert rollbackbar.
- **S5–S7** sind beliebig verschiebbar/parallelisierbar.

## Nicht-Ziele (bewusst draußen)

- Selektor-/Parser-Logik-Refactor (Fachwissen, offline gedeckt) — nur S6.
- `search.ts`-Split in „Pipeline-Klassen" — die Phasen-Funktionen sind
  bereits benannt und klein; OO-Umbau wäre Kosmetik.
- Neue Features (R6-Pagination, R8-Provider-Interface) — das ist
  Funktions-Arbeit, siehe `next.md`-Backlog; S4 (schemas.ts) bereitet sie
  teilweise vor.
- CI-Kette bleibt offen (eigener Punkt in next.md).