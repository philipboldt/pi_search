# project.md — Googlesearch

Extensive project documentation: architecture, DOM/Google knowledge, issue chronology,
competitive research and learnings. As of: Bing + DDG-AI (2026-12-20,
Bing as the third engine A0–A4, DuckDuckGo AI search B0–B2 — `plan-bing-ddg-ai.md`);
before that doc triage V7 (2026-12-18, module table brought up to the V state), telemetry-log
fix (2026-12-14), headless work H1–H4 (2026-12-13), latency work L1–L8,
broker architecture S1–S10 (`82f6377`).

---

## 1. What is Googlesearch?

A **Pi coding-agent extension** that drives Google search and Google AI search through
a **visible, real Chrome** (Playwright, persistent profiles, stealth)
and parses the SERP in the browser. No API key, no scrapingBee, no
headless-fingerprint problem.

**Core idea:** Google blocks mostly *headless browsers* and *HTTP clients*,
not *Chrome*. A full-fledged Chrome with its own profile, a realistic
viewport size, human scroll/click patterns and a warmup visit of the
homepage behaves like a normal user for Google's bot detection.

**Two tools** (Pi extension):

| Tool | Purpose |
|---|---|
| `pi_search` | Classic web search: title, URL, snippet (≥10 results), optional AI Overview |
| `pi_ai_search` | Just the Google AI summary (AI Overview) |

Plus the slash commands `/psearch` (trigger a search) and `/cache` (cache status).

---

## 2. Architecture

```
┌─────────────────────────────────────────────────────────────┐
│ .pi/extensions/pi-search.ts       (Pi integration)          │
│   pi_search / pi_ai_search / /psearch / /cache              │
└──────────────┬──────────────────────────────────────────────┘
               │
┌──────────────▼──────────────────────────────────────────────┐
│ src/search.ts        orchestrates one complete search run   │
│   Browser → Navigate → Parser → Deferred → Persist          │
│   (no global state; one page per search)                    │
└──────┬───────────────┬───────────────┬──────────────────────┘
       │               │               │
┌──────▼──────┐ ┌──────▼──────┐ ┌──────▼──────────────────────┐
│ parser.ts   │ │ persist.ts  │ │ browser.ts                  │
│ + parserDom │ │ Cache +     │ │ Broker-first:               │
│ .ts (DOM)   │ │ Snapshots + │ │  ensureBroker() → Daemon    │
└─────────────┘ │ upgradeSnp  │ │  → connectOverCDP()         │
                └─────────────┘ │ + Fallback: local launch    │
                                └──────┬──────────────────────┘
                                       │ connectOverCDP (page per search)
┌──────────────────────────────────────▼──────────────────────┐
│ CDP broker daemon  (tools/broker.ts + src/broker.ts)        │
│   keeps the Chrome alive (launchPersistentContext +          │
│   stealth args, port file .profile/cdp.json, health         │
│   :9333/json/version, idle-close 5 min without client       │
│   pages)                                                    │
│   18 parallel searches = 18 pages in the same warm browser  │
└─────────────────────────────────────────────────────────────┘
```

**Broker-first (S1–S3):** `getBrowserContext()` makes sure the broker is up
(`ensureBroker()`: alive? → URL : detached spawn + poll until the health endpoint)
and connects via `connectOverCDP()` — every process gets its
own connection, every search its own **page** in the same warm browser.
If the broker is unreachable/unspawnable (Chrome missing, port occupied), the
old path kicks in: a local `launchPersistentContext` as fallback (identical
launch options via `sharedLaunchOptions()`, own browser = cold start).
`brokerWasCold()` controls whether `throttleSearch()` (8–25 s) runs at all.

### Modules

| File | Responsibility |
|---|---|
| `src/search.ts` | Orchestrator: one complete search run — broker connection (page per search, no global lock anymore), navigation (`stealth: "balanced"` = direct URL `/search?q=` as primary path, `"human"` = home + typing; `deadlineMs` = total budget with phase caps + partial result on timeout), CAPTCHA wall, parse, persist, cold-start throttle, deferred dispatch, diagnostic artifacts on failures. Holds the phase wiring (timings via `phases.ts`, step/abort via `runtime.ts`); domain knowledge lives in the modules below (status semantics → `status.ts`, goto mapping → `goto.ts`, deferred registry → `deferred.ts`, lifecycle entry for runners → `lifecycle.ts`) |
| `src/status.ts` | SSOT of the status semantics (V1): `GOTO_DEFERRED_NOTE_RE` (single source), `classifyStatus()`, cache-hit smoothing (`smoothStatus`/`smoothEngines`), note builder (deferred/unresolved/dropped/canary/deadline) — browser-free, used by `engines.ts`/`persist.ts`/`search.ts` |
| `src/goto.ts` | Goto/result mapping (V3): `mapParsedResults()` (Q1), `phase1CandidateHrefs()` (Q2 scope), goto phase-1 orchestration (`resolveGotoPhase()`), `NUM_RESULTS_MAX`/`GOTO_PHASE1_CAP_MS` — browser-free (fetches stay in `resolveGoto.ts`) |
| `src/dedupe.ts` | Domain dedupe (Q1): max. 2 results per domain, node-side in the mapping (after goto phase 1, before the numResults slice) |
| `src/lifecycle.ts` | Lifecycle entry layer for CLI/tool runners (V4): `registerShutdownHooks()`, re-export of `waitForDeferredResolutions()`/`getDeferredStats()` (owner: `deferred.ts`) — `search.ts` is a pure search orchestrator |
| `src/runtime.ts` | Browser-/playwright-free runtime helpers (V5): `sleep(ms, signal)`, `raceAbort()`, `makeStep()` factory, `combinedSignal()` (extracted from `duckduckgo.ts`, A3) — the three times-existing edge duplicates (broker/resolveGoto/duckduckgo) converge here |
| `src/domKernel.ts` | DOM-evaluate kernel (V6): shared conventions of the page.evaluate kernels (erasable-only, **function declarations only** — arrow functions get `__name` expressions in the body with tsx ≥ 4.21, which the scrub doesn't hit) + `__name` scrub as SSOT for `parser.ts`/`parserDom.ts`/`ddgDom.ts`/`bingDom.ts`/`ddgAiDom.ts` — never itself evaluate-serialized |
| `src/aiSearch.ts` | AI search: query as prompt, wait for the streamed AI-Overview text end, >250 chars. The `engine` dispatch (`google` \| `duckduckgo`) sits in the extension layer (B2) |
| `src/engines.ts` | Parallel engine orchestration (D2): `parseEngines()` + `orchestrateEngines()` (Promise.allSettled, section merge, reference/degrade rules); `EngineId` = `google` \| `duckduckgo` \| `bing` (A1) — browser-free, testable with stub runners |
| `src/duckduckgo.ts` | DDG engine (D1): own page on `html.duckduckgo.com/html/`, own PhaseTracker with `ddg-` prefix |
| `src/ddgDom.ts` | DDG DOM extraction (D1, erasable TS): `.result` blocks, ad detection, uddg decode |
| `src/bing.ts` | Bing engine (A3): own page on `bing.com/search`, **always `count=30`** in the query param (deterministically bypasses the Cloudflare Turnstile interstitial; does NOT control the result count — the page always renders 10 organic), `mkt`/`setlang` from `language`, time filter via `filters=ex1:"ezN"`, own PhaseTracker with `bing-` prefix. Since the Bing filler repair: `runBingSerp()`/`loadBingSerpAttempt()` split (page injectable), **qs=ns retry** on detected filler SERPs (`bingQsNsRetryDecision()`, max 1 retry, floor `BING_RETRY_MIN_REMAINING_MS` = 12 s), observable `qsNsRetry` on the response |
| `src/serp-quality.ts` | Bing filler guard (browser-free): query tokenizer (umlaut expansion, stop words, substring match for compounds) + `isFillerSerp()` — filler ⇔ ≤ 1/3 of the top-3 titles match query terms (s1 data: correct SERPs ≥ 2/3, filler always 0/3); note path `bingDegradeNotes()` in `search.ts` → `ZERO_HIT_DRIFT_RE` → classifyFallback/health |
| `src/bingDom.ts` | Bing DOM extraction (A2, erasable TS): `li.b_algo` blocks (always 10), ad/algo filter (`data-isalc`, ad badge), ck/a-redirect decode (`u=a1` base64 → target URL; all `h2 > a` hrefs are redirect wrappers), canary `li.b_algo` |
| `src/ddgAi.ts` | DuckDuckGo AI search (B1): DuckAssist answer module in the JS SERP as the primary source, Duck.ai chat as fallback; miss (empty answer) → one retry, then partial result `summary: null` instead of a run (isError with reason); 30-s deadline |
| `src/ddgAiDom.ts` | DDG AI DOM extraction (B1, erasable TS): `[data-testid="duckassist-answer-content"]` (busy semantics via `aria-busy`) + assistant-message selectors for the chat fallback; poll kernel |
| `src/deadline.ts` | Hard-deadline controller (L4): remaining budget, phase caps, cutPhase note (partial result instead of a run) |
| `src/phases.ts` | Latency profiling (L1): PhaseTracker → `phaseTimings`/`wallTimeMs` |
| `src/deferred.ts` | Deferred job registry: background resolution of held /goto tokens + stats |
| `src/navigate.ts` | Navigation to the results page (stealth modes: direct URL vs. home + typing) + captcha recovery ladder |
| `src/serp.ts` | SERP readiness poll, scroll fastpath (L2), renderability check |
| `src/parser.ts` | Parse orchestration: invoke the DOM kernel via `page.evaluate()` + post-processing (`__name` scrub via `domKernel.ts`) |
| `src/parserDom.ts` | **The SERP parser** (erasable TS since R4, runs *in the browser* via `page.evaluate`; kernel convention via `domKernel.ts`) |
| `src/resolveGoto.ts` | Node-side `/goto` resolution (`redirect: "manual"` + Location header, Chrome-profile cookies): phase 1 `resolveGotoTargets()` (immediate questions, 4 parallel, < 10 s) + `resolveDeferred()` (round/slack/mop-up logic for held tokens) |
| `src/browser.ts` | Browser lifecycle: **broker-first** (`getBrowserContext()`: `ensureBroker()` → `connectOverCDP`, connect singleton, `brokerWasCold()` flag), fallback `launchPersistentContext`, warmup (homepage visit, scroll, consent), idle-close 5 min (client = disconnect); headless hardening (H2) runs via `sharedLaunchOptions()` |
| `src/broker.ts` | CDP broker wiring: port file `.profile/cdp.json`, health check (`/json/version`), `ensureBroker()` (detached spawn + `cold` flag), `connectToBrokerBrowser()` (stealth InitScript **per client**), `stopBroker()` |
| `tools/broker.ts` | **The daemon** (`npm run broker`): `launchPersistentContext` + `--remote-debugging-port`, port precheck (spawn-race protection), idle-close 5 min without client pages, SIGTERM/disconnect shutdown |
| `src/stealth.ts` | Launch args + init script: `navigator.webdriver`, `window.chrome` emulation, plugins, languages, Permissions API, `--disable-blink-features=AutomationControlled`; **headless hardening (H2):** UA override without the „HeadlessChrome" token (Playwright context option → `sec-ch-ua` follows via client-hint metadata) + `--window-size` |
| `src/human.ts` | Viewport jitter (1280–1920 × 720–1080), reading pauses, stepwise scrolling, mouse approach before clicks, character-by-character typing |
| `src/captcha.ts` | `/sorry` detection + reCAPTCHA checkbox with a human mouse approach, retry ladder |
| `src/rateLimit.ts` | Random lockout time 8–25 s (anti-frequency signature) — **cold start only** now (S3); the offset between parallel searches is handled by the runner via stagger |
| `src/errors.ts` | `GoogleSearchError`, `CaptchaError`, `ProfileLockError` |
| `src/paths.ts` | Path anchor: package root (not CWD!) + `GOOGLESEARCH_HOME` override — important because the extension can run globally from `~/.pi/agent/extensions/` |
| `src/log.ts` | **Telemetry log** `searchLog()` → `.cache/search.log` (rotation ~1 MB, errors are swallowed). Replaces `console.error()` in `src/`: the extension runs **inside the Pi TUI process**, stderr writes straight into the terminal and overpaints the TUI rendering (among others the deferred job that keeps running after the tool return: `[goto] done 2/9 (+7 pending)`) |
| `src/persist.ts` | Cache LRU (100 queries): snapshots (`.html` + `.json`) per query + timestamp; TTL → identical queries without a Google visit; `upgradeSnapshot()` writes deferred successes (deep links) into a snapshot JSON later |
| `src/types.ts` | `SearchResponse`, `SearchResult` (+ `gotoHref`), options |

### Central invariants (built this way on purpose)

1. **`parserDom.ts` is erasable TypeScript without external references.**
   `page.evaluate()` serializes only *this one function*. Module-scope helpers,
   TS-transpilation leftovers (`__name` wrapping!) and imports don't exist in
   the page. The shared kernel convention (erasable-only, one
   kernel export per engine, `__name` scrub) is SSOT in `src/domKernel.ts`.
   → The `normText()` definition sits **inside** the kernel.
   → The kernel source is scrubbed via `fn.toString()` before it goes into
   the page (`scrubKernel()`/`stripNameHelpers()` in `domKernel.ts`).
2. **One browser profile = one user.** The profile is never shared; the setup
   is protected by the connect singleton + the daemon's port precheck (spawn race).
   Two **local launches** against the same profile still fail on
   `ProfileLockError` (fallback path).
3. **Paths anchored to the package, not to the CWD** (`paths.ts`), otherwise every
   project gets its own profile + cache.
4. **The browser stays warm** between searches (daemon idle-close only after
   5 min without client pages; client idle timer = disconnect, not close),
   but is explicitly terminated on failures — no orphaned Chrome with
   a blocked profile.
5. **Stealth InitScript per CDP client.** `connectOverCDP()` doesn't share
   init scripts between clients — `connectToBrokerBrowser()` (and the
   runner at connect time) adds `stealthInitScript` itself, otherwise the
   `navigator.webdriver` patching doesn't run per connection.
6. **Deferred resolution is best-effort.** The background job (round logic
   with a 400-s budget) dies with the process — open cache upgrades are
   lost. Runners (`validate:bundesliga`, `test/live.ts`) await
   `waitForDeferredResolutions()` before they end.

### Deferred/goto resolution (S4–S6)

Foreground = **phase 1 only**; held tokens move non-blocking into a
background job that upgrades the cache snapshot JSON on success:

```
Phase 1 (foreground, < 10 s)               Background job (non-blocking)
──────────────────────────────            ────────────────────────────────────
dedupe /goto hrefs                        held tokens (dueAt = delay named in
  ├─ 302 + Location → target                 the interstitial + margin)
  ├─ Interstitial (delayMillis) ────►    round logic (max. 4 parallel, slack
  ├─ Refusal (Location → /sorry)          from round 2, mop-up, budget 400 s)
  │   → cite fallback                     └─ onResolved(href, link)
  └─ else → cite fallback                upgradeSnapshot(jsonPath, resolutions)
answer IMMEDIATELY:                        → next cache hit delivers
  resolved targets (resolvedVia: "goto"),    deep links (resolvedVia: "goto"
  cite fallback + note „deferred"            in the cache JSON)

Best-effort: the job dies with the process → open cache upgrades
lost. Runners await waitForDeferredResolutions() before exit.
```

**Telemetry:** every `/goto` ask logs its outcome, phase 1 and the
deferred job each write one summary — since 2026-12-14 no longer via `console.error`
(TUI overpainting in Pi), but via `searchLog()` into `.cache/search.log`.

---

## 3. Search flow (step by step)

1. **Cache**: identical query < TTL? → return the snapshot from `.cache/google/`
   (including deep links possibly back-filled by deferred jobs).
2. **Connection**: `getBrowserContext()` — broker-first (`ensureBroker()` →
   `connectOverCDP`, connect singleton); fallback: local launch.
3. **Rate limit (cold start only)**: 8–25 s lockout if the broker was just
   spawned (or the fallback ran); warm = no throttle, the offset between
   parallel searches is handled by the runner via stagger.
4. **Page**: fresh profile → **warmup** (google.com homepage, scroll, consent
   click if needed, skipped if the NID cookie is present); then a new page.
5. **Navigation** to `google.com/search?q=…&hl=de` (+ `num` parameter depending
   on the mode).
6. **Bot walls**: `isCaptchaUrl` / `/sorry` / reCAPTCHA frame → detection +
   solve attempt with a human mouse (multi-stage ladder).
7. **Parse**: `page.evaluate(extractResultsFromDom, …)` → raw JSON
   (`results[]`, `aiOverview`), raw HTML + JSON into the cache.
8. **Deferred + cleanup**: held `/goto` tokens move into the background
   job (see §2); close the page (client disconnect, daemon stays
   warm), the idle timer keeps running.

---

## 4. Parser v2 — the DOM knowledge in detail

The state after the rewrite (commit `8d9e4ff`), replacing the legacy parser
(anchor scan + fetch heuristic + cite fallback).

### 4.1 Result block

```
div.wHYlTd.Ww4FFb.tF2Cxc[data-hveid]     ← one result block
└── div.yuRUbf                            ← URL/title group (the core element)
    └── a[jsname="UWckNb"]                ← title link
        ├── href="/goto?url=CAES…"        ← since June 2026 (possibly direct)
        └── <cite>scrapfly.io › blog › …</cite>   ← breadcrumb INSIDE the <a>
└── div[data-sncf]                        ← neighbor cell
    └── div.VwiC3b                        ← snippet
```

**Why `yuRUbf`?**

- Long-lived stable Google class — identical in practically **all** scraper
  ecosystems (serpapi/google-scraper, crawl4ai, scrapingbypass/google-serp-scraper,
  web-agent-master). It was the one anchor the entire ecosystem hung onto.
- **Sitelinks/sitelinks-to-sublinks don't carry their own `yuRUbf` result
  icon** with a `data-sncf` snippet cell → they exclude themselves *structurally*
  instead of via a text heuristic. That used to be a source of errors
  ("Diese Seite übersetzen" junk in the snippet).
- `data-sncf` = "search natural/normal content feature" cell: separates the
  snippet structurally from sitelinks/translate links.

### 4.2 URL resolution chain (per result, in this order)

1. **Direct HREF**: `http(s)://…` → done.
2. **`/url?q=`** (legacy redirect): decode.
3. **`/goto?url=CAES…`** → **in-page fetch** with `AbortSignal.timeout(8000)`,
   1 retry, **max. 4 parallel** (`mapLimit`): Google resolves the redirect in
   the browser context (same cookies/session as the SERP — an HTTP client
   from Node often gets 302 detours or errors).
4. **`cite` breadcrumb**: domain paths with `…` mid-segments
   (`https://scrapfly.io › ... › blocking`) → **origin only now**, otherwise
   fragment hits (`https://pypi.org/project` for `https://pypi.org/project/playwright`).

### 4.3 Text cleanup (snippets, AI)

- Remove noise: `"PyPI PyPI · Diese Seite übersetzen"`, `"4 Kommentare ·
  vor 8 Monaten"`, suffix patterns like `" · translate"`.
- AI Overview text historically starts with `": "` (label leak) → trim.
- `normText()` normalizes whitespace/`&nbsp;`/gaps.

### 4.4 Pass 2 — legacy fallback

Anchor scan over the old heuristic, **only if** pass 1 delivers nothing.
Rationale: if Google changes the layout again, we don't lose everything,
we at least fall back cleanly (instead of 0 results).

### 4.5 AI Overview

- Label detection (DE + EN): `Antwort des KI-Modus`, `Übersicht mit KI`,
  `AI Overview`, `KI-Übersicht`, `AI-Übersicht`, `KI-Zusammenfassung`.
- **Streaming gate**: text must be >250 chars visible before it's evaluated
  (the answer streams in over the first ~2–8 s; earlier you'd pick up half
  sentences).
- Label cleanup (`": "` prefix).

---

## 5. Issue chronology (diagnoses → fixes)

| # | Symptom | Diagnosis | Fix |
|---|---|---|---|
| 1 | 2 of 9 results lost, URL woes | Legacy parser: unguarded in-page fetch for `/goto` without timeout/retry; silent errors | Timeout 8 s, 1 retry, parallelism cap 4 |
| 2 | Snippet sniffer: `"PyPI · Diese Seite übersetzen"`, `"4 Kommentare · vor 8 Monaten"` | Heuristic caught translate links/sitelinks cells | Structural parse over `yuRUbf` + `VwiC3b` instead of text heuristic |
| 3 | URL from `<cite>`: `https://scrapfly.io › ... › blocking`, `https://pypi.org › project › playw…` | Google truncates breadcrumbs; `…` = unknown mid-segments | Mid-`…` → origin only; cite as last resort only |
| 4 | AI Overview starts with `": "` | Label node read along as text | Trim/label cleanup |
| 5 | AI Overview sometimes empty/half | Streaming not awaited | >250-char gate + waiting |
| 6 | `isGotoHref` false positives on foreign paths | Raw string comparison | `new URL(raw, location.href).pathname === "/goto"` |
| 7 | Fixture didn't match the real DOM | `<cite>` written outside the `<a>` | Fix: `<cite>` must sit **inside the title anchor** (like the real Google DOM) |
| 8 | New bot wall: **"Verifying your request"** + refresher | Google interstitial since ~2025/26 (searchapi analysis): "ungewöhnlicher Datenverkehr", loading animation + reload | *Diagnosed + researched* — code handling see backlog §11 |
| 9 | Parser DOM only runnable in the browser | `page.evaluate` serializes only the function; TS `__name` helpers + module helpers missing in the page | `parserDom.js` plain, helpers inline |
| 10 | **Too slow** (2026-12-13): 10–30 s+ per search; 18 parallel team-news searches practically impossible | 3 bottlenecks: ① `throttleSearch()` 8–25 s **per** search + browser launch per process, ② `resolveGoto` phase 2 as hold rounds up to a 400 s budget, ③ `withBrowserLock` serializes **all** searches globally (×18) | **S1–S10**: CDP broker daemon (warm, port file `.profile/cdp.json`, page per search) + broker-first with local-launch fallback + throttle cold-start only + deferred `/goto` (phase 1 foreground, background job, `upgradeSnapshot`) + parallel runner with 1.5-s stagger → **~13–22 s/search, 18/18 in ~40–50 s** |
| 11 | **`[goto] done 2/9…` lines overpaint the Pi TUI** (2026-12-14) | The extension runs **inside the Pi TUI process**: `console.error()` from `src/` writes straight into the terminal — including the deferred job that keeps running after the tool call returned | `src/log.ts`: `searchLog()` appends telemetry (`[goto]` outcomes, summaries, rate limit, diagnostics) to `.cache/search.log` (rotation ~1 MB); all `console.error` calls in `src/` replaced |
| 12 | Bing `?q=` navigations land **sometimes in the Cloudflare Turnstile interstitial** („Noch ein letzter Schritt"), which doesn't disappear even after 40 s of waiting (2026-12-20) | A0 probe: the hurdle is URL-shape-dependent — the **`count=` param bypasses it deterministically** (0.2–0.4 s); `count` by the way does NOT control the result count (always 10 organic, regardless of `count=10`/`count=30`) | A3 runner drives every Bing navigation with `count=30` (`src/bing.ts`, fixture + unit tests) |
| 13 | DuckAssist answer never arrives: 5/9 probe questions without content within 12 s; after retry ~1.1 s to answer (2026-12-20) | B0 probe: the miss is **transitive per navigation** (A/B bucketing), not query-deterministic — retry hit 5/5 | B1: mandatory retry on miss, then Duck.ai chat fallback; persistent miss = partial result `summary: null` (isError with reason, no run) |
| 14 | **Bing filler SERPs**: correct `doc.title`/`input[q]`, but `li.b_algo` results with no query relevance at all — filler varies **per load** (Adam & Eva Moden, Yahoo Mail, Maps, Porsche, porn games …), status `ok` (2026-12-21) | Query-classification state server-side (roulette over query shapes: `"Elon Musk News"` ✗ / `"Elon Musk news"` ✓); not filters/count/profile-dependent; the one proven switch: **`qs=ns`** (Q2/Q3: 5/5 filler → 3/3 relevant) | Quality guard `src/serp-quality.ts` (filler ⇔ ≤ 1/3 of top 3) + `qs=ns` retry with a 12-s deadline floor; the filler note carries the `ZERO_HIT_DRIFT_RE` anchor → degraded + health failure (`docs/archive/plan-bing-repair.md`) |

### The big trigger: the `/goto` rollout (summer 2026)

- Since **late June 2026** Google has switched SERP result links to
  `google.com/goto?url=CAES…`; within ~8 weeks ~100 % of the SERP
  (searchapi.io analysis, Ahrefs/SISTRIX had warned beforehand).
- Tokens are **AES-GCM-/Tink-encrypted**, not decodable locally →
  you have to **resolve** the redirect (one request per token).
- In 2025 Google had already **refused search without JS** → HTTP-only scraping
  (serpapi-style request+parse) is structurally dead.
- **Consequence for us:** exactly the reason why the "real Chrome"
  architecture was right — we reuse the SERP page's session cookies on the
  `/goto` fetch, and Google renders for us anyway.

---

## 6. Validation

### 6.1 Live smoke

`"1. Bundesliga Mannschaften Saison 2026/27"` → 10 clean results,
AI Overview listed **all 18 teams** (promoted teams Elversberg, Paderborn, Schalke).

### 6.2 `validate:bundesliga` (real regression tool)

`tools/validate-bundesliga.ts` drives **18 real news searches** (1 per team of
the Bundesliga 2026/27) against live Google and checks: valid top result,
resolvable URL, real news snippet. Report: `test-artifacts/bundesliga-validation.json`.

- Mode since S7: **parallel** (18 searches, 1.5-s stagger instead of 8–25-s throttle)
  → total wall < ~60 s; `--serial` = legacy mode.
- Result: **18/18 teams with a valid top result, 0 broken URLs.**
- Report includes wall time (total + individual time) and via distribution
  (first-pass vs. post-deferred).

### 6.3 Offline chain

- `npm test` — 13 parser tests incl. fixtures `serp.html` (legacy) + `serp2.html` (new layout)
- `npx eslint .`, `npx tsc --noEmit`
- `npm run test:offline` — parses against **cache snapshots** (real Google pages, no second visit)
- `npm run test:parallel` — parallel regression (lock behavior)
- `npm run debug:dom` — DOM inspector against a live SERP

**All checks must stay green** before commit; work gets committed
(`8d9e4ff` = parser v2 + validation).

---

## 7. Competitive research — what others do

Research via Google + GitHub (raw files, not HTML navigation) + blogs.

### 7.1 Open-source scrapers

| Project | Stack | Most relevant learnings |
|---|---|---|
| **serpapi/google-scraper** (Python) | HTTP + BeautifulSoup | Canonical selectors (`yuRUbf`, `VwiC3b`, `TbwUpd`/cite) as a reference matrix; but: HTTP-only → **structurally attacked since the `/goto` rollout + no-JS wall** |
| **crawl4ai-skill / crawl4ai** (`google_search.py`) | Crawl4AI fetcher | Selector fallback list `VwiC3b, div.s, div.ITZIwc, span.aCOpRe` — a multi-class fallback is cheap and catches layout A/B tests |
| **scrapingbypass/google-serp-scraper** | Selenium | Confirms `yuRUbf` as the longevity anchor; Selenium-era role model |
| **web-agent-master/google-search** | Playwright + Node | Fingerprint config **derived from the host** (User-Agent/Viewport/Platform = a real machine instead of generic Chrome values); MCP integration — same basic idea as our "real Chrome" |
| **apmantza/pi-webaio** | Pi extension, 8 tools | **CDP broker architecture** (one shared browser daemon instead of a browser start per search) → faster cold start; pagination via `?start=10` with URL dedupe; **3-s hard cap per Google lane** against a total deadline; graceful degrade (`googleStatus` annotation instead of error); multi-provider in parallel (DuckDuckGo/Brave/Yahoo/Bing + FireCrawl keyless); **`wreq-js` TLS fingerprinting** in the HTTP static fetch; benchmark discipline (`bench:google-cdp`) — **deep dive see §7.4** |
| **Sebux/pi-webaio fork** (`sebaxzero/pi-browser-search`, `SamuelLHuber/pi-playwright-extension`) | Pi + Playwright | Confirmation: "visible Chrome + profile" is the established path in the Pi ecosystem |
| **xgke5047 / omkarcloud AI-Overview scrapers** | Various | AI Overview is the new point of contention (streaming, citation pills, no anchors) |
| **uij3798 — "Struggling to scrape Google's AI Overview"** | Experience report | AI Overview breaks regularly because sources are encoded as **buttons + HTML comments**, not as `<a>`; the answer streams over a separate call |
| **cloro-dev/google-ai-mode-scraper** | Commercial API | Documents the AI-mode mechanics: sources = button + UUID → HTML comment; `citationPills[]` with `label/url/domain/position`; solved server-side: captcha, proxy, session, **selector drift as an ongoing operations topic** |

### 7.2 Blogs / analyses

- **searchapi.io/blog/google-goto-redirects** (2026-09-07): `/goto` rollout chronology
  (June → August 2026, ~100 %), AES-GCM/Tink tokens, 1 request/token,
  "Verifying your request" interstitial, no-JS wall since 2025, Ahrefs+SISTRIX warnings.
- **Scrapfly** (`/blog/google-goto-redirect/`, blocking guides): blocking categories
  (IP/JS/TLS/fingerprint), resolve cost at scale.
- **autom.dev** (`google-com-goto-read-location-head`): cheap variant —
  `HEAD` request, read the `Location` header, **without** following the
  redirect. (Relevant for us only if we ever resolve out-of-browser; in-page
  fetch is more robust(er), because of session reuse.)

### 7.3 Synthesis: where do we stand?

**Stronger than almost all comparison projects:**
- Real visible Chrome + persistent profile (virtually only web-agent-master +
  the Pi browser extensions have it; all Python/Selenium scrapers
  are HTTP or have Selenium fingerprint weak spots).
- Structural parser (`yuRUbf`/`VwiC3b`) instead of a text heuristic.
- `/goto` resolution **reusing the session** (cookies of the SERP page) instead
  of a cold HTTP client.
- Offline parser tests against **real** cache snapshots (double benefit: cache + regression).
- **Live regression tool** (Bundesliga validation) instead of just fixture tests.

**Weaker than the competition:**
- ~~**No CDP broker / daemon**~~ → **done in the meantime** (R7 ✅, S1–S2:
  shared broker daemon, see §2/§9).
- **No multi-provider fallback**: on a Google wall (captcha/interstitial) there's
  no alternative provider (DuckDuckGo/Bing/Brave) — pi-webaio runs 7 in parallel.
- **No pagination** (`?start=10`): page 1 only.
- **Selector drift = reactive**: we notice it when validation fails;
  cloro calls selector drift an *ongoing operations topic* (monitoring + canary).
- **AI Overview as text only**, no structured `sources[]`/citation pills.
- ~~**No benchmark setup**~~ → **done** (`npm run bench:latency`, L1/L7 — see §9).

### 7.4 Deep dive: pi-webaio v1.1.2 (clone analysis, 2026-12)

The most direct competitor — same core problem (Google search in Pi
without an API key via a real Chrome + CDP broker), same basic architecture,
different axes. Source: clone into `test-artifacts/pi-webaio`
(gitignored), state v1.1.2.

**Scale:** ~44,800 lines of code (`src/` + `bin/` + `extractors/`) + **129
test files** + TLA⁺ models (`tla/`: CdpDaemon, BrowserPool,
RequestQueue, StrategyMemory, CookieCache) — ~10× the codebase, ~6× the tests
compared to us (~4,100 lines, 22 tests). 8 tools (`aio-websearch/-webfetch/-
webcontent/-webresult/-webmap/-webpull/-webquery/-webresearch`), plus an
**MCP server** and **CLI** (identical tools for Claude Code/Desktop).

**Search lane (their `src/search.ts` + `bin/google-cdp-broker.mjs`):**
- **Multi-provider in parallel**: DDG/Brave/Yahoo/Bing (HTTP) + TinyFish/
  FireCrawl/Parallel (API) + Google via CDP broker + opt-in Reddit CDP.
- **Hard 7-s response deadline** with deterministic partial results
  (`collectProviderResults`): late provider values are deliberately discarded.
- **Engine-health cooldowns**: 2 failures → 10 min cooldown; Google
  deliberately gets its own, laxer threshold (6 vs. 2 — „life-depends
  leniency") → the exact design pattern for our R8.
- **Consensus ranking** across engines + Goggles rerank presets.
- `?start=`-pagination in the broker with URL dedupe (R6!) and a deadline-
  budget rule („2. Seite nur attempted, wenn Restbudget reicht");
  `/sorry` detection in the broker; consent dismissal; readiness probe
  (h3 counting) instead of a full DOM scan on every 150-ms poll.

**Broker comparison (the core piece of both projects):**

| Aspect | pi-webaio (`bin/google-cdp-broker.mjs`, 2,672 lines) | pi_search (`tools/broker.ts`) |
|---|---|---|
| Model | Lease protocol over a shared CDP connection; **serial** leases per key (up to the provider cap), TTL 30 s, MAX_IN_FLIGHT 32 | Warm browser; N clients connect in parallel, each with its own page |
| Parallelism | Broker **serializes** the Google lane | **18 parallel pages** (51.6 s wall time, S7) — our throughput advantage |
| Crash recovery | Orphan-target recovery via marker URL (profile hash + start nonce), tombstones, restart detection | Broker-alive precheck, port file with pid check, idle-close |
| Operations | Launch manager with single-flight lock (`O_EXCL`), foreign-profile kill, 45-s repair window (changelog 1.1.2) | `ensureBroker()` cold/warm (~1 s / ~9 ms), `GOOGLESEARCH_CDP_PORT` |
| Hardening evidence | Formal TLA⁺ models + 129 tests | 4 unit tests |

**Fetch/content stack (category win for webaio, deliberately absent in ours):**
`wreq-js` TLS fingerprinting (4 browser profiles × 5 OS),
21 API-first extractors (GitHub/PyPI/arXiv/HN/… in 14 backends),
paywall strategy chain (archive.org → bot UA → block_js → cookies),
RAG chunking, token-budget pruning, content diff, `aio-webpull` +
BM25 offline search, `aio-webresearch` evidence bundles.

**Winners per dimension:**

| Dimension | Winner | Why |
|---|---|---|
| SERP depth (goto/CAES, `resolvedVia`, AI Overview) | **pi_search** | 2-phase token resolver with maturity diagnosis; webaio: title/URL/snippet |
| Parallel throughput | **pi_search** | 18 parallel searches; webaio broker serializes per lease key |
| Single-search latency | **pi-webaio** | ~2.9 s (4 HTTP engines + broker in parallel, 7-s deadline) vs. 23–32 s |
| Operational robustness | **pi-webaio** | Lease TTL, orphan recovery, engine cooldowns, TLA⁺, 129 tests |
| Content fetch/RAG | **pi-webaio** | Category win (see above) |
| Interoperability | **pi-webaio** | Pi + MCP + CLI, npm package |
| Keys/setup/simplicity | **pi_search** | 0 keys, 0 config, 4k lines, one owner understands everything |

**Adoption candidates (mirroring §11):**
1. **R6 Pagination** — webaio's broker-side deadline-budget rule is
the productive answer to "Google ignores `num`".
2. **P4 Benchmark/CI** — role model `bench:google-cdp` +
`perf-search-deadline.test.mjs` → benchmark done (L1/L7:
`npm run bench:latency`); only the CI chain remains open.
3. **R8 Fallback provider** — engine-health cooldown pattern with own
thresholds per provider class (runner candidates exist: DDG D1,
Bing A3; auto-switch + consensus + cooldowns still open).
4. **Broker hardening** — lease TTL/orphan recovery, in case the daemon
lives longer than one session day.

Conversely, pi-webaio lacks our **18-page parallel operation** (the broker
serializes per lease key) and the documented **CAES-token maturity
diagnosis** — whoever loosens the leasing semantics there catches up with
our throughput advantage.

**Follow-up work (L1–L8, 2026-12-13):** the plan `docs/archive/plan-latency.md`
brought four webaio levers into the single-search path: readiness poll
(h3 counting) instead of fixed waits + early exit on scroll (L2), **direct
URL** `/search?q=` as the primary path with `stealth: "balanced"|"human"` as
a switch (L3), global **deadline budget** `deadlineMs` (default 15 s) with
phase caps and partial result + status note on timeout (L4), goto phase 1
with its own cap and immediate deferred dispatch of held tokens (L6).
Measurement result (L7): **warm p50 4.2 s / p95 9.3 s** (target ≤ 10/15 s,
stretch < 8 s achieved; remaining cost dominated by `scroll`, all other
phases ≤ 0.6 s), 18 parallel searches 32.2 s (S7 baseline 51.6 s),
validator 18/18 — report + logs in `test-artifacts/bench-l7-*`.
Deliberately left open: the **fallback auto-switch** (DDG + Bing have been
live as parallel engines since `plan-bing-ddg-ai.md` — only Brave is still
missing as a runner) plus **consensus ranking**
and engine-health cooldowns → they belong to the fallback provider and stay
**R8**; the `?start=`-pagination stays **R6**.

**Headless (H1–H4):** webaio runs its broker **headless by default**
(visible only via the `GREEDY_SEARCH_VISIBLE=1` opt-in); in ours the
headless mode deliberately stays an **option** (`GOOGLESEARCH_HEADLESS=1` /
`npm run broker -- --headless`) — H3 judgment "headless production-ready",
but headed is the more conservative default on this host — analysis +
H2/H3 follow-up: `docs/headless-analysis.md` §7.

---

## 8. Learnings (the real takeaways)

### Google/DOM learnings

1. **`yuRUbf` is the most long-lived anchor in the Google SERP ecosystem.**
   Identical across years and scraper generations. Structural anchor > CSS
   chain > text heuristic.
2. **`/goto` tokens are cryptographic** (AES-GCM/Tink) → local decoding
   is out; resolution requires a redirect run, ideally **inside the
   SERP session** (cookie reuse).
3. **`<cite>` is a breadcrumb, not a URL.** Mid-`…` = unknown segments;
   without collapsing you get fragment hits (`pypi.org/project` ≠
   `pypi.org/project/playwright`).
4. **Sitelinks/translate links exclude themselves structurally**, if you work
   from `yuRUbf`+`data-sncf` instead of anchor texts.
5. **AI Overview streams.** Without a gate (>250 chars) you pick up half
   answers. AI *mode* encodes sources as buttons + HTML comments (UUID
   reference) — no `<a>` to read out.
6. **Google blocks on several layers**: URL wall (`/sorry`), reCAPTCHA frame,
   "Verifying your request" interstitial with auto-reload, no-JS wall, and
   (out-of-browser) the TLS/fingerprint layer. A layer-defense approach has
   to be able to detect all of them.
7. **`page.evaluate()` serializes one function.** Everything the parser
   needs must be defined inside that function — no import, no module helper,
   no TS-transpilation leftover (`__name`).

### Architecture learnings

8. **A real Chrome beats stealth-spoofing competition** wherever it goes:
   the cheapest fingerprint effect is to *be* a real Chrome.
9. **Warmup before the first `/search`** (homepage visit in a fresh profile)
   is cheaper than any after-the-fact unblock.
10. **Anchor profile paths to the package**, not to the CWD (global extension!).
11. **Lock + rate limit belong in the core, not in the extension** — otherwise
    two callers don't dare to run in parallel on the same profile.
12. **Cache = third benefit**: not just TTL avoidance, but also
    *offline parser regression* against real pages.
13. **A fallback pass in the parser** (pass 2 legacy) costs nothing and saves
    the next layout change.
14. **Live validation with a real use case** (18 teams × 1 news search) catches
    what fixtures don't see: rate-limit interaction, browser drift,
    AI-Overview behavior, day-of-week series variability.

### Process learnings

15. **Research tip:** `raw.githubusercontent.com` instead of `github.com` HTML
    (navigation boilerplate); GitHub README pages are often thinner than
    expected for code analysis.
16. **Everything green before commit**: `npm test` + `eslint` + `tsc --noEmit` +
    `test:offline` — the chain has already caught fixtures/bugs before they
    flew live.

---

## 9. Operations

```bash
# Quality chain (must be green before every commit)
npm test                 # 13 parser tests (fixture-based)
npx eslint .
npx tsc --noEmit
npm run test:offline     # parser against cache snapshots

# CDP broker (S1–S3)
npm run broker                          # start the daemon manually (default port 9333)
npm run broker -- --headless            # daemon headless (sets GOOGLESEARCH_HEADLESS=1)
curl http://127.0.0.1:9333/json/version # daemon health endpoint

# Live
npm run test:live                        # smoke search (+ deferred count, wall time)
npm run validate:bundesliga              # 18-team news validation, parallel + stagger
npm run validate:bundesliga -- --stagger 2000
npm run validate:bundesliga -- --serial  # legacy mode (one search after another)
npm run debug:dom                        # live DOM inspection
npm run test:parallel                    # lock/parallel regression

# Latency bench (L1/L7 — docs/archive/plan-latency.md)
npm run bench:latency                     # 5 samples warm, phase breakdown
npm run bench:latency -- --samples 10     # 10 samples (L7 final measurement)
npm run bench:latency -- --cold           # kill the broker → measure cold start
npm run bench:latency -- --parallel       # samples staggered in parallel (1.5 s)
npm run bench:latency -- --deadline 3000  # force the partial-result cap

# Cache
npm run cache:list
npm run cache:clear

# Install the extension globally
npm run install:extension         # → ~/.pi/agent/extensions/
```

Environment variables:

| Variable | Effect |
|---|---|
| `GOOGLESEARCH_HEADLESS=1` | Headless mode (default: visible; **an option, not the default** — see the headless block below) |
| `GOOGLESEARCH_HOME` | Override the path anchor (profile/cache/artifacts) |
| `GOOGLESEARCH_CDP_PORT` | Override the broker port (default 9333) |

Broker in detail:
- **Port file** `.profile/cdp.json` (`{port, pid, startedAt}`); daemon log:
  `.profile/broker.log`.
- **Telemetry log** `.cache/search.log` (rotation ~1 MB): `[goto]` outcomes,
  deferred summaries, rate-limit and diagnostic messages — runs in the TUI
  process, hence not via stderr (TUI overpainting) but via `searchLog()`
  (`src/log.ts`).
- **Idle-close**: the daemon exits after 5 min **without open client pages** →
  close + exit (Chrome homepages don't count); stop also via SIGTERM.
- **Spawn-race protection**: port precheck in the daemon (port occupied + alive → exit)
  + port file with pid check.
- **Fallback without broker**: unreachable/unspawnable (Chrome missing, port
  occupied) → local `launchPersistentContext` in this process (old
  code path) — then again with the 8–25-s throttle (cold start).

Headless mode (H1–H4, `docs/archive/plan-headless.md`) in detail:
- **Switch**: `GOOGLESEARCH_HEADLESS=1` (read by `sharedLaunchOptions()`,
  applies to the daemon AND the local-launch fallback) or `npm run broker -- --headless`
  (flag sets the env in the daemon; log line names `Modus headless=new`/`headed`).
- **What it hardens** (H2, work list from H1 §4): UA override without the
  „HeadlessChrome" token as a Playwright **context option** (Playwright derives
  the client-hint metadata from it → `sec-ch-ua` follows automatically; major via
  `getChromeMajor()` from the versioned Chrome installation folder),
  `--window-size=1920,1080` (headless only), `--disable-features=DevToolsPrivacyUI`,
  `--force-color-profile=srgb` (both modes). WebGL stays unspoofed —
  real GPU rendering even in headless; operations note for GPU-less servers:
  `docs/headless-analysis.md` §4.
- **H3 validation**: validator ×2 headless = **36/36 ok**, wall 31.9/32.3 s
  (headed: 32.2 s), **0 sorry/captcha** across 55 headless searches of the H3
  session, fingerprint headless ≙ headed; the only measurement difference:
  scroll-p50 in the single bench (+2.8 s, timing character, not reliability).
  Report: `test-artifacts/headless-h3-bericht.md`.
- **Decision (H3 judgment "headless production-ready")**: **an option, not
  the default** — headed stays the default on this host (more conservative,
  "more human" state); headless is the switch for windowless/
  server-side operations. Full analysis: `docs/headless-analysis.md`.

`bench:latency` in detail: all samples run with `cacheTtlMs: 0`
(always fresh), rotating Bundesliga test queries (`--query <q>` for
fixed ones); output = one line per sample (total + per phase), then an aggregate
min/p50/p95 for total and per phase (connect/navigate/serp-wait/scroll/
extract/goto-phase1/snapshot) and finally one machine-readable line
`RESULT p50=…s p95=…s`. L7 final: p50 4.2 s / p95 9.3 s warm,
cold p50 17.3 s.

Artifacts: `.cache/google/<query-slug>/<ts>.{html,json}`,
`test-artifacts/bundesliga-validation.json`,
`test-artifacts/bench-l7-*` (L7 report + logs).

---

## 10. Git history (excerpt)

| Commit | Content |
|---|---|
| `e84dda1` | Earlier stage (parser v1 era) |
| `3136139` | Bot-wall diagnosis / hardening |
| `3ebed5c` | Intermediate research state |
| `8d9e4ff` | **Parser v2**: yuRUbf/VwiC3b extraction, hardened `/goto` resolution, live validation |
| `fa82865`…`82f6377` | **Broker architecture S1–S9**: goto resolution node-side, resolveGoto v3–v3.5, resolveGoto split (phase 1/deferred), broker daemon, broker-first, cold-start throttle, deferred job registry, parallel runner |
| `64e7b57`…`61f88f9` | **Latency work L1–L7**: phase profiling + `bench:latency`, fixed waits→readiness poll, direct URL + stealth modes, deadline architecture, single-pass AI Overview, goto phase-1 tuning, benchmark finalization (p50 4.2 s / p95 9.3 s warm) |
| `09d25fe`…`f4290e3` | **Headless work H1–H4**: H1 analysis + detection matrix (`docs/headless-analysis.md`), H2 hardening (UA override, window-size, DevToolsPrivacyUI, srgb, `broker --headless`), H3 validation (36/36 validator, 0 captcha, fingerprint ≙ headed — judgment: production-ready, stays an option) |

---

## 11. Backlog / next steps

> **Current state (branch `improve/robustness-v2.1`):** the research items
> R1–R3 (see below) are implemented: graceful degrade, `/goto` dedupe +
> `resolvedVia` diagnostics, selector canary + fallback list.

### R — From the competitive research (2026-12, PRIORITIZED)

| # | What | Source | Status |
|---|---|---|---|
| R1 | **Graceful degrade**: partial success + `status` annotation (`{level, notes[]}`) instead of a hard error, when the SERP exists but has partial failures (0 extracted results despite a present `#rso`, unresolvable `/goto` tokens) — deferred-aware since S6: note „N /goto-Token deferred (Hintergrund-Job)" instead of a blanket "unresolvable" | pi-webaio (`googleStatus`) | ✅ |
| R2 | **`/goto` token dedupe** per SERP (same CAES blob resolved only once) + **`resolvedVia` field** per result (`direct`/`url-q`/`goto`/`cite`) → diagnosis of how each URL came about — since S5/S6, `goto` is upgrade-navigated into the cache JSON retroactively via `upgradeSnapshot()` (deep link on the next cache hit) | searchapi + own | ✅ |
| R3 | **Selector canary**: `div.yuRUbf`/`a[jsname=UWckNb]` presence as a drift assertion (live test + validator) + snippet fallback list `VwiC3b, div.s, div.ITZIwc, span.aCOpRe` | cloro + crawl4ai | ✅ |
| R4 | **Host-derived fingerprint**: real system UA/platform instead of generic Chrome values (viewport jitter already exists) | web-agent-master | ☐ |
| R5 | **AI-Overview sources structured**: sources = button + UUID → HTML comment; extract `sources[]` with label/url/domain | cloro + uij3798 | ☐ |
| R6 | **Pagination** via `?start=10` with URL dedupe (Google ignores `num` and renders ~10/page) — done (`src/pagination.ts` + `src/urls.ts`; `options.pages` 1–3, 2-s floor budget rule, page-2+ degrade instead of a run; DDG/Bing stay page-1-only) | pi-webaio | ✅ |
| R7 | **CDP broker daemon**: shared browser process instead of start-per-run; make the cold start measurable — done in S1–S2 (`src/broker.ts` + `tools/broker.ts`, broker-first with fallback; operations see §9) | pi-webaio | ✅ |
| R8 | **Fallback provider** behind a `SearchProvider` interface: degrade automatically on a wall/captcha failure — done (`src/provider.ts` + `src/health.ts` + `src/consensus.ts`): auto-switch (bing → ddg, `options.fallback`, on by default when google is configured), engine-health cooldowns with persistence (`.cache/engine-health.json`, generically 2 failures / google 6 → 10 min), consensus ranking (`options.ranking: 'consensus'`, score = weight sum + consensus bonus, `foundIn` per result) | pi-webaio | ✅ |
| R9 | **Bing filler quality guard + qs=ns retry** — done (`src/serp-quality.ts` + `src/bing.ts`): filler-SERP detection via query-term overlap of the top-3 titles (≤ 1/3 → note `bing: Filler-SERP erkannt (n/3 …)` → degraded + classifyFallback/health), max 1 retry with `&qs=ns` (the one proven switch, floor 12 s remaining deadline), news vertical (`div.news-card`) deliberately dropped (v1) — re-open condition in `docs/archive/plan-bing-repair.md` §6 | own + s1 probe | ✅ |
| R11 | **Consensus freshness weighting** — `publishedAgo` never enters the consensus score: a 12-h google #1 outranks a 4-h single-engine article, and 3-engine news SERPs share ~0 URLs so the multi-engine bonus never fires (observation 2026-12-22, SpaceX/VW news tables). Proposal: freshness factor from `publishedAgo` (e.g. ≤6 h ×1.5, ≤24 h ×1.25, ≤3 d ×1.1) incl. the bonus, or a recency tiebreak; topic dedupe (same date + overlapping entities) as phase 2 — see `next.md` C1-Fresh | own (observation 2026-12-22) | ☐ |
| R12 | **Quality telemetry in stats**: per-search quality counters that would have caught the VW topic-page evening (10/10 „ok" but no articles) — `topicPages` per engine (URL heuristic: `/thema/`, `/themen/`, no path segment, no date → hub page) + `freshnessParsed` coverage (share of results with parseable `publishedAgo` on timeRange queries) in the stats entry/report (src/quality.ts, entry field quality, report section „Qualität“) | own (observation 2026-12-22) | ☑ |
| R13 | **Drift canary per engine** (`tools/canary.ts`): structure fingerprints (`li.b_algo`/`div.news-card`/`div.g`/`result__body` hit counts) vs a golden baseline + fixed query battery (DE-News, EN-Docs, DE-Lokal) with top-URL diff over time — extends the google-only selector canary (R3) to all engines; a fingerprint drop is the early signal before users notice | pi-webaio + own | **done** (`src/canary.ts` pure + `tools/canary.ts` Browser-Runner, committed Baseline, Exit-Code bei Drift; Batterie 3 Queries × Engine-Slots) | ☑ |
| R14 | **Alarm report over the stats JSONL**: threshold aggregation (ok-Rate < 90 % over 20 searches, captcha > 1/10, resultCount p50 < 8, latency p95 bound) as a section of `npm run stats`; done — Sektion „Alarme“ (buildAlarms/renderAlarmSection in tools/stats.ts, rein + getestet): Fenster = letzte 20 Läufe pro Engine, Latenz-Bounds google 15 s / ddg 5 s / bing 8 s (p95 → Hinweis), zusätzlich Topic-Page-Ratio > 50 % über die timeRange-Suchen mit R12-quality-Daten → Alarm (der VW-Fall); `--json` trägt das alarms-Feld | own | ☑ |
| R10 | **News intent → Bing `news/search` vertical**: DDG/Bing sections deliver topic-page hubs (`handelsblatt.com/themen/…`, `spiegel.de/thema/…`) instead of dated individual articles for news queries (observation 2026-12-21, „Elon Musk News") — Google brings the articles. Drive the Bing news vertical `bing.com/news/search` for news intent (markup per s1 finding §1f: `div.news-card` with `data-title`/`data-url`/`data-author`, no `li.b_algo` → own kernel needed); this is route E, dropped in R9/s3 — re-open condition noted in `docs/archive/plan-bing-repair.md` §6. Plausibly analogous for DDG (news tab) or as an engine option `intent: 'news'` | own (live observation after R9) | ☐ |

### P1 — Robustness against Google's walls
- [x] Graceful degrade (=R1)
- [ ] **"Verifying your request" interstitial** detected as its own wall type
  (text + refresher behavior) and handled: wait briefly, await the reload,
  then a warmup re-run if needed — analogous to the existing `/sorry` ladder
  in `captcha.ts`/`browser.ts`.
- [x] `/goto` dedupe + `resolvedVia` diagnostics (=R2)
- [ ] **Wall metrics**: log per run which wall type was hit
  (`captcha` / `interstitial` / `none`) → trend in `test-artifacts/`.

### P2 — Fault tolerance
- [x] Selector canary + fallback list (=R3)
- [x] Fallback provider (=R8 — auto-switch, consensus ranking + engine-health cooldowns done, `docs/archive/plan-r6-r8.md`)

### P3 — Depth
- [ ] AI-Overview `sources[]` (=R5)
- [x] Pagination (=R6, `options.pages`/`+page2`/`+page3`)
- [x] CDP broker (=R7, done in S1–S2 — latency hurt: sub-30s target)

### P4 — Operations
- [x] `npm run check` — one chain for lint + typecheck + test + offline
- [x] **Benchmark discipline**: `npm run bench:latency` (p50/p95, cold vs.
  warm via `--cold`, `--samples N`, `--deadline MS`; L1/L7 — operations see §9,
  measurement result see §7.4 "Follow-up work") (role model `bench:google-cdp`).
- [x] **CI chain**: `npm run check` as a GitHub Action (`.github/workflows/
  check.yml`, push/PR on master, Node 22, without a browser lane);
  `validate:bundesliga` as a manually triggered workflow
  (`.github/workflows/validate-bundesliga.yml`, `workflow_dispatch` with
  `stagger`/`serial` inputs, report as artifact).

---

*State: R6 + R8 + CI (2026-12-21, `master`: pagination, SearchProvider/
fallback/consensus/engine-health cooldowns and the CI chain done — §11 R6/R8
✅, P2/P3/P4 boxes ticked; `docs/archive/plan-r6-r8.md`);
before that V8 finalization + merge (2026-12-18, `master`: refactoring v2
V1–V8 done — `status.ts`/`goto.ts`/`lifecycle.ts`/`runtime.ts`/`domKernel.ts`,
finalization smoke green); before that doc triage V7 (architecture brought up
to the V state, done plans → `docs/archive/`);
before that the telemetry-log fix (2026-12-14) + headless work H1–H4 + latency
work L1–L8 + pi-webaio deep dive (§7.4). This file is the reference for "why
is it built the way it is" — when changing the parser, browser, broker or
walls, update it here as well.*