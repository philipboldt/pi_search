> **Status: done, archived (step V7, 2026-12).** Q1–Q3 (more/better/fresher results, deferred honesty)
>
# Plan: Search quality — more, better, fresher Google results

**Branch:** `feat/search-quality` (from `main` @ 60e65c3)
**Methodology:** one agent per step (`bash tools/run-agent.sh Q<n>`),
then `npm run check`, then commit.
**Final test:** `npm run test:ddg-parallel` (Titanic cast) +
news query („Bosch News" with `timeRange` filter).

## Observed weaknesses (motivation)

Titanic live test (12/2026):
- Google delivered **6 of 10** numResults results (DDG: 10) —
  parser hard-discards URL-less entries (`parserDom.ts:387 dropped++`)
- Google section **degraded** due to „4 /goto tokens deferred" — yet
  the tokens almost always resolve in the background → the degraded score
  is too strict
- numResults hard-clamped to 10 (`search.ts:104`), scroll cap
  `SCROLL_MAX_ROUNDS = 3` (`serp.ts:49`)
- Cast/list queries want 15–20 slots
News query („Bosch News"):
- Without a time filter, old articles dominated; Google URLs support
  `tbs=qdr:d|w|m|y` — we never set `tbs`, domain is always `google.com`
  (with `hl=de`, `google.de`/native region would be more natural)

## Target picture

| Capability | Before | After |
|---|---|---|
| numResults | ≤ 10 | ≤ 20 (scroll rounds 3→5) |
| URL-less results | discarded | kept as `resolvedVia: "title"`, clearly marked as partial result |
| Deferred notes | degraded | info note, degraded only on real failures |
| Time filter | — | `timeRange?: "day" \| "week" \| "month" \| "year"` → `tbs` |
| Domain | google.com | `gl=de` parameter (domain switch optional, see Q3) |

---

## Step Q1 — Result diversity (parser + scroll + cap)

**Files:** `src/parserDom.ts`, `src/search.ts`, `src/serp.ts`, `src/types.ts`

1. **Open the cap:** `numResults` clamp 10→20; `SCROLL_MAX_ROUNDS` 3→5,
   `SCROLL_FAST_PATH_MIN_HITS` 10→15 (fast path only kicks in when there
   really is a lot), check the stabilization criterion (2 stable rounds
   stay ok).
2. **Rescue URL-less results:** don't discard `dropped` entries in the
   kernel, but pass them through to the end with `url: ""` + new
   `resolvedVia: "title"` (union extension in `types.ts`);
   in the `search.ts` mapping: keep position, snippet/title anyway;
   `SearchResult.url` may be `""` → **docs + schema check** in the
   extension (RESULT_ITEM_SCHEMA: url stays string, ok).
   Entries are only discarded when title AND snippet are also empty.
3. **Domain dedupe (light):** max. 2 results per domain in the
   result list (best = first); the rest slide to the back instead of
   being pushed out from the front — order stable, slots efficient.
4. **Tests:** fixture with a URL-less entry (kept + marked),
   domain-dedupe test, cap test (numResults 15 → up to 15 results),
   scroll-round constants test where testable.
5. Gate: `npm run check` green. **Do not commit.**

## Step Q2 — Deferred honesty + goto parity

**Files:** `src/search.ts`, `src/resolveGoto.ts`, `src/types.ts`

1. **Tighten goto phase 1:** `MAX_PARALLEL` 4→6, `GOTO_PHASE1_CAP_MS`
   3_000→5_000 (remaining-deadline clamping still applies), phase 1 only
   for the **first numResults** tokens (rest stays deferred —
   so far all are resolved, even those beyond the delivery).
2. **Status semantics:** pure „X Tokens deferred (laufen im
   Hintergrund)" notes no longer make it `degraded`, they stay info
   notes at `level: "ok"` — **only** when real partial failures are
   present at the same time (canary drift, 0 results, parse errors)
   → degraded. Refine `SearchStatus` docs; notes array stays.
3. **Cache-hit honesty:** `loadCachedResponse` delivers snapshot state;
   check the upgrade path for whether fresh upgrades change the status
   (改掉) → agent assesses (keep it small: smooth the note in the
   response mapping, no reloading in the hot path).
4. **Tests:** status semantics (deferred-only → ok; drift + deferred →
   degraded), phase-1 scope (top N only), MAX_PARALLEL behavior where
   unit-testable (mapLimit order).
5. Gate: `npm run check` green. **Do not commit.**

## Step Q3 — Query filters (timeRange + region)

**Files:** `src/types.ts`, `src/navigate.ts`, `src/search.ts`, extension

1. **`SearchOptions.timeRange?: "day"|"week"|"month"|"year"`** →
   Google `tbs` parameter: `qdr:d|w|m|y` (mapping in navigate.ts,
   on the direct URL AND the home-path redirect). Extension parameter
   `timeRange` (enum) + `/gsearch` flag (`+day`/`+week`/`+month`/`+year`).
2. **Region:** `gl` option (default from `hl` mapping: de→DE) as
   URL parameter; NO domain switch to google.de (consent/
   redirect risk) — only a parameter, documented rationale.
3. **Stealth check:** tbs/gl must not break the human path (typing) —
   fallback path verified (direct URL carries the parameters,
   home path: check/append parameters after the Enter redirect).
4. **Tests:** URL-building tests (tbs/gl combinations, unknown timeRange
   → no tbs), extension parameter test where in the extension check,
   live smoke per script („Bosch News" timeRange=day → fresh URLs).
5. Gate: `npm run check` + extension check (`tsc -p tsconfig.extension.json`)
   green. **Do not commit.**

## Final test (no agent)

```
npm run check
npm run test:ddg-parallel            # Titanic cast, both engines
npx tsx tools/test-ddg-parallel.ts "Bosch News" --cache 0   # + Q3 smoke
```
Expectation:
- Titanic: Google **10+ results** (before 6), URL-less labeled as
  `resolvedVia:"title"` instead of lost, status ok
  (deferred-only = info), numResults 20 passable
- Bosch News with `timeRange:"day"`: fresh reports (date of the
  top results ≤ 1 day), no legacy articles in the top 5

---

## Agent briefs

`tools/agent-prompts/Q1.md` … `Q3.md`, started via
`bash tools/run-agent.sh Q<n>` (log: `test-artifacts/agent-Q<n>.out.log`).
Agent edits + checks itself (`npm run check`), does not commit —
the orchestrator commits.