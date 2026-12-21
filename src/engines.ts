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
 * Parallel engine orchestration (step D2, plan-ddg-parallel.md;
 * Bing wired: plan-bing-ddg-ai.md, A1).
 *
 * Two building blocks, deliberately browser-/playwright-free (testable with
 * stub runners, see test/engines.test.ts):
 *
 *  1. parseEngines(): parse SearchOptions.engines — default
 *     DEFAULT_ENGINES ["google", "duckduckgo", "bing"] (all three run in
 *     parallel; the `engines` option acts as the SWITCH to narrow down
 *     to one or more), filter duplicates + unknown values (order: first
 *     occurrence), completely empty after filter → fallback
 *     DEFAULT_ENGINES + status note.
 *
 *  2. orchestrateEngines(): engine runs in parallel via Promise.allSettled
 *     and merge into EngineSearchSection sections + reference assignment.
 *     The runners themselves (Google flow from search.ts, DDG run from
 *     duckduckgo.ts, Bing run from bing.ts) are handed in by search.ts —
 *     so only the merge rules live here, no browser code.
 *
 * Assignment/degrade rules:
 *  - Reference engine (referenceEngine()): google, if google was configured
 *    and ran; otherwise the FIRST element of the engines list (ddg-only →
 *    duckduckgo keeps behavior; ["bing"] → bing; ["bing", "duckduckgo"]
 *    → bing). The reference fills top-level results/aiSummary/status; the
 *    sections additionally land in the `engines` record (google-only too →
 *    consistency).
 *  - Reference throws (Google failure with google configured = previous
 *    throw behavior; the reference failure in bing-/ddg-only) →
 *    orchestrateEngines keeps throwing.
 *  - Non-reference drops out → the reference section stands alone on,
 *    it gets the status note "<engine>: <reason>" and level "degraded"
 *    (Q2: via classifyStatus — a deferred-only note alone no longer degrades).
 *  - aiSummary: delivered by (first) the Google engine — the runner sets
 *    the field (string | null), DDG-/Bing runners omit it; the
 *    section only takes over the field if the runner set it.
 */

/** Result of a single engine run (runner contract, D2). */
export interface EngineRunOutcome {
	/** Results of the engine (positioned, from 1; DdgResult→SearchResult is structurally congruent). */
	results: SearchResult[];
	/**
	 * AI summary (AI Overview) — ONLY the Google runner sets the
	 * field (string | null); DDG-/Bing runners omit it
	 * (exactOptionalPropertyTypes: omitted ≠ null, the section
	 * mirrors that 1:1).
	 */
	aiSummary?: string | null;
	/** Diagnostic/degrade notes of this engine (empty = level "ok"). */
	notes: string[];
	/** Phase breakdown of this engine (Google: top-level tracker; DDG: own tracker with `ddg-` prefix; Bing: `bing-` prefix). */
	phaseTimings: PhaseTiming[];
	/** Wall-time of this run in milliseconds. */
	wallTimeMs: number;
}

/** An engine runner: produces the run result (or throws). */
export type EngineRunner = () => Promise<EngineRunOutcome>;

/**
 * Default engine set (engine-switch change): when the `engines` option
 * is omitted or empty, ALL THREE engines run in parallel — google keeps
 * the reference role (top-level results/aiSummary/status; AI Overview
 * is Google-only), DDG/Bing add independent per-engine sections. Pass
 * `engines: ["google"]` (or any subset) to switch down to fewer engines.
 */
export const DEFAULT_ENGINES: EngineId[] = ["google", "duckduckgo", "bing"];

/** Result of the engines-option parsing (D2). */
export interface ParsedEngines {
	/** Valid, deduplicated engine list (order: first occurrence). */
	engines: EngineId[];
	/**
	 * Status note, if the option was set but contained NO valid engine
	 * (fallback google). Pure duplicates/unknowns are only
	 * filtered, without a note.
	 */
	fallbackNote?: string;
}

/**
 * Parse the engines option (engine-switch): default DEFAULT_ENGINES
 * (all three in parallel); filter duplicates and unknowns; empty after
 * filter → fallback DEFAULT_ENGINES + fallbackNote.
 */
export function parseEngines(engines?: EngineId[]): ParsedEngines {
	if (engines === undefined || engines.length === 0) {
		return { engines: [...DEFAULT_ENGINES] };
	}
	const seen = new Set<EngineId>();
	for (const id of engines) {
		if (id === "google" || id === "duckduckgo" || id === "bing") seen.add(id);
	}
	if (seen.size === 0) {
		return {
			engines: [...DEFAULT_ENGINES],
			fallbackNote:
				'engines-Option enthielt keine gültige Engine – Fallback auf ' +
				DEFAULT_ENGINES.join(" + "),
		};
	}
	return { engines: [...seen] };
}

/** Merged result of the orchestration (D2). */
export interface EngineOrchestration {
	/** Sections per actually driven engine (reference always included). */
	sections: Partial<Record<EngineId, EngineSearchSection>>;
	/** Engine that fills top level (google if configured; otherwise first element of the list). */
	reference: EngineId;
}

/**
 * Reference rule (generalized, plan-bing-ddg-ai.md A1): google, if
 * configured; otherwise the FIRST element of the engines list (ddg-only →
 * duckduckgo keeps behavior; ["bing"] → bing; ["bing", "duckduckgo"]
 * → bing). Empty → "google" (defensive; parseEngines() never returns empty).
 */
export function referenceEngine(engines: EngineId[]): EngineId {
	if (engines.includes("google")) return "google";
	return engines[0] ?? "google";
}

/** Normalize promise reason → Error (for throw + status note). */
function toError(reason: unknown): Error {
	return reason instanceof Error ? reason : new Error(String(reason));
}

/**
 * Status semantics (Q2, plan-search-quality.md) live since S1 in
 * src/status.ts (SSOT): classifyStatus() + the deferred-info-note pattern
 * GOTO_DEFERRED_NOTE_RE. Only the compat RE-EXPORT here (test/* and
 * search.ts import from here) — drops out in a later step
 * (V2), once the import sites are switched to status.ts.
 */
export { classifyStatus, GOTO_DEFERRED_NOTE_RE };

/**
 * EngineRunOutcome → EngineSearchSection (fulfilled branch of the
 * orchestration). Own function since R8, so the fallback flow
 * (provider.ts runFallbackChain) builds sections from follow-up outcomes
 * STRUCTURALLY IDENTICALLY to orchestrateEngines():
 *  - mirror the aiSummary field only if the runner set it
 *    (Google: string | null; DDG/Bing: omitted),
 *  - status level via classifyStatus(notes) (Q2: deferred-only stays "ok").
 */
export function sectionFromOutcome(o: EngineRunOutcome): EngineSearchSection {
	return {
		results: o.results,
		// Mirror the aiSummary field only if the runner set it
		// (Google: string | null; DDG/Bing: omitted).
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
 * Drive engine runs in parallel and merge: Promise.allSettled over all
 * configured runners, then section building + reference assignment +
 * degrade notes (rules in the module header). The reference is derived
 * by referenceEngine() internally from the same rule (google, if
 * configured; otherwise first element).
 *
 * Throws ONLY if the reference engine drops (Google failure with google
 * configured = previous throw behavior; the reference failure
 * in bing-/ddg-only).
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
		if (outcome === undefined) continue;  // should not happen (same length)
		if (outcome.status === "fulfilled") {
			sections[id] = sectionFromOutcome(outcome.value);
		} else {
			failures.set(id, outcome.reason);
		}
	}

	const reference: EngineId = referenceEngine(engines);

	// Reference failure → rethrow (Google = reference engine throws as
	// before; in bing-/ddg-only the first configured engine is the
	// reference).
	const refFailure = failures.get(reference);
	if (refFailure !== undefined) throw toError(refFailure);

	// Partial failure of the NON-REFERENCE engine: status note on the
	// reference section ("duckduckgo: <Grund>"), level degraded.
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