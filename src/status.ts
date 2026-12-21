import type { EngineId, SearchResponse, TimeRange } from "./types.js";

/**
 * Q2 status semantics (plan-search-quality.md, deferred honesty) — SSOT.
 *
 * STATUS SEMANTICS (coded three times until S1 in engines.ts, persist.ts and
 * search.ts; pulled here as a pure code move):
 *
 *  - Pure deferred notes („X /goto-Token(s) deferred
 *    (Hintergrund-Job)") are INFO notes — the tokens resolve in the
 *    background job anyway. Level "degraded" only with at least ONE
 *    real partial-failure note (canary drift, 0 results, parse/deadline
 *    error, engine failure, …). The notes array stays untouched
 *    (info notes stay visible).
 *  - The Bing NEWS-vertical marker note („bing: News-Vertical
 *    (timeRange=…)„, s2) is an INFO note too — it tells the consumer
 *    WHICH vertical delivered the bing section, not that something
 *    failed (NEWS_VERTICAL_NOTE_RE; producer: bingDegradeNotes()).
 *  - Cache-hit honesty: a snapshot carries the status from the search time;
 *    a later upgradeSnapshot() can only have SMOOTHED it toward "degraded"
 *    — the cache-hit path smooths the level with
 *    the same rule (deferred-only → "ok"). NO reloading in the hotpath.
 *
 * SSOT: engines.ts, persist.ts and search.ts import from here and
 * re-export for compat import sites (test/*, tools/*)
 * until those are switched in a later step (V2).
 * Browser-/playwright-free — unit-testable (test/status.test.ts).
 */

/**
 * The deferred-info-note pattern (exactly ONE source — engines.ts
 * GOTO_DEFERRED_NOTE_RE, persist.ts DEFERRED_INFO_NOTE_RE and search.ts
 * re-exported it three times so far):
 * „<n> /goto-Token deferred (Hintergrund-Job)" / „…Tokens…".
 */
export const GOTO_DEFERRED_NOTE_RE = /^\d+ \/goto-Token(s)? deferred \(Hintergrund-Job\)$/;

/**
 * The Bing NEWS-vertical marker-note pattern (s2): the bing engine
 * section came from the NEWS vertical (timeRange query). INFO note —
 * like the /goto deferred notes it does NOT degrade the level (the
 * marker says WHICH vertical delivered, not that something failed).
 * Producer: bingNewsVerticalNote() (below), consumed by
 * bingDegradeNotes() (src/search.ts).
 */
export const NEWS_VERTICAL_NOTE_RE =
	/^bing: News-Vertical \(timeRange=(?:day|week|month|year)\)$/;

/** Notes → status level (Q2: deferred-only stays "ok"). */
export function classifyStatus(
	notes: string[],
): "ok" | "degraded" {
	return notes.some(
		(n) => !GOTO_DEFERRED_NOTE_RE.test(n) && !NEWS_VERTICAL_NOTE_RE.test(n),
	)
		? "degraded"
		: "ok";
}

/**
 * classifyStatus() in response form (level+notes, notes array copied):
 * the response carriers (SearchResponse.status / EngineSearchSection.status)
 * need level AND notes — the level rule stays the one from classifyStatus().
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
 * Q2 cache-hit honesty for the top-level status (unit-testable): the
 * snapshot carries the status from the search time; a later
 * upgradeSnapshot() can only have SMOOTHED it toward "degraded".
 * Pure deferred-only notes → level "ok" (notes kept as info).
 * NO reloading in the hotpath.
 * undefined (old snapshots without status) → undefined.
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
 * Q2 cache-hit honesty for the engines sections (unit-testable):
 * upgradeSnapshot() smooths only the top-level status — the
 * engines.* sections keep carrying the status from the search time. On
 * a cache hit every section status is smoothed with the same rule
 * (deferred-only → "ok"); sections/notes otherwise stay untouched.
 * undefined (old snapshots without engines) → undefined.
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
// Note builders: the scattered status-note templates as pure functions.
// Only the strings that already exist (no new notes) — the
// regex family (GOTO_DEFERRED_NOTE_RE + classifyStatus) and its producers
// should stay readable from one source. Producers in search.ts
// (assembleResults), persist.ts (upgradeSnapshot) and engines.ts
// (orchestrateEngines) call the builders; the DDG notes in
// ddgEngineRun (search.ts) stay string templates for now (S2:
// buildRunNotes computation).
// ---------------------------------------------------------------------------

/** Deferred info note (Q2: does NOT degrade the level — see RE above). */
export function deferredNote(count: number): string {
	return `${count} /goto-Token deferred (Hintergrund-Job)`;
}

/**
 * Bing NEWS-vertical marker info note (s2: does NOT degrade the level —
 * see NEWS_VERTICAL_NOTE_RE above). Producer: bingDegradeNotes()
 * (src/search.ts).
 */
export function bingNewsVerticalNote(timeRange: TimeRange): string {
	return `bing: News-Vertical (timeRange=${timeRange})`;
}

/** Real partial-failure note: /goto hrefs without target URL (cite fallback). */
export function unresolvedGotoNote(count: number): string {
	return `${count} /goto-URL(s) nicht auflösbar (cite-Fallback)`;
}

/** Real partial-failure note: results without a resolvable URL were discarded. */
export function droppedNote(count: number): string {
	return `${count} Treffer ohne auflösbare URL verworfen`;
}

/** Deadline note (L4): first cut-off phase — partial result instead of throw. */
export function deadlineCutNote(phase: string): string {
	return `Deadline erreicht: ${phase} abgeschnitten`;
}

/**
 * Partial-failure note of the NON-REFERENCE engine (engines.ts
 * orchestrateEngines): „duckduckgo: <Grund>" — pulls the level of the
 * reference section back to "degraded".
 */
export function engineFailureNote(engine: EngineId, reason: string): string {
	return `${engine}: ${reason}`;
}

// ---------------------------------------------------------------------------
// buildRunNotes: the note computation of the Google run (S2/V2, pulled out
// of search.ts assembleResults — pure code move).
// Domain logic, not orchestration flow: input is the pure numbers/result
// situation of the run, output the note list in EXACTLY existing order
// (deadline → deferred → unresolved → dropped → canary-drift).
// Browser-/playwright-free — unit-testable (test/status.test.ts).
// The 0-results diagnosis STAYS browser-bound in search.ts
// assembleResults (SERP presence check via page.locator → throw vs. note):
// assembleResults appends the zero-hit note as the last note, or throws.
// ---------------------------------------------------------------------------

/**
 * Input form of the buildRunNotes computation (S2/V2): everything the
 * note list of the Google run needs — pure numbers, no
 * page/resolveGoto objects (no import cycle).
 */
export interface RunNotesInput {
	/**
	 * First phase cut off by the deadline budget
	 * (DeadlineController.cutPhase: string | null — null = nothing
	 * cut off; exactOptionalPropertyTypes: field missing OR null).
	 */
	cutPhase?: string | null;
	/** All /goto hrefs found in the run (duplicates possible — counted deduplicated). */
	gotoHrefs: string[];
	/** Phase-1 resolutions (goto.map.size): href → target URL, instant 302s. */
	gotoResolved: number;
	/** Deferred-pending tokens (phase-1 held/aborted + Q2 scope skips). */
	gotoPending: number;
	/** Results without a resolvable URL, discarded (parsed.stats.dropped). */
	dropped: number;
	/** Selector canary drift (parsed.stats.canary === "drift"). */
	canaryDrift: boolean;
}

/**
 * Note computation of the Google run (pure function, browser-free):
 * partial failures are annotated instead of thrown — the notes travel
 * into the section and are rated there by classifyStatus().
 *
 * - Deadline note (L4): first cut-off phase — partial result with
 *   status note instead of throw.
 * - Deferred/unresolved computation (L6/Q2): deduplicated over the
 *   hrefs — "not resolvable" = everything except instant 302 and deferred
 *   (held/timeout/abort count as pending; the Q2 scope skips are
 *   pending by definition and do NOT count as failed).
 * - Canary drift: pass-2 fallback active → check parser selectors.
 * Order = previous assembleResults order (parity).
 */
export function buildRunNotes(input: RunNotesInput): string[] {
	const notes: string[] = [];
	// Deadline note (L4): first cut-off phase — partial result
	// with status note instead of throw (deferred-only notes do not degrade).
	if (input.cutPhase) notes.push(deadlineCutNote(input.cutPhase));
	// Count deduplicated: "not resolvable" = everything except instant 302
	// and deferred (L6: held/timeout/abort count as pending).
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