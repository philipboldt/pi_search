# Plan: Bing filler repair (s1 diagnosis → s2 guard → s3 retry → s4 review)

As of: 2026-12-21, diagnosis step s1 — **s2/s3 implemented (see §6)**.
Repo `C:/Users/phili/pi_search`.

## 0. Symptom (findings legend)

pi_search's Bing lane delivered for `Elon Musk News` (timeRange week) **status ok,
10 results, 0 relevance**: correct `doc.title` + correct `input[q]`, but
foreign `li.b_algo` results (GMX/ComputerBase/Thunderbird/…). The filler
varies PER LOAD (Adam&Eva Moden, Yahoo Mail, Google Maps, Porsche,
Facebook, Amazon Prime, Porn-Games, YouTube). The final URL carries
`rdr=1&rdrig=…` everywhere. Decisive so far: not filters/qft/count (titanic +
count30 correct), not the browser profile; without `count=30` → Turnstile wall
(A0 finding, docs/archive/plan-bing-ddg-ai.md).

Signaling gap in the code: `bingEngineRun()` (src/search.ts line 464) reports
only `canary=drift` or 0 results as a note. Filler SERPs parse with
`canary=ok` + 10 results → **no note, level ok, health success, no
fallback trigger**. The quality guard (s2) closes exactly this gap.

## 1. Probe matrix (tools/probe-bing-filler.ts, live, 2026-12-21)

Throwaway script (pattern test/debug-bing-musk.ts): per cell finalUrl + top-3
`li.b_algo` titles; news vertical with markup dump. Modes: full matrix, `second`,
`third`, `fourth`, `fifth` (target cells). queries:
Q1 `Elon Musk News` (week), Q2 `elon musk spacex fusion`, Q3
`Elon Musk Tesla Aktie`, Q4 `titanic cast` (control), Q5
`Bundesliga Tabellenstand` (week, fresh DE news query).

| Cell (variant) | Q1 | Q2 | Q3 | Q4 | Q5 |
|---|---|---|---|---|---|
| **base** (count=30, mkt, setlang, filters) | ✓ (4/4 loads) | ✗ Filler (5 loads, all different) | ✗ Filler (5 loads, all different) | ✓ (5/5) | ✓ (3/3) |
| a `&form=QBLH` | ✓ | – | – | | |
| b `&sc=1` | ✓ | ✗* | ✗ (Telefonbuch) | | |
| b `&qs=ns` | ✓ | **✓** (Wikipedia×2 + GALA, 3/3 Overlap) | **✓** (like Q2) | | ✓ |
| c `mkt=en-US` | ✗ Filler ×2 (Reddit/Mbonyi, Google Maps ×3) | | | | |
| d `count=20` | ✓ | | | | |
| e Query-Lowercase | ✓ | | | | |
| f News-Vertical `bing.com/news/search` | **b_algo=0, 19× `div.news-card`** | | | | |

\* Q2+sc=1 was eaten by connectivity drops; Q2 was filler under base in 5
different loads — qs=ns was the SINGLE PROVEN FILLER KILLER.

**Filler title evidence** (for fixture tests, s2/F):
- Q2: „Windows Media Player ruft keine CD Albuminfos mehr ab…", „Kapverden:
  Währung, Zahlmittel und Geldwechsel", „Florida A&M University",
  „Startseite | Bundesagentur für Arbeit".
- Q3: „Ako funguje vrátenie peňazí… Temu", „Cyberpunk 2077 General
  Discussions", „Netflix in South Africa / MyBroadband", „eBay - Login"
  (b_algo=1!), „Telefonbuch Hattingen".
- Q1 (earlier rounds): GMX/ComputerBase/Thunderbird, Adam&Eva, Yahoo Mail,
  Google Maps, Porsche, Facebook, Amazon Prime, Porn-Games, YouTube,
  „SaintMeghanMarkle - Reddit", „Best of Israel Mbonyi Mix".
- **Correct references**: Q4 = IMDb Full cast / Wikipedia / TMDB (5/5),
  Q1 = tagesschau/DIE ZEIT, Q5 = bundesliga.de/kicker, qs=ns Q2/Q3 =
  Elon-Musk-Wikipedia/GALA.

**News vertical markup** (dump cell 12/13): no `li.b_algo`, instead
`div.news-card.newsitem.cardcommon` with `data-title` (title), `data-url`
(target URL, MSN redirect with ocid=BingNewsVerp), `data-author` (source),
`title` attribute (same text as data-title). 19 cards, ordering
verifiable offline — the parser would be trivial, but a SEPARATE kernel.

### 1.1 Side finding: connectivity roulette (diagnosis infra, NOT a product bug)

- `net::ERR_CONNECTION_CLOSED/RESET` started kicking in at ~8–9
  consecutive navigations per browser session and then stuck (recovery via
  `closeBrowser()`+reconnect+warmup didn't help; curl stayed 200 throughout).
- A session's first hit gets dropped regularly → warmup nav needed.
- The running broker daemon had a **HeadlessChrome/159 UA**
  (`/json/version`); broker default is headless (`parseHeadless`: opt-out
  via GOOGLESEARCH_HEADLESS=0). A headed restart of the broker reduced the
  drops measurably but didn't eliminate them entirely (reputation fallout
  of today's ~90 probe navigations from one IP).
- Consequence for s2/s3: probe cells need retry+warmup; in the product it's
  a one-off run per search — a different regime.
- learnings for the script: tsx ≥ 4.21 minifies EVEN inside the
  `page.evaluate` payload every named function into `__name(…)`
  (ReferenceError in the browser) → payload without inner functions (only
  inline for loops); `process.exit(0)` in finally swallows stacks → per-cell catch.

## 2. webaio reference (test-artifacts/pi-webaio)

- `src/search.ts:317 parseBingResults()`: identical selectors to our
  `bingDom.ts` (`li.b_algo`, `h2 a`, ck/a `u=a1` decode via Buffer base64,
  `.b_caption p`), bing.com domain filter out. **NO filler/relevance
  heuristic in the parser** — webaio wouldn't know about the filler either.
- Fetch: plain `https://www.bing.com/search?q=…`, `maxRetries: 0`,
  per-engine deadline (lines 1298–1340). No news intent, no vertical.
- Failure semantics (lines 1400–1440): HTTP ≥ 400 / timeout / **`parsed.length
  === 0` → `recordEngineFailure(…)`**; filler with 10 results = SUCCESS.
  Health store identical to our ported pattern (threshold 2, 10 min).
- `src/bm25.ts:179 tokenize()`: lowercase, punctuation strip
  (`[^a-z0-9\-_\s]` — umlauts fall OUT, not normalized!), split,
  `minTermLen=2`, stopword set. Only a ranking bonus (RELEVANCE_WEIGHT small,
  `scoreAndRankResults` line 764), no gate. → Tokenizer TEMPLATE for our
  guard, but umlaut normalization + substring rule must be added.
- `rankEngines()` reorders engines by reliability statistics — our
  counterpart is the health store (already ported).

Reference verdict: webaio offers **no** filler precedent — the guard is
new build; only the tokenizer is a reusable idea.

## 3. Design decisions

### (A) Root-cause hypothesis/hypotheses

| # | Hypothesis | Evidence | Assessment |
|---|---|---|---|
| H1 | **Bing-side SERP FILL**: for intent-ambiguous queries (person/entity + modifier, no vertical signal) Bing fills the `li.b_algo` slots server-side with foreign popular pages. State is query- AND load-dependent. | Filler varies per load (Q2: 5 different, Q3: 5 different); doc.title/input[q] correct (Bing "knows" the query); `qs=ns` flips Q2/Q3 from filler to entity-relevant (3/3) → it's a query CLASSIFICATION state that URL params influence; control Q4/Q5 never affected. | **Primary.** Not client-side repairable (no param force-fix proven) → guard + retry. |
| H2 | **Bot suspicion amplifies FILL + throttle**: HeadlessChrome UA + hard direct-URL navigation without typing. | Broker default headless (UA HeadlessChrome/159); headed restart reduced ERR_CONNECTION_CLOSED; filler roulette was present at all times under headless. | Secondary/contributing. Product run is 1 navigation/search (different load); UA switch is broker config, not a search-path topic. Note it, don't fix it now. |
| H3 | ~~rdr=1&rdrig=~~ filler signal | `rdr=1` appears ALSO on correct SERPs (Q4 5/5). | Rejected. |
| H4 | ~~filters/qft/count~~ | titanic + count30 + ez2 correct; count20 = like count30. | Rejected (A0 finding confirmed). |

**Recommendation**: H1 as the working assumption. The guard (B) detects the
state independently of the cause; the retry (D) uses `qs=ns` as the only
proven flip lever.

### (B) Quality guard: filler detection via query-term overlap

New module `src/bingQuality.ts` (node-side, PURE, no browser — like
dedupe.ts testability):

1. **Tokenizer** (identical on both sides):
   - Lowercase; umlaut expansion `ä→ae, ö→oe, ü→ue, ß→ss` (BOTH sides —
     "Schön" ↔ "Schoen" then matches; webaio warning: their strip just
     drops umlauts).
   - Punctuation strip (everything except `[a-z0-9\s-]` after expansion),
     split on whitespace.
   - **Single-char terms out** (`length < 2` — otherwise "a" matches everything).
   - **Stopwords** out: small DE+EN list (der/die/das/und/oder/für/mit/
     dem/den/ein/eine/eine/… + a/an/the/and/or/of/to/in/on/for). If ONLY
     stopwords remain (query "und der") → guard does NOT run (no
     distinguishable signal; false-negative preference).
2. **Match rule**: substring (`titleNorm.includes(term)`) — covers
   compounds/suffixes ("aktie" ⊂ "aktien", "musk" ⊂ "muskokarte").
3. **Score**: `hits` = number of top-3 titles with ≥ 1 query-term hit;
   `ratio = hits / min(3, results.length)`.
4. **Threshold**: `isFiller = ratio < 1/3` (i.e. ≤ 1 of 3 results hits).
   Rationale from the s1 data: correct SERPs score **≥ 2/3** (Q1 3/3 in
   4 loads, Q4 3/3 in 5 loads, Q5 3/3, qs=ns 3/3); all 12+ observed
   filler loads = **0/3**. 1/3 is the gray zone → treat as filler
   (false-positive cost = 1 retry navigation; false-negative cost =
   garbage goes out as a result — asymmetric in favor of the guard).
5. **Guard conditions**: only if `results.length >= 3` AND the tokenizer
   yields ≥ 1 term (otherwise not judgeable → not filler).

Export: `tokenizeTerms(text): string[]`, `fillerRatio(query, titles): number`,
`isFillerSerp(query, titles): boolean` (+ threshold constant).

### (C) Signaling: note + degraded path

- `bingSearch()` (src/bing.ts) computes AFTER the extraction
  `filler: isFillerSerp(query, results.map(r => r.title))` and returns it in
  the `BingSearchResponse` (new field `filler: boolean`; the retry logic
  see D also lives there).
- `bingEngineRun()` (src/search.ts) attaches the note when `filler=true`:
  `bing: Filler-SERP erkannt (N/3 Top-Titel mit Query-Terminen)` — pick the
  wording so that it triggers BOTH the retry and the health path.
- **ZERO_HIT_DRIFT_RE** (src/provider.ts line 159) extended:
  `/(?<!\d)0 Treffer|Selector-Drift|Filler-SERP/i` → so that
  `classifyFallback()` ("degraded: <note>" → fallback trigger) AND
  `outcomeFailureReason()` (→ health-store failure counting, threshold 2 →
  cooldown) see the filler as a failure. One regex tweak + tests in
  test/provider.test.ts.
- `classifyStatusLevel()` (status.ts) already upgrades non-deferred notes
  generically to degraded — no change needed.

### (D) Retry strategy

- Where: `bingSearch()` after the first extraction pass.
- Trigger: `filler === true` AND `deadline.remainingMs() > RETRY_FLOOR_MS`
  (proposal **12 s**: the second navigation needs goto(≤20 s cap,
  phase-capped) + wait + extract; under 12 s remaining the second attempt is
  more risk than benefit — then pass note + degraded through). Without a
  deadline controller (direct call without D2) → retry allowed (fixed budget).
- **Variant: `&qs=ns` on the retry URL** (the only filler killer proven in
  s1: Q2/Q3 base=filler → qs=ns=3/3 relevant; Q1/Q5 under qs=ns unchanged
  correct — no regression damage observed). Alternatives (form=QBLH, sc=1,
  count=20) showed identical behavior to base on Q1 — no evidence of flip
  effect; Q2/Q3 stayed filler under sc=1.
- **Max 1 retry.** Second attempt filler → note (with the ratio of the
  second attempt) + degraded; NO infinite loop, no variant cartesian.
- Retry note vs. health: the retry runs INSIDE one engine run → health
  sees only the final result (filler after retry → failure). Deliberate:
  one run = one Bing lane assessment.

### (E) News vertical route: NO (v1), documented as an option

- Markup understood (data-title/data-url/data-author, 19 cards) — the parser
  would be trivial (~30 lines of kernel + fixture).
- BUT: `qs=ns` on the main route already delivers news/entity-relevant
  results (s1 cells 13/14); the vertical brings its own kernel, its own
  canary, its own degrade path, its own tests + a second URL shape in the
  snapshot/HTML report. Effort/benefit poor for v1.
- **Open for s3**: if the retry keeps letting filler through in live tests,
  the vertical is the clean second dice joker ONLY for news-intent queries
  (timeRange set OR a "news" term in the query).

### (F) Test plan

1. **test/bing-quality.test.ts** (new, s2):
   - Tokenizer: umlaut expansion (both sides), single-char out,
     stopwords, substring/compounds ("aktie" ⊂ "aktien"), empty string.
   - Guard threshold: 0/3 → filler, 1/3 → filler, 2/3 → ok, 3/3 → ok;
     results < 3 → not judgeable (false); only stopwords → false.
   - **Fixture titles from the s1 debug logs**: filler sets (Media Player,
     Kapverden, Temu, Cyberpunk, FAMU, BA, eBay-Login, Telefonbuch,
     MeghanMarkle-Reddit, Mbonyi/YouTube, Google Maps, Adam&Eva) each against
     their query → true; correct sets (Titanic IMDb/Wikipedia/TMDB,
     tagesschau Elon Musk, kicker Bundesliga, Wikipedia/GALA) → false.
2. **test/provider.test.ts** (s2): ZERO_HIT_DRIFT_RE matches
   "bing: Filler-SERP erkannt (0/3 …)" → classifyFallback trigger
   `degraded: …` + outcomeFailureReason ≠ null; negative test:
   deferred/drop notes still don't trigger.
3. **test/bing.test.ts** (s3, retry): retry path with stub page (pattern of
   the existing fixture tests via headless Chromium + setContent): first
   DOM = filler fixture, second = correct fixture → 2 navigations,
   qs=ns in the second URL, final result ok; budget gate: deadline with
   < 12 s remaining → no retry, filler note through.
4. **Live smoke** (s4): `Elon Musk News` week + `elon musk spacex fusion`
   + `titanic cast` against the headed broker.

## 4. Open questions for s2/s3

1. **Q2/Q3 qs=ns result quality**: Wikipedia/GALA star portraits instead
   of real "spacex fusion"/"Tesla Aktie" results — overlap ✓, intent hits
   unclear. Is that enough as "not filler", or should the retry check
   additionally allow a second draw (same URL, different load)?
   Data: Q2/Q3 were NEVER correct under base in 5+5 loads → a re-draw
   under base was hopeless; qs=ns is the only proven flip.
2. **Where the guard field goes**: `filler: boolean` in the BingSearchResponse
   vs. in `BingParseStats`? (Proposal: own field — stats are DOM counters.)
3. **Note wording**: must contain "Filler-SERP" (regex anchor) — exact
   wording + ratio figure to be fixed in s2.
4. **Stopword list**: DE+EN minimal set to be fixed in s2 (proposal ~25
   terms), maintenance location = bingQuality.ts constant.
5. **Broker UA (H2)**: the headless default can be assessed separately
   (GOOGLESEARCH_HEADLESS / broker flag) — NOT dragged INTO this plan;
   backlog note for the s4 docs.
6. **Connectivity roulette**: only affected the fast-navigation
   diagnostics. Product regime (1 nav/search) unchanged — but if the s3
   live smokes see ERR_CONNECTION_CLOSED: warmup nav + retry in the
   script, not in the product.

## 5. Artifacts

- `tools/probe-bing-filler.ts` — throwaway probe (modes: none/second/third/
  fourth/fifth; warmup/recovery/throttle-aware).
- Logs: /tmp/probe-bing-filler{3..13}.log (diagnosis rounds).
- Commit: plan doc + probe script (s1).
## 6. Implementation status s3 (2026-12-21)

### s2 — Quality guard (commit 283b223)

- Module **`src/serp-quality.ts`** (not the §B name `bingQuality.ts` —
  browser-/playwright-free like urls.ts/consensus.ts): `tokenizeTerms()`
  (umlaut expansion BOTH sides, single-char out, 28 stopwords DE+EN in
  expanded form, dedupe), `serpRelevance()` (`{hits, checked,
  ratio, judgeable}`), `isFillerSerp()`. Threshold as integers:
  `hits × 3 ≤ checked` — 0/3 AND 1/3 → filler (s1 data: correct SERPs
  ≥ 2/3 in 15/15 loads, all 12+ filler loads 0/3).
- **No `filler` field in the BingSearchResponse** (open question 2): the
  note is built by the extracted pure function `bingDegradeNotes(query, res)`
  in src/search.ts (exported) from `serpRelevance` over the top titles.
  Note wording (open question 3): `bing: Filler-SERP erkannt (n/3
  Top-Titel ohne Query-Bezug)` — n = checked − hits.
- `ZERO_HIT_DRIFT_RE` (provider.ts) extended by `|Filler-SERP` →
  classifyFallback() + outcomeFailureReason() see the filler as a
  failure; health store without code change (generic threshold 2).
- Tests: test/serp-quality.test.ts (12, incl. real s1 fixture titles)
  + 1 in test/provider.test.ts.

### s3 — qs=ns retry (second attempt)

- **Location/variant as in §D**: retry in src/bing.ts — `runBingSerp()`
  (exported, page injectable: wiring tests with route
  interception; `bingSearch()` stays the newPage()/close() shell).
  One attempt = `loadBingSerpAttempt()` (goto → consent → wait → kernel);
  after the first attempt `bingQsNsRetryDecision()` decides (pure,
  exported): filler (serpRelevance) AND remaining deadline ≥
  `BING_RETRY_MIN_REMAINING_MS` (12 s, §D proposal; pattern
  PAGE_BUDGET_FLOOR_MS/ASSIST_RETRY_MIN_REMAINING_MS) → second attempt
  on THE SAME page with `buildBingUrl(…, { qsNs: true })` (`&qs=ns`).
  Max 1 retry; without deadline (direct call) → fixed budget, retry
  allowed; second attempt cut off by the deadline → first attempt stays.
- **Response field `qsNsRetry: "none" | "attempted" | "skipped"`** —
  results/canary/html come from the second attempt on "attempted".
  The health store sees only the final result (§D: one run = one
  lane assessment).
- **Notes** (bingDegradeNotes(), third argument `qsNsRetry`): only if the
  (possibly second) attempt is still filler — `attempted` → retry note
  `bing: Filler-SERP → Retry mit &qs=ns gefahren (max. 1 Wurf)` BEFORE the
  filler note (ratio of the SECOND attempt); `skipped` → budget note
  `… qs=ns-Retry übersprungen (Restbudget < 12000 ms)` + filler note.
  Both wordings carry the anchor "Filler-SERP" → the same
  failure semantics. Clean second attempt → no note (good results,
  level ok). Drift/0-results after retry keep their precedence.
- **Tests**: test/bing-retry.test.ts (8): URL building, decision
  matrix (filler/clean × deadline over/under/none), note chains,
  classifyFallback/outcomeFailureReason wiring, 4 browser-side
  runBingSerp() tests with route interception (filler→retry→clean,
  budget gate skipped, first attempt clean, filler stays).

### News vertical (§E): deliberately rejected (v1)

- The s1 sign-off was conditional ("if the retry keeps letting filler
  through in live tests"). The s3 live smoke (tools/smoke-bing-retry.ts,
  throwaway script; Q1 "Elon Musk News" week ×2, Q2 "elon musk spacex
  fusion" week, Q3 "Elon Musk Tesla Aktie" week, each broker path)
  delivered **correct SERPs each time without retry** (qsNsRetry "none",
  no notes; Q2/Q3 even with Wikipedia/GALA results under base —
  the fill is load-dependent, the product regime 1 nav/search rarely
  sees it). The condition for the re-open ("retry lets filler
  through") is therefore **not met** → §E verdict stands:
  NO news vertical in v1. Re-open only if future smokes
  let filler through despite the retry (then: div.news-card kernel, ~30
  lines, own canary/degrade path — s1 markup finding §1f).

### Live smoke s3 (Bing-only, no Google budget)

- Direct script (runBingSerp, broker path): 4 runs, all qsNsRetry
  "none", notes [] — Q1: Handelsblatt/tagesschau/ZEIT/RND/Google
  News; Q2+Q3: de-/en-Wikipedia + GALA.
- pi_search tool shape (`engines: ["bing"]`, timeRange week,
  cacheTtlMs 0): Bing section **10/10 relevant titles**, status ok,
  no notes, one bing-navigate attempt (291 ms engine wall time).
- The retry path itself didn't run live via a filler trigger
  (a filler load didn't occur in these smokes) — it is proven
  browser-side via route interception (test/bing-retry.test.ts):
  filler first attempt → qs=ns second attempt → correct results.
