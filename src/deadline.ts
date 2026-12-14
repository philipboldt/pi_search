/**
 * Hard-Deadline-Budget-Controller (L4, aus search.ts herausgezogen).
 *
 * options.deadlineMs (Default 15 s) spannt ab dem Such-Start (nach
 * Cache-Check) ein Gesamt-Budget auf. Phasen-Caps klemmen aufs
 * Rest-Budget; die erste Phase, die das Budget überläuft, bekommt die
 * Status-Note ("Deadline erreicht: <Phase> abgeschnitten").
 *
 * Semantik (1:1 aus googleSearch()):
 *  - remainingMs(): Restliches Budget in ms (≤ 0 = Deadline überschritten).
 *  - phaseCap(ms): natürliches Phasen-Budget oder Rest-Budget, was kleiner ist.
 *  - notePhase(name): erst-notiert die erste Phase, die das Budget
 *    überschnitt (cutPhase-Getter); spätere Überschreitungen zählen nicht.
 *  - Ein negatives/abgelaufenes Budget wird sofort als überschritten
 *    gemeldet (remainingMs() ≤ 0, notePhase greift direkt).
 */
export interface DeadlineController {
	/** Restliches Deadline-Budget in ms (≤ 0 = Deadline überschritten). */
	remainingMs(): number;
	/** Phasen-Cap: natürliches Budget oder Rest-Budget, was kleiner ist. */
	phaseCap(ms: number): number;
	/** Erste Phase, die das Budget überschnitt, für die Status-Note notieren. */
	notePhase(name: string): void;
	/**
	 * Erste Phase, die das Budget überschnitt (null = Budget noch nicht
	 * weg / noch nicht notiert). Basis der Status-Note
	 * "Deadline erreicht: <cutPhase> abgeschnitten".
	 */
	readonly cutPhase: string | null;
}

/**
 * Deadline-Controller ab jetzt: das Gesamt-Budget startet beim Aufruf
 * und läuft in Echtzeit ab (Wanduhr, kein Timer — nur Abfragen).
 */
export function createDeadline(budgetMs: number): DeadlineController {
	const endsAt = Date.now() + budgetMs;
	/** Erste Phase, die das Budget überschnitt (für die Status-Note). */
	let cut: string | null = null;
	const remainingMs = (): number => endsAt - Date.now();
	return {
		remainingMs,
		/** Phasen-Cap: natürliches Budget oder Rest-Budget, was kleiner ist. */
		phaseCap: (ms: number): number => Math.min(ms, remainingMs()),
		/** Nach einer Phase: ist das Budget schon weg, die Phase notieren. */
		notePhase: (name: string): void => {
			if (cut === null && remainingMs() <= 0) cut = name;
		},
		get cutPhase(): string | null {
			return cut;
		},
	};
}