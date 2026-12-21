# Plan: Refactoring v2 (Structure per R1–R7 / D1–D3 / Q1–Q3)

> **Status (completion, 2026-12-18): V1–V8 done, merged into `master`.**
> Branch `refactor/v2-status` merged via fast-forward (`53ab688`),
> closing smoke green (full gate 130/130, extension boot without errors,
> live Google „Volleyball" ok, DDG parity ok, cache readback ok — evidence:
> `test-artifacts/v8-smoke/`).

**Status:** 2026-12-18 (V8). All gates green: lint ✅, typecheck ✅ (both
projects), 130/130 tests ✅, `test:offline` ✅, live smoke ✅.
Previous plan: `docs/archive/plan-refactoring.md` (R1–R7, done). This plan is the
follow-up work: the D-Q features left structural debt behind again.

**Methodology as before:** one agent per step (`tools/agent-prompts/S<n>.md`
via `tools/run-agent.sh`), gate `npm run check` after each step, commit from
the orchestrator. Public API (`googleSearch()`, `SearchResponse`, tool
behavior) stays unchanged throughout — except deliberately at S4 (there:
re-exports).

---

## Current-state analysis (evidence)

1. **Q2 status semantics are coded three times:**
   `GOTO_DEFERRED_NOTE_RE`/`classifyStatus()` in `src/engines.ts:116-122`,
   `DEFERRED_INFO_NOTE_RE`/`statusLevelFromNotes()` in `src/persist.ts:240-249`
   (comment: „Spiegelt classifyStatus()") and `smoothCacheHitStatus/
   smoothCacheHitEngines` + `classifyStatus` wrapper in `src/search.ts:53-110`.
   Three copies of the same rule + the same regex.
2. **search.ts has grown again (701 lines)** — against the R3 target <300.
   It also contains today: cache-hit smoothing (3 functions), Q2 phase-1
   scope logic, `mapParsedResults`, `assembleResults` note computation, 4
   compatibility re-exports (`registerShutdownHooks`,
   `waitForDeferredResolutions`, `getDeferredStats`, `GOTO_DEFERRED_NOTE_RE`)
   plus `NUM_RESULTS_MAX`/`GOTO_PHASE1_CAP_MS` for constant tests.
3. **`.pi/extensions/pi-search.ts` (475 lines) is a total black box:**
   sits outside the tsconfig program (eslint: only syntactic
   `recommended`; `tsconfig.extension.json` exists but is referenced by NO
   script/config). `typebox`/`type` isn't even in package.json — only via
   Pi's node_modules resolution. Schema, `/psearch` flag parser, and render
   logic are hand-written; `structuredContent` goes through 2×
   `as unknown as JsonValue`.
4. **Duplicates at the browser boundary:** `src/broker.ts` has its own
   `sleep()` (216), `src/duckduckgo.ts` has its own `raceAbort()` + step/
   aborted pattern (118-233), `src/resolveGoto.ts` has its own `sleep()`
   (371) + `mapLimit()` (350). `src/browser.ts:15` re-exports
   `brokerWasCold` from `state.ts` (indirection layer).
5. **Two DOM-evaluate kernel paths** with different conventions:
   `parser.ts` scrubs the tsx `__name` helper (regex on the string),
   `parserDom.ts` additionally scrubs it itself (`stripTranspilerNameHelpers`),
   `ddgDom.ts` relies on clean serialization. `evaluateDom.d.ts` is a
   manual ambient bridge because `lib` is only ES2024.
6. **Doc drift:** the root has `README.md` (22 KB) + `project.md` (43 KB) +
   `next.md` + 6 `plan-*.md`; `next.md` references `parserDom.js` (`.ts`
   since R4), `plan.md` (no longer exists) and stale branch states.
   `tools/agent-prompts/` holds 36 briefs of completed plans (S/D/L/H/Q/R).
7. **Small stuff:** `browser.ts` exports `withBrowserLock` only for
   `aiSearch.ts` (the rest is page-per-search); `GOTO_NOTE_RE` (persist) and
   `DEFERRED_INFO_NOTE_RE` (persist) + `GOTO_DEFERRED_NOTE_RE` (engines)
   are overlapping regex families; `tools/validate-bundesliga.ts`
   (347 lines) and `tools/bench-latency.ts` (238) both import the
   compatibility re-exports from search.ts.

---

## Target architecture (should)

```
src/
  status.ts      NEW (S1): SSOT of the status semantics —
                 GOTO_DEFERRED_NOTE_RE, classifyStatus(),
                 smoothStatus()/smoothEngines(), note builders
                 (deferredNote(n), unresolvedGotoNote(n), droppedNote(n),
                 canaryDriftNote(engine), deadlineCutNote(phase))
  engines.ts     classifyStatus + regex → status.ts (re-export or move)
  persist.ts     statusLevelFromNotes + own regex → status.ts
  search.ts      < 450 lines: orchestrator + engine runner; compat-
                 re-exports move to src/lifecycle.ts (S4)
  lifecycle.ts   NEW (S4): registerShutdownHooks/
                 waitForDeferredResolutions/getDeferredStats — import
                 source for tools/* + test/*; search.ts points there
  browser.ts     brokerWasCold re-export out (direct import from state.ts)
  runtime.ts     NEW (S5): sleep(), raceAbort(), abortedError(), step()
                 factory (onProgress+signal) — browser/playwright-free
  domKernel.ts   NEW (S6): __name scrub once there (parser.ts +
                 parserDom.ts convention), evaluateDom.d.ts bridge
                 documented or replaced by lib.dom aliases in the kernel
                 scope (agent chooses, no lib split)
.pi/extensions/
  pi-search.ts   thin layer: Pi-API wiring + renderCall/
                     renderResult
  schemas.ts         NEW (S4): TypeBox schemas + /psearch flag parser,
                     derived from types.ts (documentation of the parity)
tsconfig.extension.json   wired into `npm run typecheck`:
                          tsc --noEmit -p tsconfig.json -p tsconfig.extension.json
                         (or tsc --build with two project references)
eslint               .pi/extensions: make projectService-capable, once
                     in the extension program (S4 gate)
docs (S7)            next.md + 5 plan-*.md → docs/archive/, fix README/
                     project.md cross-references, archive agent-prompts/
                     (tools/agent-prompts/archive/)
```

**Invariants (every step):**
- Public API + `SearchResponse` JSON shape unchanged (cache snapshots stay
  readable — no field change, only code moves).
- parserDom/ddgDom stay page.evaluate-serializable (erasable syntax).
- `npm run check` (+ from S4 on: extension typecheck) green AFTER each step.
- One live smoke (`npm run test:live "Volleyball"`) only at the end (S8) or
  after S4/S6 — not per step (Google consumption).

---

## Step S1 — Status semantics centralized (`src/status.ts`)

**Effort: small · Risk: low · Testable: unit (browser-free)**

- NEW `src/status.ts`:
  - `GOTO_DEFERRED_NOTE_RE` (single source; engines.ts re-exports or
    switches its import),
  - `classifyStatus(notes)` (logic moves from engines.ts),
  - `smoothStatus(status)` / `smoothEngines(engines)` (from search.ts),
  - note-builder functions for the string templates scattered across
    search.ts/duckduckgo.ts (deferred/unresolved/dropped/canary-drift/
    deadline-cut) — the regex family has exactly these producers.
- `engines.ts` imports `classifyStatus` from status.ts (re-export from
  engines.ts stays as long as tests/importers rely on it — or switch the
  tests).
- `persist.ts`: switch `statusLevelFromNotes` + `DEFERRED_INFO_NOTE_RE` +
  `GOTO_NOTE_RE` usage to status.ts.
- `search.ts`: `classifyStatus/smoothCacheHitStatus/smoothCacheHitEngines`
  → status.ts (search.ts keeps the response shape but uses the SSOT).
- Tests: `test/status.test.ts` — regex matching (singular/plural),
  deferred-only → "ok", mixed notes → "degraded", smoothing of top-level +
  sections, unknown notes pass through.
- Gate: `npm run check` + commit.

## Step S2 — search.ts: extract note computation + cache hit

**Effort: medium · Risk: low**

- `assembleResults()` note block (cutPhase/gotoFailed/deferred/dropped/
  canary/0-results) → `src/status.ts` consumer or its own function
  `buildRunNotes(...)` in a browser-free module (tests without browser).
- Cache-hit path out of `googleSearch()` → own function
  `cacheHitResponse(cached, numResults, tracker)` (in search.ts or on the
  persist side — agent checks the import direction persist↔status).
- Goal: `googleSearch()` reads like the documentation in your head
  (cache → connect → warmup → orchestrate → snapshot), < 550 lines total.
- Tests: buildRunNotes table cases (each note individually + combos),
  cache-hit slice/smoothing (the existing q2-deferred-honesty tests keep
  running).
- Gate: `npm run check` + commit.

## Step S3 — `mapParsedResults` + goto phase 1 into `goto.ts`

**Effort: medium · Risk: low**

- NEW `src/goto.ts` (or renaming one of the accommodation candidates):
  `mapParsedResults()` (Q1, from search.ts), `phase1CandidateHrefs()` (Q2),
  `GOTO_PHASE1_CAP_MS`, `NUM_RESULTS_MAX` and the gotoPhase orchestration
  from `search.ts` (searching for phase-1 scope + merging
  abortedGotoPending is self-contained domain knowledge, not an
  orchestration flow).
- `search.ts` calls `resolveGotoPhase(run, parsed)`.
- Tests: `test/search-quality.test.ts` + `q2-deferred-honesty.test.ts`
  import from goto.ts (re-export from search.ts optional for one step,
  then out).
- Gate: `npm run check` + commit.

## Step S4 — Type the extension + resolve the compat re-exports

**Effort: medium-large · Risk: medium (the only step with extension
runtime relevance — Pi must keep loading the extension; no copying, path
installation stays)**

- `tools/install-extension.ts` stays as-is (path-based install, no drift).
- NEW `.pi/extensions/schemas.ts`: TypeBox schemas + `parseGsearchArgs()`
  (flag parser) out of pi-search.ts; pi-search.ts becomes the wiring layer
  (tools/commands/renderer).
- Close the typecheck gap: wire `tsconfig.extension.json` in actively — the
  `typecheck` script runs both projects
  (`tsc --noEmit && tsc --noEmit -p tsconfig.extension.json`).
  `typebox` + Pi packages as devDependencies in package.json (currently
  implicit via Pi's node_modules — fragile resolution).
- ESLint: raise the `.pi/extensions` block to projectService capability,
  once the program exists (then the „file not found in project" compromise
  disappears from the config comment).
- Compat re-exports from search.ts into `src/lifecycle.ts`:
  `registerShutdownHooks`, `waitForDeferredResolutions`,
  `getDeferredStats`; switch the import sites in `tools/*` (bench-latency,
  test-ddg-parallel, validate-bundesliga) and `test/live.ts`,
  `test/state.test.ts`. The re-export in search.ts can go away in this
  step (all consumers are in the repo).
- `browser.ts` re-export `brokerWasCold` (line 15) out → direct import
  from `state.ts` in search.ts/aiSearch.ts.
- Smoke: Pi start with the installed extension + one tool call
  (manually or `test:live`), so the extension must-load path is covered.
- Gate: `npm run check` (both tsconfigs) + commit.

## Step S5 — Browser-boundary duplicates (`src/runtime.ts`)

**Effort: small · Risk: low**

- NEW `src/runtime.ts`: `sleep(ms, signal?)`, `raceAbort(promise, signal?)`,
  `abortedError()`/step factory (`makeStep(options)` → the onProgress+signal
  check that exists three times in search.ts, aiSearch.ts, duckduckgo.ts).
- Switch `broker.ts`/`resolveGoto.ts` `sleep()` and `duckduckgo.ts`
  `raceAbort()` to it; unify the step closure across the three
  orchestrations.
- Tests: sleep abort, raceAbort abort, step abort (unit, browser-free).
- Gate: `npm run check` + commit.

## Step S6 — DOM-evaluate kernel conventions

**Effort: small-medium · Risk: medium (serialization is live-
sensitive — run `npm run test:offline` first)**

- Agent decides between two options (no lib split without reason):
  - **A (conservative):** `__name` scrub once in `domKernel.ts`
    (parser.ts + parserDom.ts call the same helper; drop the
    stripTranspilerNameHelpers duplication), `evaluateDom.d.ts` stays,
    header comment documents the bridge responsibility.
  - **B (prettier):** kernel scope gets its own narrow DOM types like
    parserDom.ts (elementLike/TextLike) — `evaluateDom.d.ts` goes away.
- `parserDom.ts`/`ddgDom.ts`: shared convention in the header comment
  (erasable-only, no module-scope constants, one kernel export per
  engine), no refactor of the selector logic (that is domain knowledge).
- Gate: `npm run check` + `npm run test:offline` + commit.

## Step S7 — Doc triage

**Effort: small · Risk: none**

- `next.md` + `plan.md` references + `plan-refactoring.md`,
  `plan-latency.md`, `plan-headless.md`, `plan-ddg-parallel.md`,
  `plan-search-quality.md` → `docs/archive/` (history, header note
  „done, archived"). `next.md` stays as the living document (only the open
  items: R6 pagination, R8 fallback provider, CI chain, AI-summary
  flakiness, A1 cold start).
- Drift fixes: `parserDom.js` → `.ts` mentions, dead `plan.md` references,
  check the README architecture tree against the actual state
  (search.ts line count, lifecycle.ts, status.ts).
- `tools/agent-prompts/` (36 briefs) → `tools/agent-prompts/archive/`.
- Gate: `npm run check` + commit.

## Closing (S8)

```
npm run check                    # final gate (incl. extension typecheck)
npm run test:offline             # parser against snapshots
npm run test:live Volleyball     # REAL web search: results + AI summary
npm run test:live "Bosch News" engines+ddg   # engine parity (manual)
```
Expectation: `status.level: "ok"`, deferred notes classified correctly,
cache hit smooths, extension loads in Pi, no more re-export from search.ts.

---

## Ordering rationale

- **S1 first:** the triple regex/classification is the acute drift candidate
  (the Q2 note text was already written once in three files).
- **S2–S3 before S4:** resolving the re-exports is cleanest when search.ts
  has already been decluttered.
- **S4 is the largest** (the only one with extension runtime) — therefore
  after the pure src steps, isolated and rollbackable.
- **S5–S7** are arbitrarily shiftable/parallelizable.

## Non-goals (deliberately out)

- Selector/parser logic refactor (domain knowledge, covered offline) —
  only S6.
- `search.ts` split into „pipeline classes" — the phase functions are
  already named and small; an OO rebuild would be cosmetic.
- New features (R6 pagination, R8 provider interface) — that is feature
  work, see the `next.md` backlog; S4 (schemas.ts) partly prepares it.
- CI chain stays open (its own item in next.md).