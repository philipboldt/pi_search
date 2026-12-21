
# Report

## What I did
Read the project research (README.md, project.md §7.4/§11, next.md, src/search.ts, engines.ts, duckduckgo.ts, bing.ts, types.ts, status.ts, deadline.ts, persist.ts, navigate.ts, dedupe.ts, goto.ts, paths.ts, errors.ts, .pi/extensions/pi-search.ts + lib/schemas.ts, test/engines.test.ts, test/offline.ts, package.json) and evaluated the pi-webaio clone (`test-artifacts/pi-webaio`): engine-health cooldowns (`src/search.ts` lines 25–156: 2 failures → 10 min; Google threshold 6 / 1 min), pagination (`bin/google-cdp-broker.mjs` lines 399–408, 1655+: `?start=` stride 10, `GOOGLE_PAGE_BUDGET_FLOOR_MS = 2000`, `GOOGLE_PAGE_EXTRACT_BUDGET_MS = 3500`, page-2+-failure → degrade instead of discard), consensus score (`scoreAndRankResults`: engine-weight sum + `(nEngines−1)×2` consensus bonus, domain cap 2).

## Result: design document `docs/plan-r6-r8.md` (text)

### Part 1 — R8: SearchProvider + fallback + cooldowns + consensus

**Files (new):** `src/provider.ts` (interface + fallback plan, browser-free), `src/health.ts` (health store + persistence), `src/consensus.ts` (ranking), `src/urls.ts` (URL normalization, shared with R6).

**1.1 SearchProvider interface** (in `src/provider.ts`; rationale for a new module instead of engines.ts: engines.ts stays the merge rules of the parallel sections, provider.ts becomes the layer above it — provider selection/health/fallback; both browser-/playwright-free, stub-testable):

```ts
// src/provider.ts
import type { EngineRunner, EngineRunOutcome } from "./engines.js";

export interface SearchProvider {
  readonly id: EngineId;          // google | duckduckgo | bing
  readonly weight: number;        // ranking weight (google 10, bing 3, ddg 2)
  readonly run: EngineRunner;     // existing runner contract (registered in search.ts)
}

/** Result of the provider planning (before the runs). */
export interface ProviderPlan {
  /** Active providers (not in cooldown). */
  providers: Partial<Record<EngineId, SearchProvider>>;
  /** engines that were skipped due to cooldown (+ note text per engine). */
  skipped: { id: EngineId; note: string }[];
  /** Reference engine (referenceEngine() rule, engines.ts). */
  reference: EngineId;
}

export function planProviders(
  engines: EngineId[],
  runners: Partial<Record<EngineId, EngineRunner>>,
  health: EngineHealthStore,   // src/health.ts
  now?: () => number,          // injectable for tests (fake clock)
): ProviderPlan;
```

**Runner wrapping:** The existing runners (`googleEngineRun`/`ddgEngineRun`/`bingEngineRun` in search.ts) stay unchanged; search.ts builds `SearchProvider[]` from them (weight constant `PROVIDER_WEIGHTS: Record<EngineId, number> = { google: 10, bing: 3, duckduckgo: 2 }` — webaio pattern) and passes them to `planProviders()`; `orchestrateEngines()` keeps receiving `runners` (derived from the providers). No signature change to duckduckgo.ts/bing.ts.

**1.2 Engine-health cooldowns** (`src/health.ts`, webaio pattern `src/search.ts` lines 25–156):

```ts
export interface EngineHealthRecord {
  successes: number;
  consecutiveFailures: number;
  coolDownUntil?: number;        // epoch ms
  lastFailureAt?: number;
  lastFailureReason?: string;
}

export interface EngineHealthStore {
  get(id: EngineId): EngineHealthRecord | undefined;
  /** true = run it (cooldown expired → reset). */
  isAvailable(id: EngineId, now?: number): boolean;
  recordSuccess(id: EngineId, latencyMs: number): void;
  recordFailure(id: EngineId, reason: string): void;
  /** Tests only: empty the in-memory store + delete the persistence file. */
  reset(): void;
}

export function createEngineHealthStore(
  opts?: { now?: () => number; persistPath?: string },
): EngineHealthStore;
```

- **Thresholds:** generic `FAILURE_THRESHOLD = 2` → `COOLDOWN_MS = 10 min`; Google own laxer threshold `GOOGLE_FAILURE_THRESHOLD = 6` ("life-depends leniency"), same 10-min cooldown (webaio uses 1 min there — our Google run is expensive; tuning constants, documented in the plan).
- **What counts as a failure:** runner throws (CaptchaError/GoogleSearchError) OR partial result with 0 results / canary drift. Pure deferred notes do NOT count (Q2 semantics). Success (≥1 result, no run) sets `consecutiveFailures = 0` + `coolDownUntil = undefined`.
- **Persistence:** `.cache/engine-health.json` (`Record<EngineId, EngineHealthRecord>`, via `CACHE_DIR` from paths.ts). Lazy-load on the first `get()`, write-through on mutation (fire-and-forget, errors swallowed — like saveSnapshot). Rationale: Pi sessions start/end frequently; an in-memory-only store would lose the cooldowns on every restart. Reset semantics like `state.ts` (test reset deletes file + map).

**1.3 Auto-switch trigger + fallback chain** (in `src/provider.ts`, wired into search.ts after `orchestrateEngines()`):

```ts
/** Fallback trigger classification (status.ts or provider.ts). */
export type FallbackTrigger =
  | { trigger: false }
  | { trigger: true; reason: string };  // e.g. "captcha", "0 Treffer (degraded)", "error: <msg>"

export function classifyFallback(
  outcome: { err?: unknown; section?: EngineSearchSection },
): FallbackTrigger;
```

Rules:
1. **Reference throws** (`CaptchaError` → reason `"captcha"`; else `"error: <msg>"`) → trigger.
2. **Reference degraded** with a zero-hit/canary note (`/0 Treffer|Selector-Drift/` against section.status.notes) → trigger.
3. **Deadline-cut note only** → no trigger (no time for a fallback anyway).
4. **Budget gate:** `deadline.remainingMs() > 0`, otherwise no fallback.

Fallback flow in `googleSearch()` (search.ts): after `orchestrateEngines()`, on trigger → `fallbackOrder` = the configured non-reference engines (order: bing, duckduckgo — Bing before DDG, since it has the more stable wall story), which (a) haven't already run successfully (a section with results present → promote directly, no second run) and (b) are `isAvailable()` → sequential `provider.run()` within the remaining budget; the first run with ≥1 result becomes the reference (top-level results/aiSummary/status), the remaining sections are preserved; status notes: `"fallback: <ref> → <new> (<Grund>)"` + health records for everyone involved. Both fail → the previous run behavior (+ cooldown note). Cooldown skips before the run: note `"engine-health: <id> im Cooldown übersprungen"` on the reference section (degraded).

`SearchOptions.fallback?: boolean` (default **true** when google is configured — backwards compat: the previous behavior is "google throws = run"; the fallback turns that into a partial result; opt-out for pure comparison runs) — tool parameter `fallback` (bool) in schemas.ts/pi-search.ts.

**1.4 Consensus ranking** (`src/consensus.ts`):

```ts
/** URL normalization for dedupe (shared with R6 pagination). */
export function canonicalUrl(url: string): string | null;
// lower-case host, "www." off, trailing slash off, path+query stay; ""/unparseable → null

export interface ConsensusResult {
  url: string;
  title: string;
  snippet: string;
  foundIn: EngineId[];          // engines that returned this URL
  score: number;                // weightSum + (foundIn.length - 1) * 2
}

export function rankConsensus(
  sections: Partial<Record<EngineId, EngineSearchSection>>,
  limit: number,                // = numResults
): ConsensusResult[];
```

- Buckets per `canonicalUrl` (URL-less results `url: ""` stay separate, as in dedupe.ts), score = weight sum + consensus bonus `(n−1)×2` (webaio formula), stable tiebreak (first occurrence in engine order google > bing > ddg). Domain dedupe (max. 2/domain) runs AFTER the scoring as a reorder pass (`applyDomainDedupe` reused from dedupe.ts).
- **Application:** `SearchOptions.ranking?: "reference" | "consensus"` (default `"reference"` — backwards compatibility; `"consensus"` top-level = merged list, per-engine sections remain). `SearchResult` gets an optional `foundIn?: EngineId[]`; `SearchResponse.ranking?: "reference" | "consensus"`. Tool parameter `ranking` (s4) + `RESULT_ITEM_SCHEMA.foundIn` (schemas.ts).

### Part 2 — R6: pagination

**2.1 Tool/options parameter:** `SearchOptions.pages?: number` (1–3, default **1** = opt-in; tool parameter `pages` with description "?start=10 pagination for >10 results"). Deliberately no auto-upgrade at numResults>10 (deadline risk), instead a promptGuideline: "pages: 2 when numResults > 10".

**2.2 URL building** (`src/navigate.ts`): `buildSearchUrl(query, hl, filters, start?: number)` — `start > 0` → `params.set("start", String(start))` (stride 10: start ∈ {10, 20}; webaio `GOOGLE_PAGE_STRIDE = 10`). Pure function → unit-testable. `SearchFilters` stays unchanged.

**2.3 Merge + dedupe (browser-free core):**

```ts
// src/search.ts or a small helper in consensus.ts (canonicalUrl reuse)
export interface PageMergeResult {
  results: SearchResult[];        // merged, deduped, repositioned
  pages: { start: number; added: number; error?: string }[];
}
export function mergeSerpPages(
  page1: RawResult[], extraPages: RawResult[][], // raw parser results per page
  numResults: number,
): PageMergeResult;
```

URL dedupe across pages via `canonicalUrl` (Set), positions renumbered from 1, then the `mapParsedResults` path (domain dedupe → slice) unchanged.

**2.4 Flow in `googleEngineRun()`** (after `extractPhase`, before `gotoPhase`):
- Loop `start ∈ {10, 20, …}` while `pages > 1` and `results.length < numResults`:
  - **Budget rule (webaio):** `deadline.remainingMs() >= PAGE_BUDGET_FLOOR_MS (2_000)` otherwise break (page 2 only attempted when the remaining budget suffices).
  - `page.goto(buildSearchUrl(…, start))` on **the same page** (no second page needed — SERP of an identical query), extract cap `min(remainingMs, PAGE_EXTRACT_BUDGET_MS = 3_500)` (a sparse page can't burn the search).
  - Phase timings `paginate-2`/`paginate-3` + `deadline.notePhase()`; `step("Seite 2 laden…")`.
- **Failure semantics (webaio):** a page-1 error propagates as before; page-2+ errors (nav error, wall, empty page) → **degrade**: the merged page-1 results stay, status note `"pagination: Seite <n> fehlgeschlagen (<Grund>)"`, level via `classifyStatus`.
- **Parser dedupe:** URL dedupe against the page-1 set (2.3); sitelinks/duplicates within a page are already filtered by `mapParsedResults`.
- Cache/snapshot: no schema change (merged `results`); `phaseTimings` carries the paginate phases. DDG/Bing stay page-1-only (DDG `s=`/Bing `first=` parameters = explicitly out of scope).

### Part 3 — test plan

| Test file | Coverage |
|---|---|
| `test/pagination.test.ts` (new, headless unit) | `buildSearchUrl(…, 10/20)`; `mergeSerpPages`: dedupe across pages, reposition, page-2 error → degrade; budget rule (fake clock: remaining < 2000 → no attempt) |
| `test/provider.test.ts` (new) | `planProviders`: cooldown skip + note; `classifyFallback`: captchaError/degraded-zero-results/deadline-only/ok; fallback chain with stub runners (google throws → bing promote; both throw → run; bing section already present → promote without a second run) |
| `test/health.test.ts` (new) | threshold 2 vs. Google 6, cooldown reset after expiry (injected `now`), persistence roundtrip `.cache/engine-health.json` (real storage like the engines.test.ts cache roundtrip, slug deleted afterwards), `reset()` |
| `test/consensus.test.ts` (new) | `canonicalUrl` (www/trailing slash/query/empty), score = weightSum + (n−1)×2, foundIn aggregation, domain-cap reorder, tiebreak stability, single-engine passthrough |
| `test/fixtures/serp-page2.html` (new) | offline fixture: the `test/offline.ts` path (headless `setContent`) parses a real page-2 SERP against a `?start=10` snapshot (take the snapshot from `.cache/google/` after the first live pagination run; `test-artifacts/` if needed) |
| Existing | `test/engines.test.ts`/`status.test.ts`/`query-filters.test.ts`/`psearch-args.test.ts` must stay green unchanged (additive); `npm run check` (lint + 2× typecheck + test + test:offline) green at the end of every step s2–s4 |

**Order:** s2 = R6 (`urls.ts`/`canonicalUrl` → navigate.ts → search.ts loop → types/schemas/extension → tests) → s3 = R8a (`health.ts` → `provider.ts` → search.ts wiring → tests) → s4 = R8b (`consensus.ts` → ranking option + extension parameters `pages`/`ranking`/`fallback` + renderCall badges → tests).

### Open questions / notes for the orchestrator
1. **Write the file:** the role was read-only — `docs/plan-r6-r8.md` must be generated from this report (s2 step or orchestrator).
2. **`pages` default:** opt-in (1) chosen instead of auto at numResults>10 (deadline risk); alternative: auto-2 at numResults>10 with a budget gate.
3. **Health persistence:** `.cache/engine-health.json` across process restarts (proposal); in-memory-only would be cheaper but loses the cooldowns on every Pi restart.
4. **Google cooldown duration:** webaio uses 1 min at threshold 6; proposal here is 10 min at threshold 6 (our Google run is expensive) — tuning constant.
5. **DDG/Bing pagination** deliberately out of scope (only Google `?start=`).
6. **Fallback default:** `fallback: true` when google is configured — flips the previous hard run path into a partial result; whoever wants the hard run sets `fallback: false` (comparison runs/tests).

## Orchestrator decisions (2026-12-21)

1. **Plan file:** done (this file).
2. **`pages` default:** 1 (opt-in) — as planned; promptGuideline "pages: 2 when numResults > 10".
3. **Health persistence:** yes, `.cache/engine-health.json` (write-through, lazy-load).
4. **Google cooldown:** 10 min @ threshold 6 (tuning constants in `health.ts`).
5. **DDG/Bing pagination:** out of scope (only Google `?start=`).
6. **`fallback` default:** `true` when google is configured; `fallback: false` = the previous hard run path.

Order: s2 = R6 → s3 = R8a (health + provider + fallback) → s4 = R8b (consensus + extension parameters `pages`/`ranking`/`fallback`).
