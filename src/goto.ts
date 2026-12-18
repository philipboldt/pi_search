/**
 * Goto-/Treffer-Mapping-Fachwissen (V3, plan-refactor-v2.md S3):
 * das Q1-Mapping (mapParsedResults), der Q2-Phase-1-Scope
 * (phase1CandidateHrefs), die Konstanten (NUM_RESULTS_MAX,
 * GOTO_PHASE1_CAP_MS) und die Goto-Phase-1-Scope-Orchestrierung
 * (resolveGotoPhase) — eigenständige Logik, kein Orchestrierungs-Flow.
 *
 * Bewusst browser-/playwright-frei: resolveGotoPhase bekommt sein
 * Input als schmales Interface (Hrefs, Budget, Cap, optionales Signal)
 * statt des ganzen SearchRun — tracker.start/end, deadline.notePhase
 * und step() bleiben in search.ts (das bleibt der Ort, wo Phasen-
 * Timings und Abbruchmeldung verdrahtet werden). Fetches laufen in
 * resolveGotoTargets() (resolveGoto.ts), nicht in der Scope-Logik —
 * der Scope-Split ist damit ohne Netz unit-testbar.
 *
 * Kompat: search.ts re-exportiert mapParsedResults /
 * phase1CandidateHrefs / NUM_RESULTS_MAX / GOTO_PHASE1_CAP_MS weiter
 * (test/search-quality.test.ts + test/q2-deferred-honesty.test.ts
 * importieren von dort; Auflösung: S4, plan-refactor-v2.md).
 */
import { resolveGotoTargets, type PendingGoto } from "./resolveGoto.js";
import { abortedGotoPending } from "./deferred.js";
import { applyDomainDedupe } from "./dedupe.js";
import type { ParsedSerp, SearchResult } from "./types.js";

/** Obere Schranke von options.numResults (Q1: Cap 10→20) — exportiert
 * für die Konstanten-Tests (test/search-quality.test.ts). */
export const NUM_RESULTS_MAX = 20;

/**
 * Cap der Goto-Phase 1 (L4): min. GOTO_PHASE1_CAP_MS oder Rest-Budget
 * (der innere Gesamt-Cap sitzt in resolveGotoTargets selbst).
 * Exportiert für die Konstanten-Tests (Q2: 3_000→5_000).
 */
export const GOTO_PHASE1_CAP_MS = 5_000;

/**
 * Phase-1-Scope (Q2): die ersten numResults unique /goto-Hrefs in
 * SERP-Reihenfolge (Dedupe, Slice) — der Rest wandert direkt in den
 * Deferred-Job (abortedGotoPending-Semantik). Exportiert für Tests.
 */
export function phase1CandidateHrefs(
	gotoHrefs: string[],
	numResults: number,
): string[] {
	return [...new Set(gotoHrefs)].slice(0, numResults);
}

/** Ergebnis der Goto-Phase 1 (node-seitige /goto-Auflösung). */
export interface GotoResolution {
	/** Alle in den Treffern gefundenen /goto-Hrefs (Duplikate möglich). */
	hrefs: string[];
	/** Phase-1-Auflösungen: gotoHref -> Ziel-URL. */
	map: Map<string, string>;
	/** Roh-Ergebnis inkl. deferred-pending-Liste. */
	resolved: { map: Map<string, string>; pending: PendingGoto[] };
}

/** Input der Goto-Phase-1-Scope-Orchestrierung (resolveGotoPhase). */
export interface ResolveGotoPhaseInput {
	/** Alle in den Treffern gefundenen /goto-Hrefs (Duplikate möglich). */
	gotoHrefs: string[];
	/** Phase-1-Scope: blocking nur die ersten numResults unique Hrefs. */
	numResults: number;
	/** Rest-Budget der Deadline in ms (vor dem Goto-Phase-Start). */
	budgetMs: number;
	/** Phase-1-Cap in ms (search.ts: GOTO_PHASE1_CAP_MS). */
	capMs: number;
	/** Such-Signal (Esc, Pi-Tool-Abbruch) — wird per AbortSignal.any
	 * mit dem Phase-Cap-Signal verkettet. exactOptionalPropertyTypes:
	 * nur setzen, wenn defined. */
	signal?: AbortSignal;
}

/**
 * Goto-Phase 1 (node-seitige /goto-Auflösung, resolveGoto.ts, L6):
 * 302er werden gefangen, alles andere wandert non-blocking in den
 * Deferred-Job.
 *
 * - Keine Hrefs: leeres Ergebnis.
 * - Budget vor Phase 1 aufgebraucht (budgetMs <= 0): gar nicht erst
 *   fragen — alle Tokens direkt als pending (abortedGotoPending,
 *   Fallback-Reifezeit) in den Deferred-Job.
 * - Phase-1-Scope (Q2): blocking nur die ersten numResults unique
 *   Hrefs; die übrigen unique Hrefs gehen ohne Ask direkt in den
 *   Deferred-Job (abortedGotoPending-Semantik).
 * - Cap (L4): min. capMs oder Rest-Budget, per AbortSignal.any() mit
 *   dem Such-Signal verkettet; abgebrochene Asks zählen in
 *   resolveGotoTargets() als pending.
 *
 * pending deckt beide Gruppen (Phase-1-held/aborted + Q2-Scope-Skips)
 * ab; die Note-Zählung rechnet über hrefs (alle Tokens).
 * Phase-Timings (tracker.start/end + notePhase) macht der Aufrufer
 * (search.ts) — hier läuft nur die reine Fachlogik.
 */
export async function resolveGotoPhase(
	input: ResolveGotoPhaseInput,
): Promise<GotoResolution> {
	const { gotoHrefs, numResults, budgetMs, capMs } = input;
	if (gotoHrefs.length === 0) {
		return { hrefs: gotoHrefs, map: new Map(), resolved: { map: new Map(), pending: [] } };
	}
	if (budgetMs <= 0) {
		return {
			hrefs: gotoHrefs, map: new Map(),
			resolved: { map: new Map(), pending: abortedGotoPending(gotoHrefs) },
		};
	}
	// Q2: Phase-1-Scope = Top-N unique Hrefs; Rest direkt deferred.
	const uniqueHrefs = [...new Set(gotoHrefs)];
	const phase1Answered = phase1CandidateHrefs(uniqueHrefs, numResults);
	const deferredHrefs = uniqueHrefs.slice(phase1Answered.length);
	const capSignal = AbortSignal.timeout(Math.max(1, Math.min(capMs, budgetMs)));
	const gotoSignal = input.signal
		? AbortSignal.any([input.signal, capSignal])
		: capSignal;
	// Phase-1-Scope: resolveGotoTargets() fragt nur die Top-N-Hrefs;
	// Rest-Tokens direkt in den Deferred-Job (Fallback-Reifezeit).
	const asked = phase1Answered.length > 0
		? await resolveGotoTargets(phase1Answered, gotoSignal)
		: { map: new Map<string, string>(), pending: [] as PendingGoto[] };
	return {
		hrefs: gotoHrefs,
		map: asked.map,
		resolved: {
			map: asked.map,
			pending: [...asked.pending, ...abortedGotoPending(deferredHrefs)],
		},
	};
}

/**
 * Treffer-Mapping: RawResult[] (Parser) → SearchResult[] (Positionen,
 * Domain-Dedupe, numResults-Cap). Eigene exportierte Funktion (Q1),
 * damit das Mapping ohne Browser unit-testbar ist
 * (test/search-quality.test.ts).
 *
 * - Goto-Ziele aus gotoMap (Phase 1) werden eingezogen (resolvedVia "goto").
 * - Domain-Dedupe (src/dedupe.ts): pro Domain max. 2 Treffer, Rest
 *   rutscht nach hinten — läuft VOR dem Slice, damit Duplicates keine
 *   Slots fressen (Reihenfolge der besten Treffer bleibt stabil).
 * - URL-lose Rettungen (resolvedVia "title", url: "") behalten ihre
 *   Position; SearchResult.url darf "" sein.
 */
export function mapParsedResults(
	rawResults: ParsedSerp["results"],
	numResults: number,
	gotoMap: Map<string, string>,
): SearchResult[] {
	const mapped = rawResults.map((r) => {
		const target = r.gotoHref ? gotoMap.get(r.gotoHref) : undefined;
		const resolvedVia = target ? ("goto" as const) : r.resolvedVia;
		return {
			title: r.title,
			url: target ?? r.url,
			snippet: r.snippet,
			// exactOptionalPropertyTypes: resolvedVia/gotoHref nur mitschreiben,
			// wenn gesetzt; der Deferred-Job findet die Zuordnung über gotoHref.
			...(resolvedVia !== undefined ? { resolvedVia } : {}),
			...(r.gotoHref ? { gotoHref: r.gotoHref } : {}),
		};
	});
	return applyDomainDedupe(mapped)
		.slice(0, numResults)
		.map((r, i) => ({ ...r, position: i + 1 }));
}