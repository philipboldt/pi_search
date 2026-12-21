> **Status: done, archived (step V7, 2026-12).** R1–R7 (tsconfig modernization, config.ts, search.ts split, parserDom.js→.ts, type-aware ESLint, state.ts)
>
# Plan: Refactoring to modern TypeScript rules (2025/2026)

**Branch:** `refactor/ts-modernization` (off `main` = `feat/headless-option` at 62e83ef)
**Methodology:** one agent per step (`bash tools/run-agent.sh R<n>`), then
`npm run check` (lint + typecheck + test + test:offline), then commit.
**Final test:** live test with real web search ("Volleyball", `npm run test:live Volleyball`).

## Starting point (current-state analysis)

- TS 5.9, `target ES2022`, `strict`, `nodenext`, `allowJs` (because of `src/parserDom.js`),
  no `verbatimModuleSyntax`/`erasableSyntaxOnly`/`noUncheckedIndexedAccess`.
- `src/search.ts` = 727 lines (orchestrator with deadline logic, deferred registry,
  shutdown hooks, profiling, cache, extraction mixed in ONE function).
- `src/parserDom.js` = 369 lines of plain JS (page.evaluate serialization), typed
  via boundary casts (`as unknown as`) in `src/parser.ts`.
- Env accesses scattered: `process.env` directly in `paths.ts`, `broker.ts`, `stealth.ts`.
- ESLint = `typescript-eslint/recommended` (syntactic, **not** type-aware).
- Module state scattered: `brokerWasCold()`, deferred-job registry, shutdown hooks
  in `search.ts` (module-global `Set`s/flags, no reset for tests).
- Tests: 25 green (`node:test` via tsx), lint & typecheck clean.
- Node v26, tsx running → **type stripping** available (erasable-syntax-only feasible).

## Target architecture (desired state)

```
tsconfig:  target/lib ES2024, verbatimModuleSyntax, erasableSyntaxOnly,
           noUncheckedIndexedAccess, exactOptionalPropertyTypes, allowJs OFF
src/
  config.ts        NEW: typed, validated env configuration (GOOGLESEARCH_*)
  paths.ts         only path derivations from config
  deadline.ts      NEW: DeadlineController (remaining budget, phase caps, status note)
  deferred.ts      NEW: deferred-job registry + stats (from search.ts)
  search.ts        orchestrator < 300 lines, public API unchanged
  parserDom.ts     JS →erasable TS (type annotations only, no enums/namespaces)
  parser.ts        direct typing, boundary casts eliminated
  state.ts         NEW: module state (brokerWasCold, shutdown hooks) with test reset
eslint.config.js   type-aware (recommendedTypeChecked via projectService)
```

**Invariants (every step preserves them):**
- Public API `googleSearch()`, `SearchResponse`, tool behavior unchanged
  (except R6: additive exports, no breaking change for tests/tools).
- `npm run check` green AFTER every step → commit.
- parserDom stays page.evaluate-serializable (erasable syntax only!).

---

## Step R1 — modernize tsconfig

**Agent:** `tools/agent-prompts/R1.md`
- `target`/`lib` → `ES2024`.
- Add: `verbatimModuleSyntax: true`, `erasableSyntaxOnly: true`,
  `noUncheckedIndexedAccess: true`, `exactOptionalPropertyTypes: true`,
  `allowJs: false`, `checkJs: false` no longer needed (allowJs off).
- `parserDom.js` stays JS (conversion is R4) → for `tsc --noEmit` it must be
  possible for `parser.ts` to call it without allowJs: a `// @ts-expect-error`
  comment or the `resolveJsonModule` alternative; the agent picks the minimal
  solution (declaration in the import comment or a sidecar `.d.ts` file that R4 replaces).
- All fallout fixes (index-access guards, `import type`, exact optionals
  like `...(capped ? { capped: true } : {})`-spreads to be checked).
- Gate: `npm run check` green.

## Step R2 — typed configuration (`src/config.ts`)

**Agent:** `tools/agent-prompts/R2.md`
- NEW `src/config.ts`: `GOOGLESEARCH_HOME`, `GOOGLESEARCH_PROFILE`,
  `GOOGLESEARCH_CDP_PORT`, `GOOGLESEARCH_HEADLESS` (+ further occurrences)
  parsed centrally: trim, fallbacks, range validation (port 1–65535),
  export as a frozen `config` object.
- `paths.ts`, `broker.ts`, `stealth.ts` refactored onto `config.*`.
- Unit tests for config (env override, defaults, port boundaries, headless=0 opt-out).
- Gate: `npm run check` green.

## Step R3 — split search.ts

**Agent:** `tools/agent-prompts/R3.md`
- NEW `src/deadline.ts`: `createDeadline(deadlineMs)` → `remainingMs()`,
  `phaseCap(ms)`, `notePhase(name)`, `wasCut` — deadline/budget logic
  out of `googleSearch()`.
- NEW `src/deferred.ts`: deferred-job registry (`deferredJobs`,
  `trackDeferred`, `waitForDeferredResolutions`, `getDeferredStats`).
- `search.ts` = pure orchestration flow with named steps
  (cache → connect → navigate → wait → extract → resolve → snapshot);
  target size < 300 lines, `googleSearch()` signature & behavior identical.
- Tests for deadline.ts (budget overrun, cap logic).
- Gate: `npm run check` green.

## Step R4 — parserDom.js → parserDom.ts (erasable TS)

**Agent:** `tools/agent-prompts/R4.md`
- `src/parserDom.js` → `src/parserDom.ts`: JSDoc → TSDoc, param/return
  types as annotations, **exclusively erasable syntax** (no enums,
  namespaces, parameter properties — `erasableSyntaxOnly` enforces that).
- `parser.ts`: direct imports, the three `as unknown as` boundary casts
  go away; internal types (`RawResult`, `ParseStats`, `ParsedSerp`) moved to
  `types.ts` or imported from there (agent decides, no cycle).
- `allowJs` is already off since R1; clean up the R4 stub declaration.
- DOM types via `lib.dom` only in the parserDom scope (agent checks for
  conflicts with node types — if needed an `@types/node` domain guard or targeted DOM type aliases).
- `eslint.config.js`: JS block (`src/parserDom.js`) → TS block,
  browser globals stay.
- Gate: `npm run check` green (parser.test.ts covers the extraction).

## Step R5 — type-aware ESLint

**Agent:** `tools/agent-prompts/R5.md`
- `eslint.config.js`: `projectService: true` (typescript-eslint v8),
  `recommendedTypeChecked` + `stylisticTypeChecked` (optional) for `src/`,
  test/tools override on `recommended`.
- Fixes: `no-unnecessary-condition`, `no-floating-promises` (broker spawn,
  deferred jobs!), `strict-boolean-expressions` (only if manageable),
  `no-misused-promises` (shutdown hooks, setTimeout).
- `no-explicit-any` back to `error` in src (warn had downgraded it).
- Gate: `npm run check` green.

## Step R6 — consolidate module state (`src/state.ts`)

**Agent:** `tools/agent-prompts/R6.md`
- NEW `src/state.ts`: `brokerWasCold` flag, shutdown-hook registration
  (idempotency flag), deferred-registry wiring — with `__resetState()`
  for tests.
- `browser.ts`/`search.ts`/`broker.ts` switched over to it; `deferred.ts`
  (R3) stays the registry owner, state.ts only lifecycle/flags.
- Tests for reset semantics.
- Gate: `npm run check` green.

## Step R7 — polish & documentation

**Agent:** `tools/agent-prompts/R7.md`
- Review pass: dead exports/borderlines (what gets exported but is only used
  internally → don't export), `satisfies` for config/launch objects,
  exhaustiveness checks (`never` default) in switches/unions.
- TSDoc reconciliation with the final state (plan-*.md references, stale
  cross-references), update the README "Project structure" section.
- `npm run check` + `npm run bench:latency` smoke (optional).
- Gate: `npm run check` green.

## Final test (no agent step)

```
bash tools/run-agent.sh …   # done
npm run check               # final gate
npm run test:live Volleyball   # REAL web search: top results + AI summary
```
Expectation: `status.level: "ok"`, results with `resolvedVia`, AI summary
about Volleyball present, plausible wall time, deferred report printed.

---

## Agent briefs

`tools/agent-prompts/R1.md` … `R7.md`, started via `bash tools/run-agent.sh R<n>`
(log: `test-artifacts/agent-R<n>.out.log`). The agent **edits + checks
itself** (`npm run check`) but does not commit — the orchestrator commits
after the OWN check with a step-specific message.