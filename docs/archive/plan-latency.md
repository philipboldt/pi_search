> **Status: done, archived (step V7, 2026-12).** L1–L8 (p50 ≤ 10 s warm, p95 ≤ 15 s — achieved: p50 4.2 s / p95 9.3 s)
>
# plan-latency.md — Goal: webaio latency (sub-10s searches, hard deadline)

> Branch: `feat/latency-webaio-speed` (base `87aebc3`, docs state S1–S10 +
> §7.4). Companion to `plan.md` (broker architecture, done). This one is
> exclusively about **latency of a single search** — target value:
> **p50 ≤ 10 s warm, p95 ≤ 15 s**, stretch < 8 s. Throughput (18 parallel)
> must not get worse in the process.

---

## 1. Starting point & budget analysis

pi-webaio delivers `aio-websearch` in ~2.9 s (7-s hard deadline, 4 HTTP
engines in parallel + Google lane). Its Google lane alone is also
browser-bound — the time gain comes from: readiness probe instead of fixed
waits, 60-ms polling, `?start=` pagination with budget rule, hard deadline
with partial results, engine health (see `project.md` §7.4).

Our warm costs today (S9 measurement: median 23.1 s, range 18.9–29.7 s),
derived from `src/search.ts`:

| Phase | Cost today | webaio lever |
|---|---|---|
| `warmUpProfile()` (home navigation + scroll + 0.7–1.9 s) | **every search**, ~3–5 s | only on cold/first run |
| `goToResultsPage()` (home load, consent, humanPause 0.4–1.2 s, humanType ~1–4 s, pause, Enter, waitForURL) | ~4–8 s | direct URL `/search?q=` as primary path |
| `waitForSelector` + **fixed `waitForTimeout(2500)`** | 2.5 s fixed | readiness poll (h3 count), early exit |
| `scrollUntilResultsStabilize` (up to 6 rounds × 0.7–1.9 s) | 2–8 s | early exit on stable SERP; round cap |
| `humanPause()` | 0.3–0.9 s | only in human mode |
| extraction retry (`waitForTimeout(2500)` × up to 2) | up to 5 s | readiness poll makes retry rarer |
| `resolveGotoTargets()` phase 1 (TIMEOUT_MS 8 s) | up to ~8 s | cap ~2–3 s, rest → deferred (already exists) |
| AI overview (own `page.evaluate` round-trip) | ~0.2 s | in the same evaluate as results |
| `saveSnapshot` (page.content()) | ~0.3–1 s | stays (cache-hit path) |

Realistic floor for a real Chrome navigation run:
~3–5 s (navigation + Google render). Target p50 ≤ 10 s is thus honest,
stretch < 8 s reachable, if direct URL + readiness poll kick in together.

---

## 2. Steps

Each step = ONE subagent (`tools/run-agent.sh L<n>`, brief in
`tools/agent-prompts/L<n>.md`), always one at a time, then
orchestrator verification (`npm run check` + live sample) + commit.

| # | Step | Core |
|---|---|---|
| **L1** | **Latency profiling + bench harness** | phase timing in `googleSearch()` (per phase start/end into a `phases[]` array, optionally on the response object or log) + `tools/bench-latency.ts` (`--samples N`, warm/cold, min/p50/p95, phase breakdown). **Measure and commit the baseline** — without a measurement nothing else gets verified. Model: webaio `bench:google-cdp` (P4). |
| **L2** | **Fix waits out** | `warmUpProfile()` only on cold start (`brokerWasCold()`); `waitForTimeout(2500)` → readiness poll (h3 count ≥ 3 stable over 2×150 ms, cap 4 s); `scrollUntilResultsStabilize`: early exit from stable 10+ results, round cap 6→3, wait window 700–1900 → 300–600 ms; `humanPause()` after scroll only in human mode (L3 switch, here always off for now in the balanced default). |
| **L3** | **Direct navigation + stealth modes** | `SearchOptions.stealth?: "balanced" \| "human"` (default `balanced`). Balanced: `page.goto(/search?q=…&hl=…&num=20)` as primary path (treat consent on the SERP page), human path (home + typing) only as fallback, if the direct URL lands on a consent/interstitial page without `#rso` OR in `human` mode. Pass the `stealth` extension parameter through. Validator runs both paths once. |
| **L4** | **Deadline architecture** | `SearchOptions.deadlineMs` (default 15_000): global budget timestamp; phase caps (SERP wait, scroll, extraction); `resolveGotoTargets` phase 1 with its own cap (~3 s, pass `AbortSignal` through); on overrun: **partial result back + status note** (`deadline erreicht: Phase X übersprungen/abgebrochen`) instead of a throw — webaio `collectProviderResults` philosophy. Snapshot is written anyway. |
| **L5** | **AI overview single-pass** | `extractAiOverviewFromDom` moves into the same `page.evaluate` as `extractResultsFromDom` (one DOM pass instead of two); parser signature `ParsedSerp { results, aiSummary, stats }`. Retry logic stays. |
| **L6** | **Goto phase-1 tuning** | phase 1: catch immediate 302s (fetch timeout ~2 s total, 4 parallel as today), **held tokens straight into the deferred job** (no more blocking held rounds); measure `resolvedVia` distribution + deferred counter before/after — distribution may shift (more `cite` in the live result, deep links come deferred), wall time must drop. |
| **L7** | **Verification + benchmark** | `npm run bench:latency --samples 10` (warm): p50/p95 + phases; cold run separately; `validate:bundesliga` (18 parallel): 18/18 ok + wall time not worse than S7 (51.6 s); single-search live smoke 3×. Results in `test-artifacts/`. **No over-tuning** — target missed? report, not re-adjustment (same rule as S7). |
| **L8** | **Docs** | `project.md` (§9 operations: bench command, §11 backlog: P4 benchmark ✅), `README.md` (new parameters `stealth`/`deadlineMs`, bench command), `next.md` (wrap-up). |

---

## 3. Risks

- **Stealth regression**: direct URL without search-field interaction could
  raise Google's suspicion (more /sorry). Countermeasures: validator +
  live smoke in L3/L7; `stealth: "human"` stays as escape hatch; fallback
  is built into the step.
- **Early extraction abort**: readiness poll must not deliver half-rendered
  SERPs → canary/retry stays, early exit only on a *stable* count.
- **Deferred growth** (L6): more `cite` URLs in the immediate result is covered
  by the design logic (S5/S6: deferred upgrade after ~70 s). Runner awaits
  `waitForDeferredResolutions()` as in S7.
- **18-way parallel regresses**: stagger stays; deadline must not block the
  broker per search (each search its own page).

## 4. Conventions (for all agents)

- Branch `feat/latency-webaio-speed`, one commit per step.
- Tabs, double quotes, ESM `.js` suffixes, German JSDoc in `src/` style.
- No new dependencies.
- `npm run check` green before every commit; `npm run lint:fix` allowed.
- Agents commit the step themselves; orchestrator verifies + fixes.
