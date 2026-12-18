import type {
	EngineId,
	EngineSearchSection,
	PhaseTiming,
	SearchResult,
} from "./types.js";

/**
 * Parallele Engine-Orchestrierung (Schritt D2, plan-ddg-parallel.md).
 *
 * Zwei Bausteine, bewusst browser-/playwright-frei (testbar mit Stub-
 * Runnern, siehe test/engines.test.ts):
 *
 *  1. parseEngines(): SearchOptions.engines parsen — Default ["google"],
 *     Duplikate + unbekannte Werte filtern (Reihenfolge: erstes Vorkommen),
 *     komplett leer nach Filter → Fallback ["google"] + Status-Note.
 *
 *  2. orchestrateEngines(): Engine-Läufe parallel via Promise.allSettled
 *     und in EngineSearchSection-Sektionen + Referenz-Zuordnung mergen.
 *     Die Runner selbst (Google-Flow aus search.ts, DDG-Lauf aus
 *     duckduckgo.ts) liefert search.ts hinein — deshalb leben hier nur
 *     die Merge-Regeln, kein Browser-Code.
 *
 * Zuordnungs-/Degrade-Regeln:
 *  - Referenz-Engine = google, wenn google konfiguriert lief; sonst
 *    duckduckgo (ddg-only). Die Referenz füllt top-level
 *    results/aiSummary/status; die Sektionen landen zusätzlich im
 *    `engines`-Record (auch google-only → Konsistenz).
 *  - Referenz wirft (Google-Ausfall = bisheriges Wurf-Verhalten; DDG-
 *    Ausfall bei ddg-only) → orchestrateEngines wirft weiter.
 *  - Nicht-Referenz fällt aus → Google-Sektion steht allein weiter, die
 *    Sektion der Referenz bekommt die Status-Note
 *    "<engine>: <Grund>" und level "degraded" (Q2: via classifyStatus —
 *    eine deferred-only-Note allein degradiert nicht mehr).
 *  - aiSummary: nur die Google-Engine liefert sie — der Runner setzt das
 *    Feld (string | null), der DDG-Runner lässt es weg; die Sektion
 *    übernimmt das Feld nur, wenn der Runner es gesetzt hat.
 */

/** Ergebnis eines einzelnen Engine-Laufs (Runner-Contract, D2). */
export interface EngineRunOutcome {
	/** Treffer der Engine (positioniert, ab 1; DdgResult→SearchResult ist strukturell deckungsgleich). */
	results: SearchResult[];
	/**
	 * KI-Zusammenfassung (AI Overview) — NUR der Google-Runner setzt das
	 * Feld (string | null); der DDG-Runner lässt es weg (exactOptionalPropertyTypes:
	 * weggelassen ≠ null, die Sektion spiegelt das 1:1).
	 */
	aiSummary?: string | null;
	/** Diagnose-/Degrade-Notes dieser Engine (leer = level "ok"). */
	notes: string[];
	/** Phasen-Breakdown dieser Engine (Google: Top-Level-Tracker; DDG: eigener Tracker mit `ddg-`-Präfix). */
	phaseTimings: PhaseTiming[];
	/** Wall-Time dieses Laufs in Millisekunden. */
	wallTimeMs: number;
}

/** Ein Engine-Runner: erzeugt das Lauf-Ergebnis (oder wirft). */
export type EngineRunner = () => Promise<EngineRunOutcome>;

/** Ergebnis des engines-Option-Parsings (D2). */
export interface ParsedEngines {
	/** Gültige, deduplizerte Engine-Liste (Reihenfolge: erstes Vorkommen). */
	engines: EngineId[];
	/**
	 * Status-Note, wenn die Option gesetzt war aber KEINE gültige Engine
	 * enthielt (Fallback google). Reine Duplikate/Unbekanntes werden nur
	 * gefiltert, ohne Note.
	 */
	fallbackNote?: string;
}

/**
 * engines-Option parsen: Default ["google"]; Duplikate und Unbekanntes
 * filtern; leer nach Filter → Fallback ["google"] + fallbackNote.
 */
export function parseEngines(engines?: EngineId[]): ParsedEngines {
	if (engines === undefined || engines.length === 0) {
		return { engines: ["google"] };
	}
	const seen = new Set<EngineId>();
	for (const id of engines) {
		if (id === "google" || id === "duckduckgo") seen.add(id);
	}
	if (seen.size === 0) {
		return {
			engines: ["google"],
			fallbackNote:
				'engines-Option enthielt keine gültige Engine – Fallback auf "google"',
		};
	}
	return { engines: [...seen] };
}

/** Merged-Resultat der Orchestrierung (D2). */
export interface EngineOrchestration {
	/** Sektionen pro tatsachlich gefahrener Engine (Referenz immer enthalten). */
	sections: Partial<Record<EngineId, EngineSearchSection>>;
	/** Engine, die top-level füllt (google, wenn konfiguriert; sonst duckduckgo). */
	reference: EngineId;
}

/** Promise-reason → Error normalisieren (für Wurf + Status-Note). */
function toError(reason: unknown): Error {
	return reason instanceof Error ? reason : new Error(String(reason));
}

/**
 * Status-Semantik (Q2, plan-search-quality.md): reine Deferred-Notes
 * („X /goto-Token(s) deferred (Hintergrund-Job)“) sind INFO-Notes —
 * die Tokens lösen im Hintergrund-Job ohnehin auf. Level "degraded"
 * nur bei mind. EINER echten Teilausfall-Note (canary drift, 0 Treffer,
 * Parse-/Deadline-Fehler, Engine-Ausfall, …). Notes-Array bleibt
 * unangetastet (Info-Notes bleiben sichtbar). Exportiert für Tests.
 */
export const GOTO_DEFERRED_NOTE_RE = /^\d+ \/goto-Token(s)? deferred \(Hintergrund-Job\)$/;

/** Notes → Status-Level (Q2: deferred-only bleibt "ok"). */
export function classifyStatus(
	notes: string[],
): "ok" | "degraded" {
	return notes.some((n) => !GOTO_DEFERRED_NOTE_RE.test(n)) ? "degraded" : "ok";
}

/**
 * Engine-Läufe parallel fahren und mergen: Promise.allSettled über alle
 * konfigurierten Runner, dann Sektions-Aufbau + Referenz-Zuordnung +
 * Degrade-Notes (Regeln im Modul-Kopf).
 *
 * Wirft NUR, wenn die Referenz-Engine fällt (Google-Ausfall bei google-
 * Konfiguration = bisheriges Wurf-Verhalten; DDG-Ausfall bei ddg-only).
 */
export async function orchestrateEngines(
	engines: EngineId[],
	runners: Partial<Record<EngineId, EngineRunner>>,
): Promise<EngineOrchestration> {
	const settled = await Promise.allSettled(
		engines.map((id) => {
			const runner = runners[id];
			return runner
				? runner()
				: Promise.reject(new Error(`Kein Runner für Engine "${id}" registriert.`));
		}),
	);

	const sections: Partial<Record<EngineId, EngineSearchSection>> = {};
	const failures = new Map<EngineId, unknown>();
	for (const [i, id] of engines.entries()) {
		const outcome = settled[i];
		if (outcome === undefined) continue; // Should not happen (längen-gleich)
		if (outcome.status === "fulfilled") {
			const o = outcome.value;
			sections[id] = {
				results: o.results,
				// aiSummary-Feld nur spiegeln, wenn der Runner es gesetzt hat
				// (Google: string | null; DDG: weggelassen).
				...(o.aiSummary !== undefined ? { aiSummary: o.aiSummary } : {}),
				status: {
					level: classifyStatus(o.notes),
					notes: [...o.notes],
				},
				phaseTimings: o.phaseTimings,
				wallTimeMs: o.wallTimeMs,
			};
		} else {
			failures.set(id, outcome.reason);
		}
	}

	const reference: EngineId = engines.includes("google") ? "google" : "duckduckgo";

	// Referenz-Ausfall → weiterwerfen (Google = Referenz-Engine wirft wie
	// bisher; bei ddg-only ist DDG die Referenz).
	const refFailure = failures.get(reference);
	if (refFailure !== undefined) throw toError(refFailure);

	// Teilausfall der NICHT-Referenz-Engine: Status-Note an der
	// Referenz-Sektion ("duckduckgo: <Grund>"), Level degraded.
	const refSection = sections[reference];
	for (const id of engines) {
		if (id === reference || !failures.has(id) || refSection === undefined) continue;
		refSection.status.notes.push(
			`${id}: ${toError(failures.get(id)).message}`,
		);
		refSection.status.level = classifyStatus(refSection.status.notes);
	}

	return { sections, reference };
}