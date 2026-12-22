# NEXT — Open Items

**Status:** 2026-12-22, `master` (news verticals + param-aware cache key,
search statistics + reader, and the **C2-Quality series** R12–R14 done —
`npm run check` green, 303/303 tests;
plans: `docs/archive/plan-r6-r8.md` + `docs/archive/plan-bing-repair.md`).

Living document — only **open** items. Completed plans, agent briefs, and the
earlier status updates of the living document:

- **History of the plans:** [`docs/archive/`](docs/archive/) — `plan-refactoring.md`
  (R1–R7), `plan-latency.md` (L1–L8), `plan-headless.md` (H1–H4),
  `plan-ddg-parallel.md` (D1–D3), `plan-search-quality.md` (Q1–Q3),
  `plan-bing-ddg-ai.md` (A0–B2: Bing as third engine + DDG AI search),
  `plan-r6-r8.md` (R6 Pagination + R8 Provider/Fallback/Consensus/Cooldowns),
  `plan-bing-repair.md` (Bing filler SERPs: diagnosis → quality guard →
  qs=ns retry),
  `next-2026-12.md` (complete predecessor state of this file with all
  status updates S/L/H)
- **Results documentation:** [`project.md`](project.md) (architecture, issue
  chronology, backlog table R1–R8 in §11) + [`README.md`](README.md) (operations)
- **Last plan:** [`plan-bing-repair.md`](docs/archive/plan-bing-repair.md)
  (Bing filler done: guard `src/serp-quality.ts` + qs=ns retry in
  `src/bing.ts`), agent briefs in `tools/agent-prompts/archive/`

---

## Open Items

| # | Item | Effort | Context |
|---|---|---|---|
| AI-Flaky | **AI-Summary panel detection flaky** (observation S9: 1/3 — panel presence fluctuates); candidate for R5/canary sharpening | small | History `docs/archive/next-2026-12.md` §7 |
| A1 | **Cold-start lock contention** (L7 one-off finding: cold samples 2/3 waited 11–13.6 s on `connect`, because deferred background jobs from sample 1 seemed to be holding the browser) — backlog candidate, no target-value violation | small | History `docs/archive/next-2026-12.md` §7 |
| H-Flake | **`test/health.test.ts` Persistenz-Roundtrip flakt sporadisch** (1× in einem vollen Suite-Lauf am 2026-12-22: `undefined !== 1` bei `store2.get("google")`; Einzel-Läufe 3/3 grün — vermutlich `settleWrite`-Timing unter Parallelausführung; älter als die C2-Serie) | small | s4-Review-Issue 3 |
| B1-UA | **Broker default UA is headless** (`HeadlessChrome/…`): the s1 diagnosis showed that Bing `ERR_CONNECTION_CLOSED` drops were measurably rarer under headed operation. Check the broker's UA origin (pass the headed flag through or cover the UA in the broker start) | small | `docs/archive/plan-bing-repair.md` §1 |
| B2-Phases | **Duplicate `bing-*` phase names on qs=ns retry**: `loadBingSerpAttempt()` reports `bing-navigate/bing-wait/bing-extract` per run → consumers (bench-latency, reports) sum each phase 2×. Name extension (`-retry`) or document on the consumer side | small | s4-Review-Issue 5 |
| B3-Note | **Retry note on a deadline-cut second attempt** says „Retry gefahren", although the ratio comes from the first attempt — differentiate the wording ("(Zweitwurf deadline-abgeschnitten)") | tiny | s4-Review-Issue 6 |
| C1-Fresh | **Consensus ranking ignores freshness** (observation 2026-12-22, „SpaceX News“): score = engine-position weight + proxy engineScore + multi-engine bonus, but `publishedAgo` never enters the formula — a 12-h google #1 outranks a 4-h single-engine article; news SERPs share ~0 URLs across engines → the ×1.5 bonus never fires. Proposal: freshness factor from `publishedAgo` in the score (e.g. ≤6 h ×1.5, ≤24 h ×1.25, ≤3 d ×1.1) incl. the multi-engine bonus, or at least a recency tiebreak; topic dedupe (same date + overlapping entities) as phase 2 — the overlap bonus stays valuable for doc/spec queries | small→medium | session 2026-12-22 (SpaceX/VW news tables), project.md §11 R11 |

Further backlog candidates (R4 host fingerprint, R5 AI-Overview `sources[]`,
P1 interstitial wall type + wall metrics): backlog table in
[`project.md`](project.md) §11.
