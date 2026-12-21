# pi_search

Web search for [Pi](https://github.com/earendil-works/pi-coding-agent): Google search results
(top hits as a JSON structure) **plus** the summary from the Google AI search
(AI Overview) – steered via a **real Chrome** (default headless=new;
`GOOGLESEARCH_HEADLESS=0` switches to headed) with its own persistent profile.

**Status:** Pipeline runs end-to-end – broker daemon (warm Chrome) →
direct URL or warmup+typing (depending on the `stealth` mode) → consent modal →
SERP → parser → snapshot, **without captcha**. **Latency work done
(L1–L8):** warm **p50 4.2 s / p95 9.3 s** (target ≤ 10/15 s) and **18 parallel
searches in 32.2 s** (Bundesliga validation: 18/18). SERP snapshots
enable parser/DOM analysis entirely offline. **Headless work H1–H4
done:** headless mode hardened (`GOOGLESEARCH_HEADLESS=1` /`npm run broker -- --headless`) and validated (36/36 validator, 0 captcha,
fingerprint ≙ headed) — since R2 headless is the **default** (opt-out:
`GOOGLESEARCH_HEADLESS=0` → headed; see [`docs/headless-analysis.md`](docs/headless-analysis.md)).

**Workflow rules:** before every commit run `npm run lint`, `npm run typecheck` and
`npm test` (all must be green); validate DOM-/parser changes first
offline against a snapshot (`npm run test:offline`), only then
spend a live visit against Google.

## What it does

- **`pi_search`** – Googles a term and returns:
  - the best results (default: **10**, max. 10) as JSON with `title`, `url`, `snippet`
  - the **AI summary** (`aiSummary`) from the search page
  - optional **parallel engines**: `engines: ["google", "duckduckgo"]` runs
  DuckDuckGo additionally/in parallel (see section *Parallel engines*)
- **`pi_ai_search`** – asks only the Google AI summary (AI Overview) for a prompt
- **`/psearch <query> [+ddg] [+ddg-only]`** – shortcut command in Pi
  (`+ddg`/`+both` = google+duckduckgo in parallel, `+ddg-only` = DuckDuckGo only)
- **`/cache list | clear`** – view or reset the search cache

Both tools are available in Pi as custom tools and can be invoked
autonomously by the agent. Pi-native integration (docs/extensions.md):

- Broker-first architecture: every search gets its **own page** in the warm
  broker context (CDP) – parallel tool calls no longer interfere with each other
  (previously: a global browser mutex against empty SERP parsing)
- `outputSchema`/`structuredContent` – structured `SearchResponse` for scripts
- Tool parameter `stealth`: `"balanced"` (default) = direct URL `/search?q=…`
  as the primary path (consent if any on the SERP page), `"human"` = as before,
  load start page + type the query (emergency exit for interstitials)
- Tool parameter `deadlineMs`: total budget of the search (default 15000 ms);
  phases are clamped to the remaining budget, on overrun a **partial result
  with status note** comes back instead of a throw
- Errors come back as `isError: true` + reason (captcha/parser), not as a throw
- `signal`/`onProgress` – Esc abort + progress („SERP scrollen…") in the tool UI
- `renderCall`/`renderResult` – compact TUI display with AI-summary badge

Architecture, DOM/Google knowledge and issue chronology: [`project.md`](project.md).

## Architecture

```
.pi/extensions/
  pi-search.ts   Pi extension: registers the tools (wiring
                     layer: tools/commands/renderers)
  lib/schemas.ts     TypeBox schemas + /psearch flag parser (extracted from
                     pi-search.ts, in parity with src/types.ts)
src/
  config.ts        Typed, validated env config (GOOGLESEARCH_HOME /
                   PROFILE / CDP_PORT / HEADLESS); parsed at module load,
                   exported frozen
  paths.ts         Path anchors from config: package root instead of cwd (profile,
                   cache, artifacts) – survives the global installation
                   into ~/.pi/agent/extensions/
  log.ts           Telemetry log (.cache/search.log, rotation ~1 MB) – replaces
                   console.error: the extension runs IN the Pi TUI process, stderr
                   would paint over the TUI rendering
  state.ts         Module state (R6): cold-start flag, shutdown-hook registration,
                   idle-timer handle – with test-reset semantics
  broker.ts        CDP broker library: ensureBroker() (spawn + health poll),
                   connectToBrokerBrowser() (connectOverCDP + stealth per
                   client), port file .profile/cdp.json, stopBroker()
  browser.ts       Chrome management: broker-first (connect singleton),
                   local launch as fallback, idle disconnect, consent modal,
                   profile warmup (browser mutex now only for aiSearch)
  search.ts        Orchestrator: phases cache → connect → warmup → navigate →
                   serp-wait → scroll → extract → goto → snapshot; holds the
                   phase wiring (timings, step/abort), the domain knowledge
                   lives in the modules below
  status.ts        SSOT of the status semantics: GOTO_DEFERRED_NOTE_RE,
                   classifyStatus(), cache-hit smoothing, note builder
                   (deferred/unresolved/dropped/canary/deadline) —
                   browser-free, used by engines/persist/search
  goto.ts          Goto/result mapping: mapParsedResults (Q1),
                   phase1CandidateHrefs (Q2 scope), goto phase-1
                   orchestration (resolveGotoPhase) — browser-free
  dedupe.ts        Domain dedupe (Q1): max. 2 results per domain, before the
                   numResults slice
  lifecycle.ts     Lifecycle entry layer for CLI/tool runners:
                   registerShutdownHooks(), re-export of
                   waitForDeferredResolutions()/getDeferredStats()
  runtime.ts       Browser-/playwright-free runtime helpers: sleep(ms,
                   signal), raceAbort(), makeStep()-factory (unified
                   onProgress+signal pattern)
  engines.ts       Parallel engine orchestration (D2): parseEngines()
                   (default ["google"], dedupe/filter) + orchestrateEngines()
                   (Promise.allSettled, section merge, reference/degrade
                   rules — browser-free, testable with stub runners)
  provider.ts      SearchProvider interface + provider plan (cooldown skips)
                   + fallback chain (R8): classifyFallback()/runFallbackChain()
                   (bing → duckduckgo), weights — browser-free
  health.ts        Engine health cooldowns (R8): failure counting per engine
                   (generic 2 / google 6 → 10 min cooldown), persistence
                   `.cache/engine-health.json` — browser-free
  consensus.ts     Consensus ranking (R8): merge engine sections per canonicalUrl,
                   score = weight sum + consensus bonus,
                   foundIn per result — browser-free
  pagination.ts    SERP pagination (R6): ?start=10/20 loop with budget rule,
                   URL dedupe and page-2+ degrade — browser-free
  urls.ts          URL normalization (canonicalUrl) for dedupe (R6/R8)
  duckduckgo.ts    DDG engine: duckDuckGoSearch() — own page on
                   html.duckduckgo.com/html/, plaintext target URLs (uddg decode
                   in the parser), own phase tracker with `ddg-` prefix
  ddgDom.ts        DDG DOM extraction (erasable TS, page.evaluate kernel like
                   parserDom.ts): .result blocks → title/URL/snippet,
                   ad detection (result--ad/badge), selector canary
  deadline.ts      Hard-deadline controller: remaining budget, phase caps,
                   cutPhase note (partial result instead of throw)
  phases.ts        Latency profiling (phaseTracker → phaseTimings/wallTimeMs)
  deferred.ts      Deferred job registry (background resolution + stats)
  navigate.ts      Navigation to the results page (stealth modes: direct URL vs.
                   start page+typing) + captcha recovery ladder
  serp.ts          SERP readiness poll, scroll fast path (lazy loading),
                   renderability check of the (direct) results page
  domKernel.ts     DOM evaluate kernel: shared conventions of the
                   page.evaluate kernels (erasable TS) + __name scrub (SSOT
                   for parser.ts/parserDom.ts/ddgDom.ts) — never itself
                   evaluate-serialized
  resolveGoto.ts   /goto-CAES resolution node-side: phase 1
                   (resolveGotoTargets) + round/mop-up logic (resolveDeferred)
  aiSearch.ts      just the AI summary
  parser.ts        Type-safe surface of the DOM extraction (__name scrub
                   via domKernel.ts)
  parserDom.ts     DOM extraction (erasable TS, R4 – so page.evaluate() serializes
                   it cleanly, convention via domKernel.ts).
                   Two layout passes: current SERP
                   (div.yuRUbf + a[jsname=UWckNb] + snippet cell .VwiC3b,
                   sitelinks exclusion) with fallback to the old anchor scan;
                   URL resolution direct → /url?q= → /goto-CAES blob →
                   cite breadcrumb (…-segments) → domain
  persist.ts       SERP snapshots (.cache/google/) + response cache (LRU 100)
                   + upgradeSnapshot() (deferred upgrade of the cache JSON)
  rateLimit.ts     8–25 s gap, ONLY on cold start (broker spawn/fallback)
  human.ts         Human feel (random viewports, scroll curves,
                   pauses, mouse approach, typing character by character)
  stealth.ts       Init script + launch args/options (headless/headed,
                   navigator.webdriver, chrome APIs, plugins, languages,
                   vendor, permissions, Accept-Language)
  captcha.ts       Captcha detection + human checkbox solving
  diagnostics.ts   Screenshot + URL/HTML on search failures (test-artifacts/)
  errors.ts        CaptchaError / GoogleSearchError
tools/
  broker.ts         CDP broker daemon (npm run broker): holds the Chrome
  cache.ts          npm run cache:list / cache:clear
  bench-latency.ts  Latency bench: phase breakdown p50/p95 (npm run
                    bench:latency, --samples/--cold/--parallel/--deadline)
  install-extension.ts  global installation (entry in ~/.pi/agent/settings.json)
  test-parallel.ts  Live regression: two parallel searches (npm run test:parallel)
  test-ddg-parallel.ts  Live test of the parallel engines: google+duckduckgo
                   simultaneously (npm run test:ddg-parallel) — final test
                   of the DDG plan ("Titanic cast Leonardo DiCaprio")
  validate-bundesliga.ts  Live validation: 1 news search per Bundesliga team –
                parallel default (18 staggered à 1.5 s, --stagger <ms>),
                --serial for legacy; wall-time + via distribution first-pass
                vs. post-deferred (npm run validate:bundesliga)
  smoke-q3-freshness.ts  Q3 freshness smoke (tools/run-agent.sh + watch-agent.mjs:
                agent runner harness)
test/
  config.test.ts    Env parsing: defaults, overrides, port boundaries (headless)
  deadline.test.ts  Deadline controller: budget, phase caps, cutPhase (headless)
  state.test.ts     Module state: reset semantics (headless)
  parser.test.ts    Unit tests against HTML fixtures (headless)
  ddg.test.ts       DDG parser against a real DDG SERP HTML fixture (headless)
  engines.test.ts   Engine orchestration: parseEngines + orchestrateEngines
                   with stub runners (headless)
  status.test.ts    Status semantics: regex matching, deferred-only → ok,
                   smoothing (headless)
  runtime.test.ts   sleep/raceAbort/step abort (headless)
  goto-phase.test.ts  Goto phase-1 scope + resolveGotoPhase (headless)
  cache-hit.test.ts Cache-hit slice/smoothing (headless)
  search-quality.test.ts  Q1: mapping, dedupe, numResults cap (headless)
  q2-deferred-honesty.test.ts  Q2: deferred honesty, status classification
                   (headless)
  query-filters.test.ts  Query filters (timeRange etc.) (headless)
  broker.test.ts    Broker unit tests (port env, port file, health) (headless)
  persist-upgrade.test.ts  upgradeSnapshot: URL upgrade + note correction (headless)
  lock.test.ts      Browser mutex serialization (with aiSearch)
  human.test.ts     Unit tests of the human feel (headless)
  stealth.test.ts   Fingerprint verification (webdriver, plugins, chrome APIs)
  live.ts           Live smoke test against real google.com (+ wall-time,
                deferred count)
  offline.ts        Parser against stored snapshots (without Google)
  debug-dom.ts      DOM structure diagnostics (offline-first, --live forces)
```Layer history (plans, completed → [`docs/archive/`](docs/archive/)):
[`plan-refactoring.md`](docs/archive/plan-refactoring.md)
(R1–R7: tsconfig modernization, config.ts, search.ts split,
parserDom.js→.ts, type-aware ESLint, state.ts, polish),
[`plan-latency.md`](docs/archive/plan-latency.md) (L1–L8),
[`plan-headless.md`](docs/archive/plan-headless.md) (H1–H4),
[`plan-ddg-parallel.md`](docs/archive/plan-ddg-parallel.md) (D1–D3: DuckDuckGo
as a parallel add-on engine),
[`plan-search-quality.md`](docs/archive/plan-search-quality.md) (Q1–Q3) and the
follow-up plan [`plan-refactor-v2.md`](plan-refactor-v2.md) (V1–V8,
structural follow-up — done, merged). Directory: [`docs/index.md`](docs/index.md).

## Setup

```bash
npm install
npx playwright install chromium   # only needed for the headless tests
```

The extension is found by Pi automatically under `.pi/extensions/`
(or start with `C:/Users/phili/pi_search` as the project directory, or copy
the file to `~/.pi/agent/extensions/`).

## Usage

### In Pi (recommended)

```
/psearch Playwright Tutorial
/psearch Titanic cast Leonardo DiCaprio +ddg   # google + duckduckgo in parallel
```

or the agent invokes the tool `pi_search` with `{"query": "..."}` (or
`{"query": "...", "engines": ["google", "duckduckgo"]}`).

### Command line

```bash
npm run test:live                 # fixed demo search (visible Chrome)
npm run test:live "Your query"
npm run test:offline              # parser against a stored snapshot (headless)
npm run test:ddg-parallel         # live: google+duckduckgo in parallel (final test)
npm run validate:bundesliga       # live: 18 team searches in parallel (--serial, --stagger <ms>)
npm run broker                    # start the CDP broker daemon manually (:9333)
npm run broker -- --headless      # broker headless (sets GOOGLESEARCH_HEADLESS=1)
GOOGLESEARCH_HEADLESS=0 npm run test:live   # any path: env variable
                                  # switches sharedLaunchOptions() to headed
                                  # (default is headless=new)
npm run debug:dom -- "query"      # DOM diagnostics (offline, --live = real)
npm run bench:latency             # latency bench: phase breakdown p50/p95
                                  # (--samples N, --cold, --parallel, --deadline MS)
```

## Parallel engines (google + duckduckgo + bing)

`pi_search` can run **DuckDuckGo** (D1/D2,
[`docs/archive/plan-ddg-parallel.md`](docs/archive/plan-ddg-parallel.md))
and **Bing** (A0–A4,
[`docs/archive/plan-bing-ddg-ai.md`](docs/archive/plan-bing-ddg-ai.md))
alongside Google: DDG has no official web search API, so
`src/duckduckgo.ts` drives a second page on `html.duckduckgo.com/html/`
in the same warm browser and parses the server-side DOM (`src/ddgDom.ts`,
ad detection, plaintext URLs from uddg redirects). Bing runs
`src/bing.ts` on `bing.com/search` — always with `count=30` in the query param
(bypasses the Cloudflare Turnstile interstitial; `src/bingDom.ts` parses
`li.b_algo` blocks and decodes the `ck/a` redirect wrappers of the results).
Bing also serves **filler SERPs** for some queries (correct title,
foreign results — load-dependent, see [`docs/archive/plan-bing-repair.md`](docs/archive/plan-bing-repair.md)):
the quality guard `src/serp-quality.ts` detects them (≤ 1/3 of the top-3 titles
without query relation → note `bing: Filler-SERP erkannt` → status `degraded` +
health failure), and `src/bing.ts` runs **one retry with `&qs=ns`** on detected
fillers (only proven flip; only if the remaining deadline is
≥ 12 s — otherwise the filler note stands and the fallback
(paging → DuckDuckGo) takes over).
The orchestration (`src/engines.ts`) runs all configured engines
in parallel via `Promise.allSettled` — one page each, shared deadline,
graceful degrade.

**Parameters** (tool + `googleSearch()` option):

```ts
engines?: ("google" | "duckduckgo" | "bing")[]   // default/missing: ["google"]
// ["google", "duckduckgo", "bing"] = all three runs in parallel (test/comparison purposes)
```

**Response shape** (additive, backward-compatible): top-level `results`/`aiSummary`/
`status` stay the reference section (Google, or DDG/Bing for `*-only`),
plus optionally one section per actually run engine:

```ts
engines?: {
  google?: { results, aiSummary?, status, phaseTimings, wallTimeMs };
  duckduckgo?: { results, status, phaseTimings, wallTimeMs };  // without aiSummary
  bing?: { results, status, phaseTimings, wallTimeMs };        // without aiSummary
}
```

DuckDuckGo and Bing deliver **no** AI summary — only the
google section has `aiSummary`. If an engine fails (ad wall/parser drift),
the remaining reference stays in place with status note `"<engine>: <reason>"`
(level `degraded`). Cache: all sections live in the same snapshot
(the 24-h TTL applies to the whole response).

**Example call** (tool):

```json
{
  "query": "Titanic cast Leonardo DiCaprio",
  "engines": ["google", "duckduckgo", "bing"],
  "numResults": 10
}
```**`/psearch` syntax** (engine flags as their own words, case-insensitive):

```
/psearch <query>              # as before (google only)
/psearch <query> +ddg         # google + duckduckgo in parallel (+both = alias)
/psearch <query> +ddg-only    # duckduckgo only (DDG becomes the reference section)
/psearch <query> +bing        # google + bing in parallel
/psearch <query> +bing-only   # bing only (Bing becomes the reference section)
/psearch <query> +all         # google + duckduckgo + bing in parallel
/psearch <query> +google      # no-op (explicit spelling of the default)
```

For engine flags the command additionally reports per-engine result count,
wall time and status.

**Live tests** (final tests of the engine plans):

```bash
npm run test:ddg-parallel      # default query: "Titanic cast Leonardo DiCaprio"
npx tsx tools/test-ddg-parallel.ts "Your query" [--cache <ms>]
npm run test:triple-parallel   # google + duckduckgo + bing in parallel
npx tsx tools/test-triple-parallel.ts "Your query" [--cache <ms>]
```

## Pagination, fallback & consensus (R6/R8)

Three additively switchable building blocks (plan:
[`docs/archive/plan-r6-r8.md`](docs/archive/plan-r6-r8.md)); the defaults stay
backward-compatible:

**Pagination (R6)** — Google renders ~10 results/page and ignores `num`;
`pages: 2` loads the follow-up page via `?start=10` on the same page (stride 10,
`pages` 1–3, default 1 = opt-in):

```ts
pages?: number   // 1–3; >1 = ?start=10/20 follow-up pages (Google-only)
```

- **Cross-page URL dedupe** via `canonicalUrl()` (`src/urls.ts`; www/
  trailing-slash variants count once; results without URL are kept)
- **Budget rule**: the next page is only attempted if the remaining budget ≥ 2 s
  (`PAGE_BUDGET_FLOOR_MS`) — otherwise a partial result with status note
- **Degrade instead of throw**: page-2+ errors (wall/captcha/empty page) become
  the status note `pagination: Seite <n> fehlgeschlagen (<Grund>)`; DDG/Bing
  stay page-1-only
- Tool guideline recommendation: `pages: 2` when `numResults > 10`

**Fallback auto-switch + engine health cooldowns (R8)** — when the
reference engine fails (google throws — captcha/wall — or returns 0 results/
selector drift), the fallback chain **bing → duckduckgo** runs in the remaining
budget; the first follow-up run with ≥1 result becomes the new reference (status
note `fallback: <ref> → <new> (<Grund>)` instead of a throw; one section with
results is promoted without a second run):

```ts
fallback?: boolean   // default: true when google is configured;
                     // false = previous hard throw path (comparison runs)
```

Every engine run (parallel run AND follow-up) is health-recorded via
`runProvider()`: throw or 0 results/drift → failure (pure deferred notes
don't count); threshold reached (generic 2, google 6) → 10-min cooldown,
engines skipped by the cooldown are skipped before the run (status note
`engine-health: <id> im Cooldown übersprungen`). Persistence:
`.cache/engine-health.json` survives Pi restarts (`.cache/` is gitignored).

**Consensus ranking (R8)** — `ranking: 'consensus'` merges the
engine sections into one consensus-weighted top-level list:

```ts
ranking?: "reference" | "consensus"   // default "reference"
```

- Bucket per `canonicalUrl()`; score = weight sum (google 10 / bing 3 /
  ddg 2) + consensus bonus `(n−1)×2` — multi-engine results move up
- Domain cap (max. 2/domain) as a reorder pass AFTER the scoring
- Every result carries `foundIn: EngineId[]`; most stable tiebreak
  google > bing > duckduckgo; the per-engine sections stay unchanged

**`/psearch` flags** (supplementary to the engine syntax):

```
/psearch <query> +page2        # SERP page 2 (?start=10), URL dedupe (R6)
/psearch <query> +page3        # SERP page 3 (R6)
/psearch <query> +all +consensus   # consensus-weighted top-level ranking (R8)
/psearch <query> +all +nofallback  # fallback auto-switch off — hard throw path (R8)
```

## DuckDuckGo AI search (`pi_ai_search`, engine: duckduckgo)

`pi_ai_search` has an `engine` parameter (`"google"` default |
`"duckduckgo"`); the dispatch sits in the extension layer
([`docs/archive/plan-bing-ddg-ai.md`](docs/archive/plan-bing-ddg-ai.md),
B0–B2). The DDG runner (`src/ddgAi.ts`) drives DuckAssist as the primary source
(answer module in the JS SERP, polling `aria-busy` stability); if the answer
stays empty (**miss** — per navigation, not query-
deterministic), a retry follows, then the Duck.ai chat as fallback.
If everything stays out, a partial result with `summary: null` + error reason
comes back (isError, no throw). `language` only affects Google; the DDG
answer is markdown text without a source list.

```json
{
  "prompt": "How tall is Mount Everest?",
  "engine": "duckduckgo"
}
```

The TUI renderer shows the DDG path with a `×duckduckgo` badge.

```bash
npm run probe:ddg-ai            # source probe: DuckAssist rate + chat fallback
```

## CDP broker (warm Chrome for all searches)

A daemon (`tools/broker.ts`, `npm run broker`) holds the Chrome
(`launchPersistentContext` + `--remote-debugging-port`, default **9333**).
Searches connect to it via `connectOverCDP()` – **every search gets its
own page** in the same warm browser (18 parallel searches possible).

- Port file: `.profile/cdp.json` (`{port, pid, startedAt}`);
  health: `GET http://127.0.0.1:9333/json/version`
- `ensureBroker()`: alive → URL (`cold:false`) : spawn (detached) + poll (`cold:true`)
- Port override: `GOOGLESEARCH_CDP_PORT`
- Idle close: 5 min without open client pages → daemon closes + exits
- Client-side, `closeBrowser()` is a **disconnect** – the daemon stays warm
- Fallback: without a broker (Chrome missing/port taken) the process launches
  Chrome locally (old code path); the rate limit kicks in again
- Cold start = daemon freshly spawned → `throttleSearch()` (8–25 s) only then;
  in the parallel runner a stagger (1.5 s/search) replaces the limit

## SERP snapshots & cache (`.cache/google/`)

After every search (and also on errors) the **raw results HTML** plus the
parsed response is stored under `.cache/google/<query-slug>/<timestamp>.json|.html`
(gitignored, last 5 snapshots per query, **max. 100 queries**
total – LRU by last access/store). This enables:

- **Parser/DOM analysis offline**: `npm run test:offline` and `npm run debug:dom`
  run headless against the snapshot – no second Google visit.
- **Response cache (on by default, 24 h TTL)**: `googleSearch(query)` returns
  a stored response ≤ 24 h old directly, **without a Google visit**.
  Overridable via `cacheTtlMs` (ms); `0` = always search fresh.
  The tool `pi_search` also accepts `cacheTtlMs` directly. Caveat: a
  consensus run (`ranking: 'consensus'`) stores the ranked list as
  a snapshot — the cache hit hands it to later reference calls
  of the same query as well (comparison runs with `cacheTtlMs: 0` run fresh).
- **Deferred upgrade**: if /goto tokens were "held" during a search
  (maturity time ~60 s), a background job resolves them afterwards and writes
  the deep links into the cache JSON via `upgradeSnapshot()` – the next cache hit
  delivers the resolved URLs (best-effort: jobs die on process exit,
  runners await `waitForDeferredResolutions()`).

Alongside the SERP cache, the **telemetry** lives in `.cache/search.log`:
`[goto]` outcomes (302/held/refused), phase summaries (`done 7/9 (+2 pending)`,
`deferred done …`), rate-limit and diagnostic messages. Reason: the extension
runs in the Pi TUI process – `console.error()` would paint over the TUI there.

Cache commands:

```bash
npm run cache:list    # all cached queries (LRU, age, snapshot count)
npm run cache:clear   # reset the cache completely (frees all 100 slots)
```

In Pi additionally as a command:

```
/cache list     # stats of the cached queries
/cache clear    # reset the cache
```

## Installation in Pi (global)

```bash
npm run install:extension   # registers the extension in ~/.pi/agent/settings.json
```

The entry under `"extensions"` points directly at the development path
(`.pi/extensions/pi-search.ts`) – no copying, no drift, and Pi deduplicates
automatically when Pi is started directly in this repo.
Changes in the repo take effect after a restart or `/reload`. Profile (`.profile/`)
and cache (`.cache/`) are anchored to the repo root
(`src/paths.ts`), not to the project cwd – overridable via
`GOOGLESEARCH_HOME`. Uninstall: remove the entry from
`~/.pi/agent/settings.json`.

Result (JSON structure):

```json
{
  "query": "Playwright Tutorial",
  "results": [
    { "position": 1, "title": "...", "url": "https://...", "snippet": "..." }
  ],
  "aiSummary": "… summary from the Google AI search …",
  "searchedAt": "2025-12-12T18:00:00.000Z",
  "source": "google"
}
```

## Tests & linting

```bash
npm run lint        # ESLint (flat config: JS + TypeScript, tsx sources)
npm run lint:fix    # ESLint with auto-fix
npm run typecheck   # tsc --noEmit
npm test            # 130 unit tests: parser, DDG parser, engine orchestration,
                    # broker, config, deadline, state reset, status semantics,
                    # runtime helpers, goto phase, cache hit/upgrade,
                    # search quality (Q1/Q2), human feel,
                    # stealth fingerprints (all headless)
npm run check       # lint + typecheck (both tsconfigs) + test + test:offline
```

Order of domains before a commit:

```bash
npm run test:offline   # parser against a stored snapshot (no Google visit)
npm run test:live      # only now a real visit against google.com
```

## CI

`.github/workflows/check.yml` runs `npm run check` on every push/PR to
`master` (Node 22, `npm ci` from `package-lock.json`, without a browser lane).
`.github/workflows/validate-bundesliga.yml` is triggered manually
(`workflow_dispatch`, optionally `--stagger`/`--serial`), installs Chrome
via Playwright and runs the 18-team validation headless
(`GOOGLESEARCH_HEADLESS=1`) — the report lands as a workflow artifact.

## Anti-detection (what Google finds "human")

Modeled on the evasion modules of puppeteer-extra-plugin-stealth /
playwright-stealth, adapted for Playwright + Google:

1. **Navigation order**: `stealth: "balanced"` (default) navigates
   directly to `/search?q=…` (consent if any is handled on the SERP page);
   `stealth: "human"` or the interstitial fallback drives to the
   google start page first (warmup, cold profile only) and types the query into
   the search field (character by character with thinking pauses).
2. **Stealth init script**: `navigator.webdriver → undefined`,
   `window.chrome` emulation (runtime/csi/loadTimes), plugins, languages,
   vendor `Google Inc.`, permissions API, iframe contentWindow.
3. **Launch flags**: `--disable-blink-features=AutomationControlled`,
   `--enable-automation` out, locale `de-DE`, `Accept-Language` header
   consistent with the JS environment (consistency checks).
4. **Human feel**: random viewports, scroll curves with
   deceleration, mouse approach with jitter + RoH clicks (down/up),
   the consent modal is clicked away like a visitor would.
5. **Rate limit**: 8–25 s gap only on cold start (broker spawn or
   local-launch fallback); warm searches run without throttle, parallel
   searches with a human stagger (1.5 s offset per search).
6. **Captcha recovery ladder**: on a challenge, human
   checkbox click → one restart → only then `CaptchaError`.
7. **No aggressive spoofing**: WebGL/GPU/media codecs stay real
   (visible Chrome on real hardware).
8. **Headless mode hardened** (H1–H4): `GOOGLESEARCH_HEADLESS=1` or
   `npm run broker -- --headless` runs Chrome headless — with a UA override
   without the "HeadlessChrome" token (Playwright context option, `sec-ch-ua` follows
   via client-hint metadata), `--window-size`, `DevToolsPrivacyUI`,
   `srgb`; WebGL stays real (ops note, GPU-less servers: see
   `docs/headless-analysis.md` §4). H3 judgment: **production-ready** — since R2
   the **default mode** (headed via `GOOGLESEARCH_HEADLESS=0`).

**Limits**: IP reputation and TLS fingerprinting (JA4) sit below
all JS patches – for a blocked IP only a network switch helps.

## Troubleshooting

**`CaptchaError` / „ungewöhnlicher Datenverkehr" (google.com/sorry/…):**
Google blocks temporarily at the IP level (commonly with VPN, a shared/mobile IP
or an unstable connection). Options:
1. Try again later – the block is usually temporary.
2. Switch networks (e.g. mobile hotspot instead of VPN/public Wi-Fi).
3. Fall back to the official APIs (Custom Search JSON API / Gemini API).

On every search failure the tool stores a screenshot + URL **+ the raw HTML**
in `test-artifacts/` (diagnostics only, gitignored); the HTML additionally lands
as a snapshot in `.cache/google/`, so the analysis works offline.

## Note on the terms of service

Automated access to Google can violate the terms of service.
For production/regulated use, the official alternatives
[Google Custom Search JSON API](https://developers.google.com/custom-search/v1/overview)
and the Gemini API are the clean way.