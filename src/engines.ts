import {
	classifyStatus, engineFailureNote, GOTO_DEFERRED_NOTE_RE,
} from "./status.js";
import type {
	EngineId,
	EngineSearchSection,
	PhaseTiming,
	SearchResult,
} from "./types.js";

/**
 * Parallele Engine-Orchestrierung (Schritt D2, plan-ddg-parallel.md;
 * Bing verdrahtet: plan-bing-ddg-ai.md, A1).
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
 *     duckduckgo.ts, Bing-Lauf aus bing.ts) liefert search.ts hinein —
 *     deshalb leben hier nur die Merge-Regeln, kein Browser-Code.
 *
 * Zuordnungs-/Degrade-Regeln:
 *  - Referenz-Engine (referenceEngine()): google, wenn google konfiguriert
 *    lief; sonst das ERSTE Element der Engines-Liste (ddg-only →
 *    duckduckgo bleibt Verhalten; ["bing"] → bing; ["bing", "duckduckgo"]
 *    → bing). Die Referenz füllt top-level results/aiSummary/status; die
 *    Sektionen landen zusätzlich im `engines`-Record (auch google-only →
 *    Konsistenz).
 *  - Referenz wirft (Google-Ausfall bei google-Konfiguration = bisheriges
 *    Wurf-Verhalten; der Ausfall der Referenz bei bing-/ddg-only) →
 *    orchestrateEngines wirft weiter.
 *  - Nicht-Referenz fällt aus → die Referenz-Sektion steht allein weiter,
 *    sie bekommt die Status-Note "<engine>: <Grund>" und level "degraded"
 *    (Q2: via classifyStatus — eine deferred-only-Note allein degradiert
 *    nicht mehr).
 *  - aiSummary: liefert (zuerst) die Google-Engine — der Runner setzt
 *    das Feld (string | null), DDG-/Bing-Runner lassen es weg; die
 *    Sektion übernimmt das Feld nur, wenn der Runner es gesetzt hat.
 */

/** Ergebnis eines einzelnen Engine-Laufs (Runner-Contract, D2). */
export interface EngineRunOutcome {
	/** Treffer der Engine (positioniert, ab 1; DdgResult→SearchResult ist strukturell deckungsgleich). */
	results: SearchResult[];
	/**
	 * KI-Zusammenfassung (AI Overview) — NUR der Google-Runner setzt das
	 * Feld (string | null); DDG-/Bing-Runner lassen es weg
	 * (exactOptionalPropertyTypes: weggelassen ≠ null, die Sektion
	 * spiegelt das 1:1).
	 */
	aiSummary?: string | null;
	/** Diagnose-/Degrade-Notes dieser Engine (leer = level "ok"). */
	notes: string[];
	/** Phasen-Breakdown dieser Engine (Google: Top-Level-Tracker; DDG: eigener Tracker mit `ddg-`-Präfix; Bing: `bing-`-Präfix). */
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
		if (id === "google" || id === "duckduckgo" || id === "bing") seen.add(id);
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
	/** Engine, die top-level füllt (google, wenn konfiguriert; sonst erstes Element der Liste). */
	reference: EngineId;
}

/**
 * Referenz-Regel (generalisiert, plan-bing-ddg-ai.md A1): google, wenn
 * konfiguriert; sonst das ERSTE Element der Engines-Liste (ddg-only →
 * duckduckgo bleibt Verhalten; ["bing"] → bing; ["bing", "duckduckgo"]
 * → bing). Leer → "google" (Defensive; parseEngines() liefert nie leer).
 */
export function referenceEngine(engines: EngineId[]): EngineId {
	if (engines.includes("google")) return "google";
	return engines[0] ?? "google";
}

/** Promise-reason → Error normalisieren (für Wurf + Status-Note). */
function toError(reason: unknown): Error {
	return reason instanceof Error ? reason : new Error(String(reason));
}

/**
 * Status-Semantik (Q2, plan-search-quality.md) lebt seit S1 in
 * src/status.ts (SSOT): classifyStatus() + das Deferred-Info-Note-Muster
 * GOTO_DEFERRED_NOTE_RE. Hier nur der Kompat-RE-EXPORT (test/* und
 * search.ts importieren von hier) — entfällt in einem späteren Schritt
 * (V2), sobald die Importstellen auf status.ts umgestellt sind.
 */
export { classifyStatus, GOTO_DEFERRED_NOTE_RE };

/**
 * EngineRunOutcome → EngineSearchSection (fulfilled-Zweig der
 * Orchestrierung). Seit R8 eigene Funktion, damit der Fallback-Flow
 * (provider.ts runFallbackChain) Sektionen aus Nachlauf-Outcomes
 * BAUUNGLEICH zu orchestrateEngines() aufbaut:
 *  - aiSummary-Feld nur spiegeln, wenn der Runner es gesetzt hat
 *    (Google: string | null; DDG/Bing: weggelassen),
 *  - Status-Level via classifyStatus(notes) (Q2: deferred-only bleibt "ok").
 */
export function sectionFromOutcome(o: EngineRunOutcome): EngineSearchSection {
	return {
		results: o.results,
		// aiSummary-Feld nur spiegeln, wenn der Runner es gesetzt hat
		// (Google: string | null; DDG/Bing: weggelassen).
		...(o.aiSummary !== undefined ? { aiSummary: o.aiSummary } : {}),
		status: {
			level: classifyStatus(o.notes),
			notes: [...o.notes],
		},
		phaseTimings: o.phaseTimings,
		wallTimeMs: o.wallTimeMs,
	};
}

/**
 * Engine-Läufe parallel fahren und mergen: Promise.allSettled über alle
 * konfigurierten Runner, dann Sektions-Aufbau + Referenz-Zuordnung +
 * Degrade-Notes (Regeln im Modul-Kopf). Die Referenz leitet
 * referenceEngine() intern aus derselben Regel ab (google, wenn
 * konfiguriert; sonst erstes Element).
 *
 * Wirft NUR, wenn die Referenz-Engine fällt (Google-Ausfall bei google-
 * Konfiguration = bisheriges Wurf-Verhalten; der Ausfall der Referenz
 * bei bing-/ddg-only).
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
			sections[id] = sectionFromOutcome(outcome.value);
		} else {
			failures.set(id, outcome.reason);
		}
	}

	const reference: EngineId = referenceEngine(engines);

	// Referenz-Ausfall → weiterwerfen (Google = Referenz-Engine wirft wie
	// bisher; bei bing-/ddg-only ist die erste konfigurierte Engine die
	// Referenz).
	const refFailure = failures.get(reference);
	if (refFailure !== undefined) throw toError(refFailure);

	// Teilausfall der NICHT-Referenz-Engine: Status-Note an der
	// Referenz-Sektion ("duckduckgo: <Grund>"), Level degraded.
	const refSection = sections[reference];
	for (const id of engines) {
		if (id === reference || !failures.has(id) || refSection === undefined) continue;
		refSection.status.notes.push(
			engineFailureNote(id, toError(failures.get(id)).message),
		);
		refSection.status.level = classifyStatus(refSection.status.notes);
	}

	return { sections, reference };
}