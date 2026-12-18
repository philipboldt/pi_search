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
 * classifyStatus() in Response-Form (level+notes, Notes-Array kopiert):
 * die Response-Träger (SearchResponse.status / EngineSearchSection.status)
 * brauchen level UND notes — Level-Regel bleibt die von classifyStatus().
 */
export function classifyStatusResponse(
	notes: string[],
): { level: "ok" | "degraded"; notes: string[] } {
	return {
		level: classifyStatus(notes),
		notes: [...notes],
	};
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

// ---------------------------------------------------------------------------
// buildRunNotes: die Note-Rechnung des Google-Laufs (S2/V2, aus
// search.ts assembleResults herausgezogen — reine Code-Verschiebung).
// Fachlogik, kein Orchestrierungs-Flow: Input ist die reine Zahlen-/Ergebnis-
// lage des Laufs, Output die Note-Liste in EXAKT bestehender Reihenfolge
// (deadline → deferred → unresolved → dropped → canary-drift).
// Browser-/playwright-frei — unit-testbar (test/status.test.ts).
// Die 0-Treffer-Diagnose BLEIBT browserhaltig in search.ts
// assembleResults (SERP-Präsenz-Check via page.locator → Wurf vs. Note):
// assembleResults hängt die Zero-Hit-Note als letzte Note an, bzw. wirft.
// ---------------------------------------------------------------------------

/**
 * Input-Form der buildRunNotes-Rechnung (S2/V2): alles, was die
 * Note-Liste des Google-Laufs braucht — reine Zahlen, keine
 * Page-/resolveGoto-Objekte (kein Import-Zyklus).
 */
export interface RunNotesInput {
	/**
	 * Erste vom Deadline-Budget überschnittene Phase
	 * (DeadlineController.cutPhase: string | null — null = nichts
	 * überschnitten; exactOptionalPropertyTypes: Feld fehlt ODER null).
	 */
	cutPhase?: string | null;
	/** Alle im Lauf gefundenen /goto-Hrefs (Duplikate möglich — werden dedupliziert gerechnet). */
	gotoHrefs: string[];
	/** Phase-1-Auflösungen (goto.map.size): href → Ziel-URL, sofort-302er. */
	gotoResolved: number;
	/** Deferred-pending Tokens (Phase-1-held/aborted + Q2-Scope-Skips). */
	gotoPending: number;
	/** Treffer ohne auflösbare URL, verworfen (parsed.stats.dropped). */
	dropped: number;
	/** Selector-Canary-Drift (parsed.stats.canary === "drift"). */
	canaryDrift: boolean;
}

/**
 * Note-Rechnung des Google-Laufs (reine Funktion, browserfrei):
 * Teilausfälle werden annotiert statt geworfen — die Notes wandern
 * in die Sektion und werden dort von classifyStatus() bewertet.
 *
 * - Deadline-Note (L4): erste überschnittene Phase — Teilergebnis mit
 *   Status-Note statt Wurf.
 * - Deferred-/Unresolved-Rechnung (L6/Q2): dedupliziert über die
 *   Hrefs — "nicht auflösbar" = alles außer sofort-302 und Deferred
 *   (held/Timeout/Abbruch zählen als pending; die Q2-Scope-Skips sind
 *   per Definition pending und zählen NICHT als fehlgeschlagen).
 * - Canary-Drift: Pass-2-Fallback aktiv → Parser-Selectoren prüfen.
 * Reihenfolge = bisherige assembleResults-Reihenfolge (parity).
 */
export function buildRunNotes(input: RunNotesInput): string[] {
	const notes: string[] = [];
	// Deadline-Note (L4): erste überschnittene Phase — Teilergebnis
	// mit Status-Note statt Wurf (deferred-only-Notes degradieren nicht).
	if (input.cutPhase) notes.push(deadlineCutNote(input.cutPhase));
	// Dedupliziert rechnen: "nicht auflösbar" = alles außer sofort-302
	// und Deferred (L6: held/Timeout/Abbruch zählen als pending).
	const uniqueGoto = new Set(input.gotoHrefs);
	const gotoFailed = uniqueGoto.size - input.gotoResolved - input.gotoPending;
	if (input.gotoPending > 0) {
		notes.push(deferredNote(input.gotoPending));
	}
	if (gotoFailed > 0) {
		notes.push(unresolvedGotoNote(gotoFailed));
	}
	if (input.dropped > 0) {
		notes.push(droppedNote(input.dropped));
	}
	if (input.canaryDrift) {
		notes.push(
			"Selector-Drift: keine yuRUbf/UWckNb-Anker mehr (Pass-2-Fallback aktiv) – Parser-Selectoren prüfen!",
		);
	}
	return notes;
}