/**
 * Hard deadline budget controller (L4, extracted from search.ts).
 *
 * options.deadlineMs (default 15 s) opens an overall budget from the
 * search start (after the cache check). Phase caps clamp to the
 * remaining budget; the first phase that overruns the budget gets the
 * status note ("Deadline erreicht: <Phase> abgeschnitten").
 *
 * Semantics (1:1 from googleSearch()):
 *  - remainingMs(): remaining budget in ms (≤ 0 = deadline exceeded).
 *  - phaseCap(ms): natural phase budget or remaining budget, whichever is smaller.
 *  - notePhase(name): notes the first phase that overran the budget
 *    (cutPhase getter); later overruns don't count.
 *  - A negative/expired budget is reported as exceeded immediately
 *    (remainingMs() ≤ 0, notePhase kicks in directly).
 */
export interface DeadlineController {
	/** Remaining deadline budget in ms (≤ 0 = deadline exceeded). */
	remainingMs(): number;
	/** Phase cap: natural budget or remaining budget, whichever is smaller. */
	phaseCap(ms: number): number;
	/** Note the first phase that overran the budget, for the status note. */
	notePhase(name: string): void;
	/**
	 * First phase that overran the budget (null = budget not yet
	 * gone / not yet noted). Basis of the status note
	 * "Deadline erreicht: <cutPhase> abgeschnitten".
	 */
	readonly cutPhase: string | null;
}

/**
 * Deadline controller from now on: the overall budget starts at the
 * call and runs down in real time (wall clock, no timer — only queries).
 */
export function createDeadline(budgetMs: number): DeadlineController {
	const endsAt = Date.now() + budgetMs;
	/** First phase that overran the budget (for the status note). */
	let cut: string | null = null;
	const remainingMs = (): number => endsAt - Date.now();
	return {
		remainingMs,
		/** Phase cap: natural budget or remaining budget, whichever is smaller. */
		phaseCap: (ms: number): number => Math.min(ms, remainingMs()),
		/** After a phase: if the budget is already gone, note the phase. */
		notePhase: (name: string): void => {
			if (cut === null && remainingMs() <= 0) cut = name;
		},
		get cutPhase(): string | null {
			return cut;
		},
	};
}