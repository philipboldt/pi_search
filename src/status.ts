import type { EngineId, SearchResponse } from "./types.js";

/**
 * Q2-Status-Semantik (plan-search-quality.md, Deferred-Honesty) — SSOT.
 *
 * STATUS-SEMANTIK (bis S1 dreifach kodiert in engines.ts, persist.ts und
 * search.ts; hierher gezogen als reine Code-Verschiebung):
 *
 *  - Reine Deferred-Notes („X /goto-Token(s) deferred
 *    (Hintergrund-Job)“) sind INFO-Notes — die Tokens lösen im
 *    Hintergrund-Job ohnehin auf. Level "degraded" nur bei mind. EINER
 *    echten Teilausfall-Note (canary drift, 0 Treffer, Parse-/Deadline-
 *    Fehler, Engine-Ausfall, …). Notes-Array bleibt unangetastet
 *    (Info-Notes bleiben sichtbar).
 *  - Cache-Hit-Honesty: ein Snapshot trägt den Status vom Suchzeitpunkt;
 *    ein späteres upgradeSnapshot() kann ihn nur gegen „degraded"
 *    GEGENGEGLÄTTET haben — der Cache-Hit-Pfad glättet den Level mit
 *    derselben Regel (deferred-only → "ok"). KEIN Nachladen im Hotpath.
 *
 * SSOT: engines.ts, persist.ts und search.ts importieren hierher und
 * re-exportieren für Kompatibilitäts-Importstellen (test/*, tools/*)
 * weiter, bis diese in einem späteren Schritt (V2) umgestellt werden.
 * Browser-/playwright-frei — unit-testbar (test/status.test.ts).
 */

/**
 * Das Deferred-Info-Note-Muster (genau EINE Quelle — engines.ts
 * GOTO_DEFERRED_NOTE_RE, persist.ts DEFERRED_INFO_NOTE_RE und search.ts
 * re-exportierten es bisher dreifach):
 * „<n> /goto-Token deferred (Hintergrund-Job)" / „…Tokens…".
 */
export const GOTO_DEFERRED_NOTE_RE = /^\d+ \/goto-Token(s)? deferred \(Hintergrund-Job\)$/;

/** Notes → Status-Level (Q2: deferred-only bleibt "ok"). */
export function classifyStatus(
	notes: string[],
): "ok" | "degraded" {
	return notes.some((n) => !GOTO_DEFERRED_NOTE_RE.test(n)) ? "degraded" : "ok";
}

/**
 * Q2-Cache-Hit-Honesty für den Top-Level-Status (unit-testbar): der
 * Snapshot trägt den Status vom Suchzeitpunkt; ein späteres
 * upgradeSnapshot() kann ihn nur gegen „degraded" GEGENGEGLÄTTET haben.
 * Reine deferred-only-Notes → level "ok" (Notes bleiben als Info
 * erhalten). KEIN Nachladen im Hotpath.
 * undefined (alte Snapshots ohne status) → undefined.
 */
export function smoothStatus(
	status: SearchResponse["status"],
): SearchResponse["status"] {
	if (status === undefined) return undefined;
	return {
		level: classifyStatus(status.notes),
		notes: [...status.notes],
	};
}

/**
 * Q2-Cache-Hit-Honesty für die engines-Sektionen (unit-testbar):
 * upgradeSnapshot() glättet nur den Top-Level-Status — die
 * engines.*-Sektionen tragen den Status vom Suchzeitpunkt weiter. Am
 * Cache-Hit wird jeder Sektions-Status mit derselben Regel geglättet
 * (deferred-only → "ok"); Sections/Notes bleiben sonst unangetastet.
 * undefined (alte Snapshots ohne engines) → undefined.
 */
export function smoothEngines(
	engines: SearchResponse["engines"],
): SearchResponse["engines"] {
	if (engines === undefined) return undefined;
	const out: NonNullable<SearchResponse["engines"]> = {};
	for (const [id, section] of Object.entries(engines)) {
		if (section === undefined) continue;
		out[id as EngineId] = {
			...section,
			status: smoothStatus(section.status) ?? section.status,
		};
	}
	return out;
}

// ---------------------------------------------------------------------------
// Note-Builder: die verstreuten Status-Note-Templates als reine Funktionen.
// Nur die Strings, die bereits existieren (keine neuen Notes) — die
// Regex-Familie (GOTO_DEFERRED_NOTE_RE + classifyStatus) und ihre Erzeuger
// sollen aus einer Quelle lesbar bleiben. Erzeuger in search.ts
// (assembleResults), persist.ts (upgradeSnapshot) und engines.ts
// (orchestrateEngines) rufen die Builder ab; die DDG-Notes in
// ddgEngineRun (search.ts) bleiben vorläufig String-Templates (S2:
// buildRunNotes-Rechnung).
// ---------------------------------------------------------------------------

/** Deferred-Info-Note (Q2: degradieren den Level NICHT — see RE oben). */
export function deferredNote(count: number): string {
	return `${count} /goto-Token deferred (Hintergrund-Job)`;
}

/** Echte Teilausfall-Note: /goto-Hrefs ohne Ziel-URL (cite-Fallback). */
export function unresolvedGotoNote(count: number): string {
	return `${count} /goto-URL(s) nicht auflösbar (cite-Fallback)`;
}

/** Echte Teilausfall-Note: Treffer ohne auflösbare URL wurden verworfen. */
export function droppedNote(count: number): string {
	return `${count} Treffer ohne auflösbare URL verworfen`;
}

/** Deadline-Note (L4): erste überschnittene Phase — Teilergebnis statt Wurf. */
export function deadlineCutNote(phase: string): string {
	return `Deadline erreicht: ${phase} abgeschnitten`;
}

/**
 * Teilausfall-Note der NICHT-Referenz-Engine (engines.ts
 * orchestrateEngines): „duckduckgo: <Grund>" — macht den Level der
 * Referenz-Sektion zurück auf "degraded".
 */
export function engineFailureNote(engine: EngineId, reason: string): string {
	return `${engine}: ${reason}`;
}