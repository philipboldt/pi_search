> **Status: erledigt, archiviert (Schritt V7, 2026-12).** R1–R7 (tsconfig-Modernisierung, config.ts, search.ts-Split, parserDom.js→.ts, type-aware ESLint, state.ts)
>
# Plan: Refactoring nach modernen TypeScript-Regeln (2025/2026)

**Branch:** `refactor/ts-modernization` (ab `main` = `feat/headless-option` Stand 62e83ef)
**Methodik:** ein Agent pro Schritt (`bash tools/run-agent.sh R<n>`), danach
`npm run check` (lint + typecheck + test + test:offline), dann Commit.
**Abschluss:** Live-Test mit echter Websuche („Volleyball", `npm run test:live Volleyball`).

## Ausgangslage (Ist-Analyse)

- TS 5.9, `target ES2022`, `strict`, `nodenext`, `allowJs` (wegen `src/parserDom.js`),
  kein `verbatimModuleSyntax`/`erasableSyntaxOnly`/`noUncheckedIndexedAccess`.
- `src/search.ts` = 727 Zeilen (Orchestrator mit Deadline-Logik, Deferred-Registry,
  Shutdown-Hooks, Profiling, Cache, Extraktion in EINER Funktion gemischt).
- `src/parserDom.js` = 369 Zeilen Plain-JS (page.evaluate-Serialisierung), typisiert
  über Boundary-Casts (`as unknown as`) in `src/parser.ts`.
- Env-Zugriffe verstreut: `process.env` direkt in `paths.ts`, `broker.ts`, `stealth.ts`.
- ESLint = `typescript-eslint/recommended` (syntaktisch, **nicht** type-aware).
- Modul-State verstreut: `brokerWasCold()`, Deferred-Job-Registry, Shutdown-Hooks
  in `search.ts` (modulglobale `Set`/Flags, kein Reset für Tests).
- Tests: 25 grün (`node:test` via tsx), Lint & Typecheck clean.
- Node v26, tsx läuft → **Type-Stripping** verfügbar (Erasable-Syntax-Only machbar).

## Ziel-Architektur (Soll)

```
tsconfig:  target/lib ES2024, verbatimModuleSyntax, erasableSyntaxOnly,
           noUncheckedIndexedAccess, exactOptionalPropertyTypes, allowJs OFF
src/
  config.ts        NEU: typisierte, validierte Env-Konfiguration (GOOGLESEARCH_*)
  paths.ts         nur noch Pfad-Ableitungen aus config
  deadline.ts      NEU: DeadlineController (Rest-Budget, Phase-Caps, Status-Note)
  deferred.ts      NEU: Deferred-Job-Registry + Stats (aus search.ts)
  search.ts        Orchestrator < 300 Zeilen, öffentliche API unverändert
  parserDom.ts     JS →erasable TS (nur Typannotationen, keine Enums/Namespaces)
  parser.ts        direkte Typisierung, Boundary-Casts entfallen
  state.ts         NEU: Modul-State (brokerWasCold, Shutdown-Hooks) mit Test-Reset
eslint.config.js   type-aware (recommendedTypeChecked via projectService)
```

**Invarianten (jeder Schritt hält sie):**
- Öffentliche API `googleSearch()`, `SearchResponse`, Tool-Verhalten unverändert
  (außer R6: Additive Exports, kein Breaking Change für Tests/Tools).
- `npm run check` grün NACH jedem Schritt → Commit.
- parserDom bleibt page.evaluate-serialisierbar (nur erasable Syntax!).

---

## Schritt R1 — tsconfig modernisieren

**Agent:** `tools/agent-prompts/R1.md`
- `target`/`lib` → `ES2024`.
- Hinzufügen: `verbatimModuleSyntax: true`, `erasableSyntaxOnly: true`,
  `noUncheckedIndexedAccess: true`, `exactOptionalPropertyTypes: true`,
  `allowJs: false`, `checkJs: false` entfällt (allowJs aus).
- `parserDom.js` bleibt JS (Umbau ist R4) → für `tsc --noEmit` nötig, dass
  `parser.ts` es ohne allowJs aufrufen kann: `// @ts-expect-error`-Kommentar
  bzw. `resolveJsonModule`-Alternative; Agent wählt Minimal-Lösung
  (Deklaration im Import-Kommentar oder `.d.ts`-Nebendatei, die R4 ablöst).
- Alle Fallout-Fixes (Index-Access-Guards, `import type`, exakte Optionals
  wie `...(capped ? { capped: true } : {})`-Spreads prüfen).
- Gate: `npm run check` grün.

## Schritt R2 — typisierte Konfiguration (`src/config.ts`)

**Agent:** `tools/agent-prompts/R2.md`
- NEU `src/config.ts`: `GOOGLESEARCH_HOME`, `GOOGLESEARCH_PROFILE`,
  `GOOGLESEARCH_CDP_PORT`, `GOOGLESEARCH_HEADLESS` (+ weitere Vorkommen)
  zentral parsen: Trim, Fallbacks, Bereichs-Validierung (Port 1–65535),
  export als gefrorenes `config`-Objekt.
- `paths.ts`, `broker.ts`, `stealth.ts` refaktoriert auf `config.*`.
- Unit-Tests für config (Env-Override, Defaults, Port-Grenzen, Headless=0-Opt-out).
- Gate: `npm run check` grün.

## Schritt R3 — search.ts aufteilen

**Agent:** `tools/agent-prompts/R3.md`
- NEU `src/deadline.ts`: `createDeadline(deadlineMs)` → `remainingMs()`,
  `phaseCap(ms)`, `notePhase(name)`, `wasCut` — Deadline-/Budget-Logik
  heraus aus `googleSearch()`.
- NEU `src/deferred.ts`: Deferred-Job-Registry (`deferredJobs`,
  `trackDeferred`, `waitForDeferredResolutions`, `getDeferredStats`).
- `search.ts` = reiner Orchestrierungs-Flow mit benannten Schritten
  (cache → connect → navigate → wait → extract → resolve → snapshot);
  Zielgröße < 300 Zeilen, `googleSearch()`-Signatur & Verhalten identisch.
- Tests für deadline.ts (Budget-Überschreitung, Cap-Logik).
- Gate: `npm run check` grün.

## Schritt R4 — parserDom.js → parserDom.ts (erasable TS)

**Agent:** `tools/agent-prompts/R4.md`
- `src/parserDom.js` → `src/parserDom.ts`: JSDoc → TSDoc, Param-/Rückgabe-
  Typen als Annotationen, **ausschließlich erasable Syntax** (keine Enums,
  Namespaces, Parameter-Properties — `erasableSyntaxOnly` erzwingt das).
- `parser.ts`: direkte Importe, die drei `as unknown as`-Boundary-Casts
  entfallen; Interne Typen (`RawResult`, `ParseStats`, `ParsedSerp`) nach
  `types.ts` ziehen oder dort importieren (Agent entscheidet, kein Zyklus).
- `allowJs` ist seit R1 schon aus; R4-Stub-Deklaration aufräumen.
- DOM-Typen via `lib.dom` nur im parserDom-Scope (Agent prüft Konflikt mit
  Node-Typs — ggf. `@types/node`-Domian-Guard oder gezielte DOM-Typ-Aliase).
- `eslint.config.js`: JS-Block (`src/parserDom.js`) → TS-Block,
  Browser-Globals bleiben.
- Gate: `npm run check` grün (parser.test.ts deckt die Extraktion ab).

## Schritt R5 — type-aware ESLint

**Agent:** `tools/agent-prompts/R5.md`
- `eslint.config.js`: `projectService: true` (typescript-eslint v8),
  `recommendedTypeChecked` + `stylisticTypeChecked`(optional) für `src/`,
  Test/Tools-Override auf `recommended`.
- Fixes: `no-unnecessary-condition`, `no-floating-promises` (Broker-Spawn,
  Deferred-Jobs!), `strict-boolean-expressions` (nur falls überschaubar),
  `no-misused-promises` (Shutdown-Hooks, setTimeout).
- `no-explicit-any` in src wieder auf `error` (Warn stufte auf).
- Gate: `npm run check` grün.

## Schritt R6 — Modul-State konsolidieren (`src/state.ts`)

**Agent:** `tools/agent-prompts/R6.md`
- NEU `src/state.ts`: `brokerWasCold`-Flag, Shutdown-Hook-Registration
  (Idempotenz-Flag), Deferred-Registry-Anbindung — mit `__resetState()`
  für Tests.
- `browser.ts`/`search.ts`/`broker.ts` darauf umgestellt; `deferred.ts`
  (R3) bleibt Registry-Inhaber, state.ts nur Lifecycle/Flags.
- Tests für Reset-Semantik.
- Gate: `npm run check` grün.

## Schritt R7 — Polish & Dokumentation

**Agent:** `tools/agent-prompts/R7.md`
- Review-Pass: toteExports/Bordelinien (was exportiert wird, aber nur intern
  gebraucht → nicht exportieren), `satisfies` für Konfig-/Launch-Objekte,
  Exhaustiveness-Checks (`never`-Default) in Switches/Unionen.
- TSDoc-Abgleich mit dem finalen Stand (plan-*.md-Referenzen, veraltete
  Querverweise), README-Abschnitt „Projektstruktur" aktualisieren.
- `npm run check` + `npm run bench:latency`-Smoke (optional).
- Gate: `npm run check` grün.

## Abschluss-Test (kein Agent-Schritt)

```
bash tools/run-agent.sh …   # fertig
npm run check               # finales Gate
npm run test:live Volleyball   # ECHTE Websuche: Top-Treffer + AI-Summary
```
Erwartung: `status.level: "ok"`, Treffer mit `resolvedVia`, KI-Zusammenfassung
zu Volleyball vorhanden, Wall-Time plausibel, Deferred-Report druckt.

---

## Agent-Briefs

`tools/agent-prompts/R1.md` … `R7.md`, gestartet via `bash tools/run-agent.sh R<n>`
(Log: `test-artifacts/agent-R<n>.out.log`). Der Agent **editiert + prüft
selbst** (`npm run check`), committet aber nicht — Commit macht der
Orchestrator nach OWN-Check mit step-spezifischer Message.