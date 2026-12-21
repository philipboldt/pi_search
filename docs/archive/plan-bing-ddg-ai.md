> **Status: done, archived (step C, 2026-12-20).** A0–A4 (Bing as
third parallel engine) + B0–B2 (DuckDuckGo AI search) — closing smoke
`npm run check` 153/153 green, triple-parallel test + DDG-AI probe live green.
>
# Plan: Bing engine + DuckDuckGo AI search

**As of:** 2026-12-20. Predecessor: [`plan-refactor-v2.md`](../../plan-refactor-v2.md)
(V1–V8 done). Open-items file: [`next.md`](../../next.md).

**Goal:** Two new capabilities, both built on the existing
engine architecture (D2/D3):

1. **Bing as a third parallel search engine** (`engines: ["google","bing"]`
   or any combination) — same contract shape as DDG: own
   engine section, graceful degrade, shared deadline, own
   PhaseTracker.
2. **DuckDuckGo AI search** — `pi_ai_search` gets the param
   `engine: "duckduckgo"` (DuckAssist on the DDG SERP or Duck.ai chat as
   fallback source), so the AI summary is no longer necessarily
   Google.

Both are deliberately **a smaller scope than R8**: no
SearchProvider interface, no automatic fallback, no
consensus ranking — just "another engine driven like DDG today". R8
stays as is so Bing can later be reused as a fallback provider
(runner contract + notes shape are already
/provider-capable).

---

## Part A — Bing engine

### A0. Markup probe (beforehand, small)

`tools/probe-bing.ts` (pattern: `test-artifacts/ddgprobe.mts`):
real Chrome via broker → `https://www.bing.com/search?q=<q>&mkt=de-DE`
→ findings in `test-artifacts/probe-bing.md`:

- Organic-results block: `li.b_algo` (expected), title/link
  `h2 > a` (expected: **direct URL, no redirect wrapper** — like
  DDG no goto phase needed), snippet (`.b_caption p` or
  `div.b_caption`).
- Ad/algo markers: `data-isalc`, `b_algo` with `b_adline`/
  `c_sns` badges → filtering rule for ads.
- Canary anchor for the kernel (`li.b_algo` presence).
- Consent/interstitial behavior in the profile (consent banner?
  `#bnp_hover_name`? captcha hurdles? — the finding decides whether
  `handleConsentPage()` runs too).
- Time-filter parameter shape: `filters=ex1:"ez1"` (day), `ez2` (week),
  `ez3` (month), `ez5`? (year — verify in the probe; alternatively
  the `qft=+filterui:labs-lastrefresh-date%3f` shape) → `timeRange`
  mapping for the Bing section.
- Region/language parameters: `mkt=de-DE`, `setlang=de` (derive from
  `language` like `glFromHl`, but simple).

### A1. Types + engine generalization (`src/types.ts`, `src/engines.ts`)

- `EngineId = "google" | "duckduckgo" | "bing"`; `parseEngines()`
  filters the new value; doc comments catch up.
- **Generalize the reference rule:** today `engines.includes("google")
  ? "google" : "duckduckgo"` — new: `google` when configured,
  otherwise **first element of the engines list** (ddg-only → duckduckgo
  stays the behavior; `["bing"]` → bing; `["bing","duckduckgo"]` → bing).
  `orchestrateEngines()` takes `reference: EngineId` as a parameter
  or derives it internally from the same rule (test in
  `test/engines.test.ts` with stub runners: all combinations).
- `SearchResponse.source` stays `"google"` (tool identity, not
  engine identity) — as decided for ddg-only.
- `SearchOptions.engines` docs: add bing; note: the Bing section can
  (like Google) carry an `aiSummary` slot, but for now returns `null`/omitted.

### A2. Kernel `src/bingDom.ts` (erasable TS, domKernel contract)

Mirror of `src/ddgDom.ts` (same conventions: no imports in the
kernel body, `scrubKernel()` export, ElementLike typing,
`DdgParseResult` mirror defined locally):

- `BingParseResult`/`BingParseStats` in `src/types.ts` (mirror
  `BingResult` → reuses the `SearchResult` shape; `position` mapping
  like DDG): `entries`, `dropped`, `ads`, `canary: "ok" | "drift"`.
- Extraction: `li.b_algo` blocks; ad filter (`data-isalc`/ad badge);
  title `h2 a`; URL = `a.href` (direct URL, no `uddg` decode needed);
  snippet from the caption paragraph; text cleanup like DDG (whitespace
  normalization, `<b>` marking flows through as plain text).
- Test fixture: `test/fixtures/bing-serp.html` (cut from the A0 probe,
  anonymized) + `test/parser.test.ts` cases (normal case, ad block,
  zero-hit, canary drift under a challenge wrapper).

### A3. Runner `src/bing.ts` + wiring in `src/search.ts`

Nearly 1:1 the DDG pattern (`duckDuckGoSearch()` structure):

- Endpoint: `https://www.bing.com/search?q=<q>` plus from options:
  `num` attempt (`&count=<n>` — Bing partly ignores `count`; check in
  A0, otherwise accept page 1), `mkt`/`setlang` from `language`,
  `timeRange`→`filters=ex1:"ezN"` mapping (A0 finding; unknown →
  no filter, like the Google default rule).
- Navigation: **direct URL as the primary path** (Bing needs no
  typing; `domcontentloaded`), consent-banner handling only if A0
  shows it (`handleConsentPage()` reused from browser.ts).
- Phases with their own tracker: `bing-navigate`, `bing-wait`
  (selector `li.b_algo`, cap 10 s, timeout ≠ error),
  `bing-extract` (kernel runs at least once even after a deadline
  abort — partial result beats the run, like DDG).
- Shared `DeadlineController` from search.ts; `combinedSignal()`
  pattern (user signal + remaining budget) REUSED — helper cleanup:
  move `combinedSignal()` from `duckduckgo.ts` to `src/runtime.ts`
  (raceAbort already lives there), otherwise a duplicate.
- Graceful-degrade notes analogous to DDG: canary drift, 0 results,
  `dropped > 0`.
- `search.ts`: add `bingSlot` + `runners.bing` (like ddgSlot); extend
  the snapshot HTML source with `bingSlot` (order: google > ddg > bing
  or reference-first — pick consistent with "reference fills top
  level": the `sections[reference]` runner supplies html).

### A4. Extension wiring (`.pi/extensions/`)

- `pi-search.ts`: extend the `engines` array with `Type.Literal("bing")`;
  update description/promptGuidelines/snippet ("Bing as the second/
  third source"); `renderResult` is already engines-generic → check
  that the header loop renders bing cleanly (it iterates over
  `details.engines` — should suffice).
- `lib/schemas.ts`: `engines` item union gets `"bing"`.
- `/psearch` flags (`schemas.ts parseGsearchArgs`): `+bing`
  (google+bing), `+bing-only` (bing only), `+all` (google+ddg+bing)
  — flag matrix in the parser test.
- Pattern `tools/test-parallel.ts` / `tools/test-ddg-parallel.ts`:
  `tools/test-triple-parallel.ts` as a smoke (all three engines).

---

## Part B — DuckDuckGo AI search

### B0. Choose the source — probe `tools/probe-ddg-ai.ts` (decisive)

DDG has **two** AI surfaces; the probe verifies both live in the
broker profile:

1. **DuckAssist / Search Assist** (AI answer module on the DDG SERP):
   `https://duckduckgo.com/?q=<q>` (JS-rendered; the
   `html.duckduckgo.com` endpoint from D1 has NO AI module).
   Check: does the Assist module show up reliably for factual
   questions (test set: 5–10 factoid + 5 open questions, quote like
   `validate:bundesliga`)? Which DOM anchor (expected:
   `[data-testid="result--assistant"]` or the `.aiSummary` cluster —
   record in the finding)? Is raw Markdown text extractable? How often
   does the anomaly challenge appear (202-wrapper like the html endpoint)?
2. **Duck.ai / duckduckgo.com/chat** (free chat, no
   account): type a prompt, streaming behavior — how to tell that the
   answer is FINISHED (send-button state? `aria-busy`? stability of
   the message content over N polls)? Answer selector for the
   assistant message? Model selection in the DOM (default suffices,
   but record the finding)?

**Decision (rule):** take the source with the higher hit rate + stable
selector in the probe set — expected outcome: **DuckAssist primary**
(close to the SERP, no chat streaming, closest to the AI-Overview
shape), **Duck.ai as the documented plan B/fallback** (if the
DuckAssist rate < ~60 %). Both can run one after the other:
DuckAssist anchor missing → Duck.ai question (share the deadline budget).

### B1. Module `src/ddgAi.ts`

Pattern: lean brother of `aiSearch.ts` (googleAiSearch), but with
DDG robustness from `duckduckgo.ts`:

- `duckDuckGoAiSearch(prompt, opts)` → `Promise<string>` (summary)
  or partial-result/null shape: `DdgAiSearchResponse { summary: string
  | null; source: "duckassist" | "duckai"; canary: "ok"|"drift";
  stats; wallMs; html }` — an engine-section shape like DDG can ride
  along later if the `pi_search` section carries a DDG aiSummary.
- Run: own page in the warm broker context → direct URL
  (`duckduckgo.com/?q=…` or `duckduckgo.com/chat`) → wait for the
  Assist module (selector cap ~8–10 s, timeout ≠ error) → extract →
  fallback path (Duck.ai: `humanType` + Enter, poll until answer
  stable, cap = remaining budget) → `page.close()` in finally.
- Deadline: optionally a shared controller (like DDG) — for
  `pi_ai_search` alone its own deadline (default 30 s: chat
  streaming needs more budget than SERP search); abort via signal
  through `raceAbort`.
- Kernel `src/ddgAiDom.ts` (erasable TS, domKernel contract):
  Assist-module text + chat-answer selector in one kernel export
  (like the parserDom combo kernel L5), canary on anchor presence.

### B2. `pi_ai_search` wiring

- `src/aiSearch.ts` (or the renaming of the responsibilities stays
  Google-only): `AiSearchOptions` gets `engine?: "google" |
  "duckduckgo"` (default google = backward compat). Dispatch in
  `googleAiSearch()` OR a new orchestrator in
  `.pi/extensions/pi-search.ts` (variant: keep the dispatch in the
  extension layer — `aiSearch.ts` stays Google-pure; **recommended**,
  since the extension is already the tool dispatch).
- Extension `pi-search.ts`: parameter `engine` (union google/
  duckduckgo) + description/guidelines ("DuckDuckGo returns
  DuckAssist answers; not every query has one — error text instead
  of a run"); `renderCall` shows the engine; the error path (isError)
  differentiates "no AI summary" per engine.
- The `/psearch` flag `+ai-ddg` is NOT part of it (psearch drives
  pi_search, not pi_ai_search) — optionally later, if the DDG
  aiSummary moves into the pi_search engines section (see "Outlook").

### B3. Tests

- Fixture `test/fixtures/ddg-assist.html` (from the B0 probe) +
  kernel test (extraction, zero-hit, drift).
- `test/ddg-ai.test.ts`: stub-page test for the fallback logic
  (Assist missing → Duck.ai; both empty → null partial result).
- Live: `tools/smoke-ddg-ai.ts` (pattern `smoke-q3-freshness.ts`):
  probe-set rate (Assist hit rate, chat-fallback rate,
  warm/cold latencies).

---

## Part C — Docs + closing

- `project.md`: new modules (§2 module table), backlog-table
  updates (R8 note: "Bing runner exists, fallback auto-switch stays
  open"), issue chronology if new findings.
- `README.md`: operation (new tools/scripts, engines-param docs).
- `next.md`: refine the R8 row (Bing exists → the rest is
  interface/fallback/cooldowns).
- `docs/archive/`: move the plan here once everything is done.
- Closing smoke: `tools/test-triple-parallel.ts` +
  `tools/smoke-ddg-ai.ts` + `npm run check` green; commit series per
  part (A0–A4, B0–B3, C) like V1–V8.

---

## Order & dependencies

```
A0 (Bing probe) ──→ A1 (types/generalization) ──→ A2 (kernel+fixture)
                                                        │
B0 (DDG-AI probe) ─────────────────────────────┐        ▼
                                                │   A3 (bing.ts + search.ts)
                                                │        │
                                                ▼        ▼
                                            B1 (ddgAi.ts)  A4 (extension)
                                                │        │
                                                ▼        ▼
                                            B2 (pi_ai_search)
                                                │
                                                ▼
                                            B3 (tests) ──→ C (docs/smoke)
```

A and B are independently parallelizable (different files; the only
crossing is in `types.ts` + the extension — commit A there first).

## Open decisions (to be clarified in the B0/A0 probes)

| # | Question | Impact |
|---|---|---|
| 1 | Bing: `count`/pagination behavior on page 1 | A3 numResults mapping |
| 2 | Bing: consent banner in the profile? | A3 handleConsentPage yes/no |
| 3 | Bing: time-filter param shape (ez1–ez5 vs. qft) | A3 timeRange mapping |
| 4 | DDG AI: Assist rate in the probe set | B1 DuckAssist vs. Duck.ai primary |
| 5 | Duck.ai: finish signal of the streaming answer | B1 poll logic |
| 6 | DDG AI: anomaly-challenge frequency on duckduckgo.com (JS SERP) | B1 graceful-degrade sharpness |

## Risks

- **DDG challenge on duckduckgo.com**: the html endpoint had been
  throttled by IP address; the JS page could be too → canary +
  partial result like DDG; broker stealth profile helps.
- **DuckAssist coverage**: not every query gets an Assist module
  → deliberately a "not found" partial result (analogous to Google:
  "not every query has an AI Overview"), NOT an error.
- **Bing ad blocks**: `b_algo` contains ad noise → ad filter in the
  kernel (stats.ads counts along).
- **Reference generalization** (A1) is the only existing code path
  that new engines touch → secure test coverage in
  `engines.test.ts` BEFORE A2.