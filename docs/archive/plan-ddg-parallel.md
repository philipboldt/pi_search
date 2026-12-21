> **Status: done, archived (step V7, 2026-12).** D1–D3 (DuckDuckGo as parallel additional engine)
>
# Plan: Parallel DuckDuckGo search (additional engine)

**Branch:** `feat/ddg-parallel` (from `refactor/ts-modernization` @ 7622c09)
**Methodology:** one agent per step (`bash tools/run-agent.sh D<n>`),
then `npm run check`, then commit.
**Final test:** REAL parallel search for the complete cast of
*Titanic* (Leonardo DiCaprio) — both engines.

## Research facts (2026)

- DDG has **no official web search API**. The instant answer API
  (`api.duckduckgo.com/?q=…&format=json`) delivers only entity summaries
  and an empty results list → **unsuitable** for organic results.
- Reliable organic source: **`html.duckduckgo.com/html/`** —
  server-side rendered, plain HTML (`.result` blocks,
  `a.result__a`), no JS, no API key. `lite.duckduckgo.com/lite/`
  as fallback candidate too.
- Popular libraries (Python `ddgs`, JS `ddgs`) break regularly, because
  DDG rotates endpoints/markup → **own parser in browser context** is
  the most robust choice, because we keep Chrome anyway.
- Our architecture to our advantage: CDP broker holds a warm Chrome;
  DDG search = **second page in the same browser context** (same
  stealth profile, same rate-limit infrastructure, no extra process).

## Target architecture

```
src/duckduckgo.ts       NEW: duckDuckGoSearch(query, opts) — page on
                        html.duckduckgo.com, DOM parser, DDG result types
src/ddgDom.ts           NEW: DOM extraction (erasable TS, page.evaluate
                        pattern like parserDom.ts): .result blocks,
                        title/URL/snippet, ad detection
src/search.ts           engines option + parallel orchestration:
                        Promise.allSettled([google, ddg]) on separate pages
.pi/extensions/google-search.ts
                        param `engines: ("google"|"duckduckgo")[]`
                        (default ["google"] = backward-compat; test can
                        pick a single engine), outputSchema extended
```

**Response shape (additive, old-compatible):**
`SearchResponse` gets optional sections:
```ts
engines?: {
  google?: EngineSearchSection;      // results+aiSummary+status+timings
  duckduckgo?: EngineSearchSection;  // results+status+timings
}
```
Top-level `results`/`aiSummary`/`status` remain the Google section
(or the DDG section when engines=["duckduckgo"]) → old consumers,
cache snapshots and tools don't break.

**Invariants:**
- Graceful degrade per engine: if DDG fails (ad wall/captcha/parser drift),
  Google stays alone (status note) — and vice versa.
- Cache: Google as before; DDG section persisted in the same snapshot
  (upgrade semantics unchanged).
- Deadline: DDG run gets its own phase cap, shared deadline.

---

## Step D1 — DDG core: `src/duckduckgo.ts` + `src/ddgDom.ts`

- `ddgDom.ts`: page.evaluate kernel (erasable TS) — extracts from
  `html.duckduckgo.com/html/`: `.result` blocks → title, URL (from
  `a.result__a[href]`), snippet (`.result__snippet`), position;
  detection of `result--ad`/`result__badge` ad markers (filter out
  or flag); canary anchor (`.result` present?).
- `duckduckgo.ts`: `duckDuckGoSearch({query, numResults, signal, …})`:
  own page via `newPage()`, navigate to
  `https://html.duckduckgo.com/html/?q=<enc>` (plaintext q, resolve
  `kg=` redirects in the parser if needed — verify DDG manually once),
  wait for `.result`, extraction, mapping to a `DdgResult[]`
  (position/title/url/snippet), page.close() always in finally.
  Stealth/rate limits: uses existing context infrastructure.
- Fixture test: real DDG SERP HTML (fetched live by the agent, into
  `test/fixtures/ddg-serp.html`) → parser test analogous to parser.test.ts.
- Live smoke test (manually via tsx one-liner, not npm test):
  5 results for „Titanic cast Leonardo DiCaprio".
- Gate: `npm run check` green.

## Step D2 — Orchestration: parallel engines

- `SearchOptions.engines?: EngineId[]` (types.ts, default `["google"]`).
- search.ts: if DDG is included → both runs in parallel via
  `Promise.allSettled`, each its own page; Google path stays the reference
  implementation (phase tracker gets an engine prefix per phase,
  e.g. `ddg-navigate`).
- `EngineSearchSection` + `engines?` in SearchResponse; top-level
  section assignment per the rule above; status notes per engine
  (degraded on partial failure).
- Cache: snapshot contains the `engines` section; cache hit delivers both.
- Tests: orchestrator tests with snapshotted engine raw data
  (merging, degraded notes, engines-option parsing).

## Step D3 — Extension + tools

- `.pi/extensions/google-search.ts`: `engines` parameter
  (Type.Array(Enum), optional, default google), description/guidelines
  updated, outputSchema + renderResult for sections,
  renderCall shows engine selection.
- `tools/validate-*` resp. `test:live` script: query pass-through test
  with engines parameter („Titanic cast" is ready as a live test).
- Prompt snippets/README: document usage.

## Final test (no agent)

```
npm run check
npx tsx -e '… googleSearch("Titanic cast Leonardo DiCaprio", { engines: ["google","duckduckgo"], numResults: 10 }) …'
```
Expectation: both sections filled (google: results + AI summary;
duckduckgo: cast results — DiCaprio, Kate Winslet, Billy Zane, Kate
Winslet …), status ok, reported wall time ≤ single search + ε.