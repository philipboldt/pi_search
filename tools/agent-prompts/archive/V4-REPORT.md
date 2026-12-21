# Agent Report — Step V4: type the extension + dissolve compat re-exports

**Gate:** `npm run typecheck` (both projects) ✅ · `npm run lint` ✅ ·
`npm test` 115/115 ✅ · `npm run test:offline` ✅ · `npm run check` EXIT=0 ✅
· tsx dry-import of the extension ✅ (`dry-import ok: function`). Not committed.

## 1. devDependencies (package.json + npm install)

| Package | Version | Source |
|---|---|---|
| `@earendil-works/pi-coding-agent` | `^1.10.0` (1.10.0) | global Pi installation |
| `@earendil-works/pi-ai` | `^1.10.0` (1.10.0) | Pi dep (JsonValue type import) |
| `@earendil-works/pi-tui` | `^1.10.0` (1.10.0) | Pi dep (Text component) |
| `@earendil-works/pi-agent-core` | `^1.10.0` (1.10.0) | Pi dep — **additionally adopted:** `AgentToolResult.structuredContent?: JsonValue` comes from pi-agent-core (pi-coding-agent only re-exports the type); the extension file is type-checked against this package. |
| `typebox` | `^1.3.27` (1.3.27) | Pi dep |

`npm install` runs through; package-lock updated.

## 2. tsconfig.extension.json solution

- unchanged: `extends ./tsconfig.json`, `include: [".pi/**/*.ts", "src/**/*.ts"]`,
  `exclude: ["node_modules"]` (the base config's `.pi` exclude is thereby
  lifted again).
- added: explicit `"compilerOptions": { "types": ["node"] }`
  (documentation/explicitness — otherwise it already inherits from the base).
- `moduleResolution: nodenext` inherits → resolves the Pi package `exports` maps
  (`types` fields) correctly. `types` adjustment needed/generic enough.
- Script: `"typecheck": "tsc --noEmit && tsc --noEmit -p tsconfig.extension.json"`.

## 3. ESLint decision (.pi/extensions block)

- **Finding:** the projectService looks per file only for the nearest
  `tsconfig.json` (no per-file mapping; `defaultProject` applies only to
  files WITHOUT a project) → `tsconfig.extension.json` is never found
  ("file not found in project").
- **Chosen:** explicit `parserOptions.project: ["./tsconfig.extension.json"]`
  + `tsconfigRootDir` (program-based type-aware parsing instead of
  projectService) + `recommendedTypeChecked` (instead of syntactic
  recommended). Works — proven: the run found the
  `require-await` finding in the extension handler (type-aware) and is clean.
- Compromise comment in the config header updated (incl. fallback
  option "syntactic on breakage").

## 4. Cast decision (structuredContent, 2 sites)

- **Cast stays** (`as unknown as JsonValue`), 1-line comment each at
  the use site + rationale block in the file header:
  `AgentToolResult.structuredContent` is `JsonValue` (pi-ai);
  `SearchResponse`/`SearchToolDetails` are **interfaces without
  an index signature**, and interfaces get (unlike type aliases)
  no implicit index signature → not directly assignable to JsonValue.
  Cleanly avoidable would only be a parallel schema/dump — more drift cost
  than the cast.

## 5. Extension split (.pi/extensions/)

- **NEW `schemas.ts` (121 lines):** RESULT_ITEM_SCHEMA, PHASE_TIMING_SCHEMA,
  ENGINE_SECTION_SCHEMA, SEARCH_RESPONSE_SCHEMA + `parseGsearchArgs()`.
  Only typebox + `import type` from src/types.js (EngineId/TimeRange) —
  no pi-coding-agent import. Schemas/parser 1:1 (same code).
- **`google-search.ts` (475 → 383 lines):** pure wiring —
  ExtensionAPI registration, both tool handlers, renderCall/renderResult,
  /gsearch + /cache commands. Imports schemas from `./schemas.js`.
  One behavior-diff candidate found and counter-checked: the `session_start` handler
  lost its `async` (had no await — type-aware lint require-await);
  semantically identical (Pi awaits the handler return value).

## 6. Compat re-exports → src/lifecycle.ts + status switch-over

- **NEW `src/lifecycle.ts` (27 lines):** `registerShutdownHooks()` (1:1 from
  search.ts, thin layer over state.ts) + re-export
  `waitForDeferredResolutions`/`getDeferredStats` from `./deferred.js`.
- **`src/search.ts` (521 → 486 lines):** out: `registerShutdownHooks`,
  deferred re-export, `GOTO_DEFERRED_NOTE_RE` re-export,
  `smoothCacheHitStatus`/`smoothCacheHitEngines` re-export,
  response-shape `classifyStatus` (→ NEW `status.ts classifyStatusResponse`,
  1:1 logic), `mapParsedResults`/`phase1CandidateHrefs`/`NUM_RESULTS_MAX`/
  `GOTO_PHASE1_CAP_MS`/`GotoResolution` re-exports (→ tests import
  directly from goto.ts; the invariant allows "switching optional" — done,
  since otherwise the re-export block alone would have stayed).
- **engines.ts:** own re-export `classifyStatus`/`GOTO_DEFERRED_NOTE_RE`
  stays (brief: orchestrateEngines uses classifyStatus internally;
  the q2 test keeps importing the level shape from there).

### Switched import sites

| File | Change |
|---|---|
| `tools/bench-latency.ts` | `registerShutdownHooks` → `../src/lifecycle.js` |
| `tools/test-ddg-parallel.ts` | ditto + `waitForDeferredResolutions` → lifecycle.js |
| `tools/validate-bundesliga.ts` | ditto + `getDeferredStats` → lifecycle.js |
| `test/live.ts` | ditto (all three) → lifecycle.js |
| `test/q2-deferred-honesty.test.ts` | `classifyStatusResponse`/`smoothStatus`/`smoothEngines` → `../src/status.js`; `GOTO_PHASE1_CAP_MS`/`phase1CandidateHrefs` → `../src/goto.js`; regex/level shape stay via engines.js |
| `test/search-quality.test.ts` | `mapParsedResults`/`NUM_RESULTS_MAX` → `../src/goto.js` |
| `test/query-filters.test.ts` | `parseGsearchArgs` → `../.pi/extensions/schemas.js` |
| `test/state.test.ts` | **unchanged** — already imports `registerShutdownHooks` directly from `../src/state.js` (not search.ts) |

Comment drift fixes: `src/deferred.ts` (re-export note),
`src/types.ts` (SearchStatus header), test header blobs.

## 7. Invariant check

- Tool schemas/flag parser: identical code, only location changes ✅
- `tools/install-extension.ts`: untouched (path entry point stays) ✅
- `test/state.test.ts`: directly at state.ts ✅
- Runtime smoke: tsx dry-import of google-search.ts ok (Pi load path
  unchanged, no expensive browser run needed) ✅

## Final state

- `tsc --noEmit` ✅ · `tsc --noEmit -p tsconfig.extension.json` ✅
- `eslint .` ✅ (0 errors)
- `tsx --test test/*.test.ts`: 115 tests, 115 pass, 0 fail
- `npm run test:offline` ✅ (Bosch News smoke, AI-Overview flag as usual)
- `npm run check`: EXIT=0
