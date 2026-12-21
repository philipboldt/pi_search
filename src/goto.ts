/**
 * Goto/result-mapping domain knowledge (V3, plan-refactor-v2.md S3):
 * the Q1 mapping (mapParsedResults), the Q2 phase-1 scope
 * (phase1CandidateHrefs), the constants (NUM_RESULTS_MAX,
 * GOTO_PHASE1_CAP_MS) and the goto phase-1 scope orchestration
 * (resolveGotoPhase) — standalone logic, not orchestration flow.
 *
 * Deliberately browser-/playwright-free: resolveGotoPhase gets its
 * input as a narrow interface (hrefs, budget, cap, optional signal)
 * instead of the whole SearchRun — tracker.start/end, deadline.notePhase
 * and step() stay in search.ts (that remains the place where phase
 * timings and abort reporting are wired). Fetches run in
 * resolveGotoTargets() (resolveGoto.ts), not in the scope logic —
 * the scope split is thus unit-testable without network.
 *
 * Compat: search.ts re-exports mapParsedResults /
 * phase1CandidateHrefs / NUM_RESULTS_MAX / GOTO_PHASE1_CAP_MS onward
 * (test/search-quality.test.ts + test/q2-deferred-honesty.test.ts
 * import from there; resolution: S4, plan-refactor-v2.md).
 */
import { resolveGotoTargets, type PendingGoto } from "./resolveGoto.js";
import { abortedGotoPending } from "./deferred.js";
import { applyDomainDedupe } from "./dedupe.js";
import type { ParsedSerp, SearchResult } from "./types.js";

/** Upper bound of options.numResults (Q1: cap 10→20) — exported
 * for the constants tests (test/search-quality.test.ts). */
export const NUM_RESULTS_MAX = 20;

/**
 * Cap of goto phase 1 (L4): min. GOTO_PHASE1_CAP_MS or remaining budget
 * (the inner overall cap sits in resolveGotoTargets itself).
 * Exported for the constants tests (Q2: 3_000→5_000).
 */
export const GOTO_PHASE1_CAP_MS = 5_000;

/**
 * Phase-1 scope (Q2): the first numResults unique /goto hrefs in
 * SERP order (dedupe, slice) — the rest travels directly into the
 * deferred job (abortedGotoPending semantics). Exported for tests.
 */
export function phase1CandidateHrefs(
	gotoHrefs: string[],
	numResults: number,
): string[] {
	return [...new Set(gotoHrefs)].slice(0, numResults);
}

/** Result of goto phase 1 (node-side /goto resolution). */
export interface GotoResolution {
	/** All /goto hrefs found in the results (duplicates possible). */
	hrefs: string[];
	/** Phase-1 resolutions: gotoHref -> target URL. */
	map: Map<string, string>;
	/** Raw result incl. deferred-pending list. */
	resolved: { map: Map<string, string>; pending: PendingGoto[] };
}

/** Input of the goto phase-1 scope orchestration (resolveGotoPhase). */
export interface ResolveGotoPhaseInput {
	/** All /goto hrefs found in the results (duplicates possible). */
	gotoHrefs: string[];
	/** Phase-1 scope: blocking only the first numResults unique hrefs. */
	numResults: number;
	/** Remaining budget of the deadline in ms (before the goto phase starts). */
	budgetMs: number;
	/** Phase-1 cap in ms (search.ts: GOTO_PHASE1_CAP_MS). */
	capMs: number;
	/** Search signal (Esc, Pi tool abort) — chained via AbortSignal.any
	 * with the phase-cap signal. exactOptionalPropertyTypes:
	 * only set when defined. */
	signal?: AbortSignal;
}

/**
 * Goto phase 1 (node-side /goto resolution, resolveGoto.ts, L6):
 * 302s are caught, everything else travels non-blocking into the
 * deferred job.
 *
 * - No hrefs: empty result.
 * - Budget used up before phase 1 (budgetMs <= 0): don't even
 *   ask — all tokens go directly as pending (abortedGotoPending,
 *   fallback ripening time) into the deferred job.
 * - Phase-1 scope (Q2): blocking only the first numResults unique
 *   hrefs; the remaining unique hrefs go into the
 *   deferred job directly without an ask (abortedGotoPending semantics).
 * - Cap (L4): min. capMs or remaining budget, chained via AbortSignal.any()
 *   with the search signal; aborted asks count in
 *   resolveGotoTargets() as pending.
 *
 * pending covers both groups (phase-1 held/aborted + Q2 scope skips);
 * the note counting computes over hrefs (all tokens).
 * Phase timings (tracker.start/end + notePhase) are done by the caller
 * (search.ts) — only the pure domain logic runs here.
 */
export async function resolveGotoPhase(
	input: ResolveGotoPhaseInput,
): Promise<GotoResolution> {
	const { gotoHrefs, numResults, budgetMs, capMs } = input;
	if (gotoHrefs.length === 0) {
		return { hrefs: gotoHrefs, map: new Map(), resolved: { map: new Map(), pending: [] } };
	}
	if (budgetMs <= 0) {
		return {
			hrefs: gotoHrefs, map: new Map(),
			resolved: { map: new Map(), pending: abortedGotoPending(gotoHrefs) },
		};
	}
	// Q2: phase-1 scope = top-N unique hrefs; rest directly deferred.
	const uniqueHrefs = [...new Set(gotoHrefs)];
	const phase1Answered = phase1CandidateHrefs(uniqueHrefs, numResults);
	const deferredHrefs = uniqueHrefs.slice(phase1Answered.length);
	const capSignal = AbortSignal.timeout(Math.max(1, Math.min(capMs, budgetMs)));
	const gotoSignal = input.signal
		? AbortSignal.any([input.signal, capSignal])
		: capSignal;
	// Phase-1 scope: resolveGotoTargets() only asks the top-N hrefs;
	// remaining tokens go directly into the deferred job (fallback ripening time).
	const asked = phase1Answered.length > 0
		? await resolveGotoTargets(phase1Answered, gotoSignal)
		: { map: new Map<string, string>(), pending: [] as PendingGoto[] };
	return {
		hrefs: gotoHrefs,
		map: asked.map,
		resolved: {
			map: asked.map,
			pending: [...asked.pending, ...abortedGotoPending(deferredHrefs)],
		},
	};
}

/**
 * Result mapping: RawResult[] (parser) → SearchResult[] (positions,
 * domain dedupe, numResults cap). Own exported function (Q1),
 * so the mapping is unit-testable without a browser
 * (test/search-quality.test.ts).
 *
 * - Goto targets from gotoMap (phase 1) are pulled in (resolvedVia "goto").
 * - Domain dedupe (src/dedupe.ts): max. 2 results per domain, the rest
 *   slides to the back — runs BEFORE the slice, so duplicates don't
 *   eat slots (order of the best results stays stable).
 * - URL-less rescues (resolvedVia "title", url: "") keep their
 *   position; SearchResult.url may be "".
 */
export function mapParsedResults(
	rawResults: ParsedSerp["results"],
	numResults: number,
	gotoMap: Map<string, string>,
): SearchResult[] {
	const mapped = rawResults.map((r) => {
		const target = r.gotoHref ? gotoMap.get(r.gotoHref) : undefined;
		const resolvedVia = target ? ("goto" as const) : r.resolvedVia;
		return {
			title: r.title,
			url: target ?? r.url,
			snippet: r.snippet,
			// exactOptionalPropertyTypes: resolvedVia/gotoHref only written along,
			// when set; the deferred job finds the mapping via gotoHref.
			...(resolvedVia !== undefined ? { resolvedVia } : {}),
			...(r.gotoHref ? { gotoHref: r.gotoHref } : {}),
		};
	});
	return applyDomainDedupe(mapped)
		.slice(0, numResults)
		.map((r, i) => ({ ...r, position: i + 1 }));
}