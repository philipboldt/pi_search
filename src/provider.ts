import { CaptchaError } from "./errors.js";
import {
	referenceEngine, sectionFromOutcome,
	type EngineRunOutcome, type EngineRunner,
} from "./engines.js";
import { engineHealthSkipNote, type EngineHealthStore } from "./health.js";
import type { EngineId, EngineSearchSection } from "./types.js";

/**
  * SearchProvider interface + fallback plan (R8, plan-r6-r8.md parts 1.1/1.3).
 *
  * Layer ABOVE engines.ts: engines.ts stays the merge rule of the
  * PARALLEL sections (Promise.allSettled, reference assignment,
  * degrade notes); provider.ts becomes the layer above — provider
  * selection (cooldown health), fallback-trigger classification and the
  * fallback chain. The existing runners (googleEngineRun/
  * ddgEngineRun/bingEngineRun in search.ts) stay unchanged;
  * search.ts packs them as SearchProvider[] (weights
  * PROVIDER_WEIGHTS, webaio pattern) and orchestrateEngines() receives
  * runners as before (derived from the providers, health-wrapped via
  * runProvider() — the fallback follow-up uses the same wrapper).
 *
  * All building blocks are browser-/playwright-free and thus unit-testable
  * (test/provider.test.ts, stub runner + fake clock):
 *
  *  1. buildProviders(): runner record → SearchProvider record.
  *  2. planProviders(): cooldown skips before orchestrateEngines() —
  *     ProviderPlan { active, providers, skipped (with note text),
  *     reference }. All engines in cooldown → the reference is
  *     FORCED to run (standstill doesn't beat a forced run).
  *  3. runProvider(): runner call with health recording — throw OR
  *     partial result with 0 hits/selector drift (outcomeFailureReason)
  *     counts as failure; pure deferred notes don't (Q2 semantics).
  *  4. classifyFallback(): fallback trigger from the reference result —
  *     CaptchaError → "captcha", other throw → "error: <msg>",
  *     degraded section with zero-hit/drift note → "degraded: <note>".
  *     Only deadline-cut/deferred notes → NO trigger.
  *  5. runFallbackChain(): sequential follow-up of the fallback
  *     order (FALLBACK_ORDER: bing before duckduckgo — steadier
  *     wall story) within the remaining budget; promote-if-successful
  *     (a section with hits is promoted without a second run);
  *     first run with ≥1 hit becomes the new reference.
 */

/** Ranking/provider weights per engine (webaio pattern; consensus s4). */
export const PROVIDER_WEIGHTS: Record<EngineId, number> = {
	google: 10,
	bing: 3,
	duckduckgo: 2,
};

/**
  * Fallback order (plan-r6-r8.md part 1.3): Bing BEFORE DuckDuckGo
  * (steadier wall story — DDG has the anomaly challenge, Bing the
  * Turnstile; in webaio operation Bing was the more reliable follow-up).
 */
export const FALLBACK_ORDER: EngineId[] = ["bing", "duckduckgo"];

/** One search provider: engine id + ranking weight + runner contract. */
export interface SearchProvider {
	readonly id: EngineId;
		/** Ranking weight (PROVIDER_WEIGHTS; consensus ranking s4). */
	readonly weight: number;
	/**
	  * Runner contract from engines.ts (search.ts registers it). The
	  * health-recording wrapper does NOT sit here, but in
	  * runProvider() — that way the provider stays a pure runner carrier.
	 */
	readonly run: EngineRunner;
}

/**
  * Runner record → SearchProvider record (weights from
  * PROVIDER_WEIGHTS). Engines without a registered runner are missing
  * from the record (orchestrateEngines then throws as before „Kein Runner…").
 */
export function buildProviders(
	engines: EngineId[],
	runners: Partial<Record<EngineId, EngineRunner>>,
): Partial<Record<EngineId, SearchProvider>> {
	const providers: Partial<Record<EngineId, SearchProvider>> = {};
	for (const id of engines) {
		const run = runners[id];
		if (run === undefined) continue;
		providers[id] = { id, weight: PROVIDER_WEIGHTS[id], run };
	}
	return providers;
}

/** Result of the provider planning (before the runs). */
export interface ProviderPlan {
		/** Active providers (not in cooldown), in engine order. */
	active: EngineId[];
		/** Active providers per engine (keys = active). */
	providers: Partial<Record<EngineId, SearchProvider>>;
		/** Engines skipped in cooldown (+ status note per engine). */
	skipped: { id: EngineId; note: string }[];
		/** Reference engine (referenceEngine() rule over the ACTIVE engines). */
	reference: EngineId;
}

/**
  * Provider planning: cooldown skips before orchestrateEngines().
 *
  * - per engine: health.isAvailable() → active, else skipped (+ note
  *   „engine-health: <id> im Cooldown übersprungen"; search.ts hangs
  *   the notes on the reference section),
  * - reference rule (referenceEngine) over the ACTIVE engines: google
  *   in cooldown ⇒ the next active engine becomes reference,
  * - ALL engines in cooldown ⇒ the reference is forced active
  *   (its skip entry drops out; the remaining skips stay as notes).
 *
  * @param now injectable clock (fake-clock tests); default: store clock.
 */
export function planProviders(
	engines: EngineId[],
	providers: Partial<Record<EngineId, SearchProvider>>,
	health: EngineHealthStore,
	now?: () => number,
): ProviderPlan {
	const skipped: { id: EngineId; note: string }[] = [];
	let active: EngineId[] = [];
	for (const id of engines) {
		const provider = providers[id];
		if (provider === undefined) continue; // no runner → orchestrateEngines reports it
		if (health.isAvailable(id, now?.())) active.push(id);
		else skipped.push({ id, note: engineHealthSkipNote(id) });
	}
	if (active.length === 0 && engines.length > 0) {
			// All in cooldown: force the reference (cooldown is a recommendation).
		active = [referenceEngine(engines)];
		for (let i = skipped.length - 1; i >= 0; i--) {
			if (skipped[i]?.id === active[0]) skipped.splice(i, 1);
		}
	}
	const activeProviders: Partial<Record<EngineId, SearchProvider>> = {};
	for (const id of active) {
		const provider = providers[id];
		if (provider !== undefined) activeProviders[id] = provider;
	}
	return {
		active,
		providers: activeProviders,
		skipped,
		reference: referenceEngine(active),
	};
}

// ---------------------------------------------------------------------------
// Health recording: runner call + failure semantics
// ---------------------------------------------------------------------------

/**
  * Zero-hit/drift/filler note patterns (mirror of the producers: status.ts
  * buildRunNotes, ddgEngineRun/bingEngineRun, assembleResults):
  * „0 Treffer extrahiert…", „…Selector-Drift…" and (S2,
  * plan-bing-repair.md C) „Filler-SERP erkannt…" (bingDegradeNotes
  * search.ts — Bing fills the b_algo slots per load with foreign
  * titles for intent-ambiguous queries). Uses classifyFallback() AND
  * outcomeFailureReason() (one source).
 */
const ZERO_HIT_DRIFT_RE = /(?<!\d)0 Treffer|Selector-Drift|Filler-SERP/i;

/**
  * Failure reason of a fulfilled outcome (null = success):
  *  - 0 hits ⇒ failure („0 Treffer"),
  *  - zero-hit/selector-drift/filler note ⇒ failure (the note itself),
  *  - pure deferred notes ⇒ NO failure (Q2 semantics).
 */
export function outcomeFailureReason(outcome: EngineRunOutcome): string | null {
	if (outcome.results.length === 0) return "0 Treffer";
	for (const note of outcome.notes) {
		if (ZERO_HIT_DRIFT_RE.test(note)) return note;
	}
	return null;
}

/** Normalize the throw reason (CaptchaError → "captcha", else message). */
export function errorReason(err: unknown): string {
	if (err instanceof CaptchaError) return "captcha";
	if (err instanceof Error) return err.message;
	return String(err);
}

/**
  * Run a provider + health recording: throw or
  * outcomeFailureReason() ≠ null → recordFailure, else recordSuccess.
  * The throw is passed through (reference failure still throws).
  * search.ts wraps EVERY run (parallel run AND
  * fallback follow-up) identically with it.
 */
export async function runProvider(
	provider: SearchProvider,
	health: EngineHealthStore,
): Promise<EngineRunOutcome> {
	try {
		const outcome = await provider.run();
		const reason = outcomeFailureReason(outcome);
		if (reason !== null) health.recordFailure(provider.id, reason);
		else health.recordSuccess(provider.id, outcome.wallTimeMs);
		return outcome;
	} catch (err) {
		health.recordFailure(provider.id, errorReason(err));
		throw err;
	}
}

// ---------------------------------------------------------------------------
// Fallback trigger classification
// ---------------------------------------------------------------------------

/** Classification of the reference result (fallback trigger, part 1.3). */
export type FallbackTrigger =
	| { trigger: false }
		/** Trigger: <reason> e.g. "captcha", "error: <msg>", "degraded: <note>". */
	| { trigger: true; reason: string };

/**
  * Reference result → fallback trigger.
 *
  *  1. Reference throws (err set): CaptchaError → reason "captcha",
  *     other throw → "error: <msg>" — always trigger (the budget
  *     gate runs separately in runFallbackChain via remainingMs()).
  *  2. Reference degraded with zero-hit/canary-drift note
  *     (ZERO_HIT_DRIFT_RE against section.status.notes) → "degraded: <note>".
  *  3. Only deadline-cut/deferred notes → NO trigger (no time for a
  *     fallback resp. pure info-note pattern).
  *  4. Neither err nor section → no trigger (defensive).
 */
export function classifyFallback(
	outcome: { err?: unknown; section?: EngineSearchSection },
): FallbackTrigger {
	if (outcome.err !== undefined) {
		const reason =
			outcome.err instanceof CaptchaError ? "captcha" : `error: ${errorReason(outcome.err)}`;
		return { trigger: true, reason };
	}
	const section = outcome.section;
	if (section === undefined) return { trigger: false };
	if (section.results.length > 0 && section.status.level === "ok") {
		return { trigger: false };
	}
	for (const note of section.status.notes) {
		if (ZERO_HIT_DRIFT_RE.test(note)) {
			return { trigger: true, reason: `degraded: ${note}` };
		}
	}
	return { trigger: false };
}

// ---------------------------------------------------------------------------
// Fallback chain (follow-up after orchestrateEngines)
// ---------------------------------------------------------------------------

/** Status note of the fallback (on the new reference section). */
export function fallbackNote(from: EngineId, to: EngineId, reason: string): string {
	return `fallback: ${from} → ${to} (${reason})`;
}

/** What the chain run did per candidate (tests + diagnostics). */
export interface FallbackAttempt {
	id: EngineId;
	/**
	  *  - "promoted":  section with hits already present → promoted
	  *                 without a second run (new reference),
	  *  - "delivered": follow-up with ≥1 hit → new reference,
	  *  - "empty":     follow-up ran, 0 hits (health: failure),
	  *  - "failed":    follow-up threw (health: failure),
	  *  - "cooldown":  provider skipped in cooldown,
	  *  - "budget":    remaining budget ≤ 0 — further candidates drop out.
	 */
	outcome: "promoted" | "delivered" | "empty" | "failed" | "cooldown" | "budget";
}

/** Input of the fallback chain (search.ts wiring or tests). */
export interface FallbackChainInput {
		/** Active (configured, not cooldown-skipped) engines. */
	engines: EngineId[];
		/** Sections after orchestrateEngines() (reference threw: empty). */
	sections: Partial<Record<EngineId, EngineSearchSection>>;
		/** Previous reference (google, resp. first active engine). */
	reference: EngineId;
		/** Trigger reason (classifyFallback().reason). */
	reason: string;
		/** Provider record (buildProviders(); follow-up via runProvider()). */
	providers: Partial<Record<EngineId, SearchProvider>>;
		/** Health store (isAvailable gate + runProvider recording). */
	health: EngineHealthStore;
		/** Remaining budget of the search (gate before every follow-up). */
	remainingMs: () => number;
}

/** Result of the fallback chain. */
export interface FallbackChainResult {
		/** true = new provider took over (accepted). */
	accepted: boolean;
		/** New reference (on accepted ≠ input.reference). */
	reference: EngineId;
		/** Sections incl. follow-up sections (copy, original untouched). */
	sections: Partial<Record<EngineId, EngineSearchSection>>;
		/** Status notes ("fallback: <ref> → <new> (<Grund>)"; empty on !accepted). */
	notes: string[];
		/** Per candidate, what happened (order = chain run). */
	attempts: FallbackAttempt[];
}

/**
  * Fallback chain (plan-r6-r8.md part 1.3): sequential follow-up of the
  * FALLBACK_ORDER candidates (bing → duckduckgo) that (a) are not the
  * reference, (b) are configured/registered, (c) haven't run
  * successfully yet (section with hits → promote directly,
  * no second run) and (d) are isAvailable(). Before every follow-up:
  * budget gate (remainingMs() > 0). runProvider() healths every run;
  * first run with ≥1 hit becomes the new reference, the remaining
  * sections stay. All fail ⇒ accepted = false —
  * search.ts re-throws the reference error (previous behavior)
  * resp. keeps the degrade reference partial result.
 */
export async function runFallbackChain(
	input: FallbackChainInput,
): Promise<FallbackChainResult> {
	const sections: Partial<Record<EngineId, EngineSearchSection>> = { ...input.sections };
	const attempts: FallbackAttempt[] = [];
	const notes: string[] = [];
	let reference = input.reference;

	for (const id of FALLBACK_ORDER) {
		if (id === reference || !input.engines.includes(id)) continue;
		const provider = input.providers[id];
		if (provider === undefined) continue; // no runner registered

			// (a) promote-if-successful: section with hits already there.
		const existing = sections[id];
		if (existing !== undefined && existing.results.length > 0) {
			reference = id;
			attempts.push({ id, outcome: "promoted" });
			break;
		}
			// (b) Cooldown gate.
		if (!input.health.isAvailable(id)) {
			attempts.push({ id, outcome: "cooldown" });
			continue;
		}
			// (c) Budget gate: no remaining budget → end the chain.
		if (input.remainingMs() <= 0) {
			attempts.push({ id, outcome: "budget" });
			break;
		}
			// (d) Follow-up (runProvider healths the run).
		try {
			const outcome = await runProvider(provider, input.health);
			sections[id] = sectionFromOutcome(outcome);
			if (outcome.results.length > 0) {
				reference = id;
				attempts.push({ id, outcome: "delivered" });
				break;
			}
			attempts.push({ id, outcome: "empty" });
		} catch {
			attempts.push({ id, outcome: "failed" });
		}
	}

	const accepted = reference !== input.reference;
	if (accepted) notes.push(fallbackNote(input.reference, reference, input.reason));
	return { accepted, reference, sections, notes, attempts };
}