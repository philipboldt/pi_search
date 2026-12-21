import { CaptchaError } from "./errors.js";
import {
	referenceEngine, sectionFromOutcome,
	type EngineRunOutcome, type EngineRunner,
} from "./engines.js";
import { engineHealthSkipNote, type EngineHealthStore } from "./health.js";
import type { EngineId, EngineSearchSection } from "./types.js";

/**
 * SearchProvider-Interface + Fallback-Plan (R8, plan-r6-r8.md Teil 1.1/1.3).
 *
 * Schicht ÜBER engines.ts: engines.ts bleibt die Merge-Regel der
 * PARALLELEN Sektionen (Promise.allSettled, Referenz-Zuordnung,
 * Degrade-Notes); provider.ts wird die Schicht darüber — Provider-
 * Auswahl (Cooldown-Health), Fallback-Trigger-Klassifikation und die
 * Fallback-Kette. Die bestehenden Runner (googleEngineRun/
 * ddgEngineRun/bingEngineRun in search.ts) bleiben unverändert;
 * search.ts verpackt sie als SearchProvider[] (Gewichte
 * PROVIDER_WEIGHTS, webaio-Muster) und orchestrateEngines() bekommt
 * weiterhin Runner (aus den Providern abgeleitet, per runProvider()
 * health-verpackt — der Fallback-Nachlauf nutzt denselben Wrapper).
 *
 * Alle Bausteine sind browser-/playwright-frei und damit unit-testbar
 * (test/provider.test.ts, Stub-Runner + Fake-Clock):
 *
 *  1. buildProviders(): Runner-Record → SearchProvider-Record.
 *  2. planProviders(): Cooldown-Skips vor orchestrateEngines() —
 *     ProviderPlan { active, providers, skipped (mit Note-Text),
 *     reference }. Alle Engines im Cooldown → die Referenz wird
 *     ERZWUNGEN gefahren (Stillstand schlägt erzwungene Fahrt nicht).
 *  3. runProvider(): Runner-Aufruf mit Health-Recording — Wurf ODER
 *     Teilergebnis mit 0 Treffern/Selector-Drift (outcomeFailureReason)
 *     zählt als Failure; reine Deferred-Notes nicht (Q2-Semantik).
 *  4. classifyFallback(): Fallback-Trigger aus dem Referenz-Resultat —
 *     CaptchaError → "captcha", sonstiger Wurf → "error: <msg>",
 *     degraded-Sektion mit Zero-Hit-/Drift-Note → "degraded: <note>".
 *     Nur Deadline-Cut-/Deferred-Notes → KEIN Trigger.
 *  5. runFallbackChain(): sequenzieller Nachlauf der Fallback-
 *     Reihenfolge (FALLBACK_ORDER: bing vor duckduckgo — stabilere
 *     Wall-Story) innerhalb des Rest-Budgets; promote-if-successful
 *     (eine Sektion mit Treffern wird ohne zweiten Lauf promote);
 *     erster Lauf mit ≥1 Treffer wird die neue Referenz.
 */

/** Ranking-/Provider-Gewichte je Engine (webaio-Muster; Consensus s4). */
export const PROVIDER_WEIGHTS: Record<EngineId, number> = {
	google: 10,
	bing: 3,
	duckduckgo: 2,
};

/**
 * Fallback-Reihenfolge (plan-r6-r8.md Teil 1.3): Bing VOR DuckDuckGo
 * (stabilere Wall-Story — DDG hat die Anomaly-Challenge, Bing den
 * Turnstile; im webaio-Betrieb war Bing der zuverlässigere Nachlauf).
 */
export const FALLBACK_ORDER: EngineId[] = ["bing", "duckduckgo"];

/** Ein Such-Provider: Engine-Id + Ranking-Gewicht + Runner-Contract. */
export interface SearchProvider {
	readonly id: EngineId;
	/** Ranking-Gewicht (PROVIDER_WEIGHTS; Consensus-Ranking s4). */
	readonly weight: number;
	/**
	 * Runner-Contract aus engines.ts (search.ts registriert ihn). Der
	 * Health-Recording-Wrapper liegt NICHT hier, sondern in
	 * runProvider() — so bleibt der Provider ein reiner Runner-Träger.
	 */
	readonly run: EngineRunner;
}

/**
 * Runner-Record → SearchProvider-Record (Gewichte aus
 * PROVIDER_WEIGHTS). Engines ohne registrierten Runner fehlen im
 * Record (orchestrateEngines wirft dann wie bisher „Kein Runner…").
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

/** Resultat der Provider-Planung (vor den Läufen). */
export interface ProviderPlan {
	/** Aktive Provider (nicht im Cooldown), in Engine-Reihenfolge. */
	active: EngineId[];
	/** Aktive Provider je Engine (Schlüssel = active). */
	providers: Partial<Record<EngineId, SearchProvider>>;
	/** Im Cooldown übersprungene Engines (+ Status-Note je Engine). */
	skipped: { id: EngineId; note: string }[];
	/** Referenz-Engine (referenceEngine()-Regel auf den AKTIVEN Engines). */
	reference: EngineId;
}

/**
 * Provider-Planung: Cooldown-Skips vor orchestrateEngines().
 *
 * - pro Engine: health.isAvailable() → aktiv, sonst skipped (+ Note
 *   „engine-health: <id> im Cooldown übersprungen"; search.ts hängt
 *   die Notes an die Referenz-Sektion),
 * - Referenz-Regel (referenceEngine) auf den AKTIVEN Engines: google
 *   im Cooldown ⇒ die nächste aktive Engine wird Referenz,
 * - ALLE Engines im Cooldown ⇒ die Referenz wird erzwungen aktiv
 *   (ihr Skip-Eintrag entfällt; die übrigen Skips bleiben als Notes).
 *
 * @param now injizierbare Uhr (Fake-Clock-Tests); Default: Store-Uhr.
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
		if (provider === undefined) continue; // kein Runner → orchestrateEngines meldet es
		if (health.isAvailable(id, now?.())) active.push(id);
		else skipped.push({ id, note: engineHealthSkipNote(id) });
	}
	if (active.length === 0 && engines.length > 0) {
		// Alle im Cooldown: Referenz erzwingen (Cooldown ist Empfehlung).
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
// Health-Recording: Runner-Aufruf + Failure-Semantik
// ---------------------------------------------------------------------------

/**
 * Zero-Hit-/Drift-/Filler-Note-Muster (Spiegel der Erzeuger: status.ts
 * buildRunNotes, ddgEngineRun/bingEngineRun, assembleResults):
 * „0 Treffer extrahiert…", „…Selector-Drift…" und (S2,
 * plan-bing-repair.md C) „Filler-SERP erkannt…" (bingDegradeNotes
 * search.ts — Bing füllt die b_algo-Slots bei intent-ambiguen Queries
 * pro Ladung mit fremden Titeln). Nutzt classifyFallback() UND
 * outcomeFailureReason() (eine Quelle).
 */
const ZERO_HIT_DRIFT_RE = /(?<!\d)0 Treffer|Selector-Drift|Filler-SERP/i;

/**
 * Failure-Grund eines fulfilten Outcomes (null = Success):
 *  - 0 Treffer ⇒ Failure („0 Treffer"),
 *  - Zero-Hit-/Selector-Drift-/Filler-Note ⇒ Failure (die Note selbst),
 *  - reine Deferred-Notes ⇒ KEIN Failure (Q2-Semantik).
 */
export function outcomeFailureReason(outcome: EngineRunOutcome): string | null {
	if (outcome.results.length === 0) return "0 Treffer";
	for (const note of outcome.notes) {
		if (ZERO_HIT_DRIFT_RE.test(note)) return note;
	}
	return null;
}

/** Wurf-Grund normalisieren (CaptchaError → "captcha", sonst Message). */
export function errorReason(err: unknown): string {
	if (err instanceof CaptchaError) return "captcha";
	if (err instanceof Error) return err.message;
	return String(err);
}

/**
 * Provider laufen lassen + Health recording: Wurf oder
 * outcomeFailureReason() ≠ null → recordFailure, sonst recordSuccess.
 * Der Wurf wird durchgereicht (Referenz-Ausfall wirft weiter).
 * search.ts verpackt damit JEDE Fahrt (Parallellauf UND
 * Fallback-Nachlauf) identisch.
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
// Fallback-Trigger-Klassifikation
// ---------------------------------------------------------------------------

/** Klassifikation des Referenz-Resultats (Fallback-Trigger, Teil 1.3). */
export type FallbackTrigger =
	| { trigger: false }
	/** Trigger: <reason> z. B. "captcha", "error: <msg>", "degraded: <note>". */
	| { trigger: true; reason: string };

/**
 * Referenz-Resultat → Fallback-Trigger.
 *
 *  1. Referenz wirft (err gesetzt): CaptchaError → reason "captcha",
 *     sonstiger Wurf → "error: <msg>" — immer Trigger (der Budget-
 *     Gate läuft separat in runFallbackChain via remainingMs()).
 *  2. Referenz degraded mit Zero-Hit-/Canary-Drift-Note
 *     (ZERO_HIT_DRIFT_RE gegen section.status.notes) → "degraded: <note>".
 *  3. Nur Deadline-Cut-/Deferred-Notes → KEIN Trigger (keine Zeit für
 *     Fallback bzw. reines Info-Note-Muster).
 *  4. Neither err noch section → kein Trigger (Defensive).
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
// Fallback-Kette (Nachlauf nach orchestrateEngines)
// ---------------------------------------------------------------------------

/** Status-Note des Fallbacks (an der neuen Referenz-Sektion). */
export function fallbackNote(from: EngineId, to: EngineId, reason: string): string {
	return `fallback: ${from} → ${to} (${reason})`;
}

/** Was der Chain-Lauf je Kandidat unternommen hat (Tests + Diagnostik). */
export interface FallbackAttempt {
	id: EngineId;
	/**
	 *  - "promoted":  Sektion mit Treffern schon vorhanden → ohne
	 *                 zweiten Lauf promoted (neue Referenz),
	 *  - "delivered": Nachlauf mit ≥1 Treffer → neue Referenz,
	 *  - "empty":     Nachlauf gelaufen, 0 Treffer (Health: Failure),
	 *  - "failed":    Nachlauf geworfen (Health: Failure),
	 *  - "cooldown":  Provider im Cooldown übersprungen,
	 *  - "budget":    Rest-Budget ≤ 0 — weitere Kandidaten entfallen.
	 */
	outcome: "promoted" | "delivered" | "empty" | "failed" | "cooldown" | "budget";
}

/** Input der Fallback-Kette (search.ts-Verdrahtung oder Tests). */
export interface FallbackChainInput {
	/** Aktive (konfigurierte, nicht cooldown-geskippte) Engines. */
	engines: EngineId[];
	/** Sektionen nach orchestrateEngines() (Referenz wirft: leer). */
	sections: Partial<Record<EngineId, EngineSearchSection>>;
	/** Bisherige Referenz (google, bzw. erste aktive Engine). */
	reference: EngineId;
	/** Trigger-Grund (classifyFallback().reason). */
	reason: string;
	/** Provider-Record (buildProviders(); Nachlauf via runProvider()). */
	providers: Partial<Record<EngineId, SearchProvider>>;
	/** Health-Store (isAvailable-Gate + runProvider-Recording). */
	health: EngineHealthStore;
	/** Rest-Budget der Suche (Gate vor jedem Nachlauf). */
	remainingMs: () => number;
}

/** Resultat der Fallback-Kette. */
export interface FallbackChainResult {
	/** true = neuer Provider übernommen (accepted). */
	accepted: boolean;
	/** Neue Referenz (bei accepted ≠ input.reference). */
	reference: EngineId;
	/** Sektionen inkl. Nachlauf-Sektionen (Kopie, Original unberührt). */
	sections: Partial<Record<EngineId, EngineSearchSection>>;
	/** Status-Notes ("fallback: <ref> → <new> (<Grund>)"; leer bei !accepted). */
	notes: string[];
	/** Je Kandidat, was passiert ist (Reihenfolge = Chain-Lauf). */
	attempts: FallbackAttempt[];
}

/**
 * Fallback-Kette (plan-r6-r8.md Teil 1.3): sequenzieller Nachlauf der
 * FALLBACK_ORDER-Kandidaten (bing → duckduckgo), die (a) nicht die
 * Referenz sind, (b) konfiguriert/registriert sind, (c) nicht schon
 * erfolgreich gelaufen sind (Sektion mit Treffern → direkt promote,
 * kein zweiter Lauf) und (d) isAvailable() sind. Vor jedem Nachlauf:
 * Budget-Gate (remainingMs() > 0). runProvider() healtht jeden Lauf;
 * erster Lauf mit ≥1 Treffer wird die neue Referenz, die übrigen
 * Sektionen bleiben erhalten. Fallen alle aus ⇒ accepted = false —
 * search.ts wirft den Referenz-Fehler erneut (bisheriges Verhalten)
 * bzw. behält das degrade-Referenz-Teilergebnis.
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
		if (provider === undefined) continue; // kein Runner registriert

		// (a) promote-if-successful: Sektion mit Treffern schon da.
		const existing = sections[id];
		if (existing !== undefined && existing.results.length > 0) {
			reference = id;
			attempts.push({ id, outcome: "promoted" });
			break;
		}
		// (b) Cooldown-Gate.
		if (!input.health.isAvailable(id)) {
			attempts.push({ id, outcome: "cooldown" });
			continue;
		}
		// (c) Budget-Gate: kein Rest-Budget → Kette beenden.
		if (input.remainingMs() <= 0) {
			attempts.push({ id, outcome: "budget" });
			break;
		}
		// (d) Nachlauf (runProvider healtht den Lauf).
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