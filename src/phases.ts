import type { PhaseTiming } from "./types.js";

/**
 * Latency-Profiling (L1, aus search.ts herausgezogen): Such-Startzeit-
 * punkt + Phasen-Array. Jeder Abschnitt ruft start() und meldet seine
 * Dauer per endPhase(name). `capped` (L4): Phase wurde durch das
 * Deadline-Budget gestutzt oder abgeschnitten — markiert am PhaseTiming.
 *
 * Die timings-Array wird am Response-Objekt mitgeliefert
 * (phaseTimings/wallTimeMs — Messbasis für tools/bench-latency.ts).
 */
export class PhaseTracker {
	/** Phasen-Breakdown in Reihenfolge (wird als phaseTimings angehängt). */
	readonly timings: PhaseTiming[] = [];
	/** Zeitpunkt des letzten start()-Aufrufs. */
	#startMs = Date.now();

	/** Neuen Phase-Abschnitt beginnen (Dauer-Messung ab jetzt). */
	start(): void {
		this.#startMs = Date.now();
	}

	/**
	 * Phase beenden: gemessene Dauer seit start() einsammeln.
	 * `capped` = Phase wurde durch das Deadline-Budget gestutzt.
	 */
	end(name: string, capped = false): void {
		this.timings.push({
			name,
			ms: Date.now() - this.#startMs,
			...(capped ? { capped: true } : {}),
		});
	}
}