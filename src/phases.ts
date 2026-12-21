import type { PhaseTiming } from "./types.js";

/**
 * Latency profiling (L1, extracted from search.ts): search start
 * time + phases array. Each section calls start() and reports its
 * duration via endPhase(name). `capped` (L4): phase was clipped or
 * cut off by the deadline budget — marked on the PhaseTiming.
 *
 * The timings array is delivered on the response object
 * (phaseTimings/wallTimeMs — measurement basis for tools/bench-latency.ts).
 */
export class PhaseTracker {
	/** Phase breakdown in order (appended as phaseTimings). */
	readonly timings: PhaseTiming[] = [];
	/** Timestamp of the last start() call. */
	#startMs = Date.now();

	/** Begin a new phase section (duration measurement from now on). */
	start(): void {
		this.#startMs = Date.now();
	}

	/**
	 * End a phase: collect the measured duration since start().
	 * `capped` = phase was clipped by the deadline budget.
	 */
	end(name: string, capped = false): void {
		this.timings.push({
			name,
			ms: Date.now() - this.#startMs,
			...(capped ? { capped: true } : {}),
		});
	}
}