import { searchLog } from "./log.js";
import {
	newPage, warmUpProfile, scheduleIdleClose,
	getBrowserContext, brokerWasCold, profileHasHistory, handleConsentPage,
} from "./browser.js";
import { saveDiagnostics } from "./diagnostics.js";
import { extractSerpFromDom } from "./parser.js";
import { throttleSearch } from "./rateLimit.js";
import { GoogleSearchError } from "./errors.js";
import {
	saveSnapshot, loadCachedResponse, cacheHitResponse, DEFAULT_CACHE_TTL_MS,
} from "./persist.js";
import { startDeferredResolution } from "./deferred.js";
import { createDeadline, type DeadlineController } from "./deadline.js";
import { PhaseTracker } from "./phases.js";
import { makeStep } from "./runtime.js";
import { assertNoCaptchaPage, buildSearchUrl, goToResultsPage, type SearchFilters } from "./navigate.js";
import {
	clampPages, runPaginationPages, PAGE_EXTRACT_BUDGET_MS,
} from "./pagination.js";
import {
	SERP_READY_CAP_MS, scrollUntilResultsStabilize, waitForSerpReadiness,
} from "./serp.js";
import { duckDuckGoSearch } from "./duckduckgo.js";
import {
	bingSearch, BING_RETRY_MIN_REMAINING_MS,
	type BingSearchResponse, type BingQsNsRetry,
} from "./bing.js";
import { serpRelevance } from "./serp-quality.js";
import {
	resolveGotoPhase, mapParsedResults,
	NUM_RESULTS_MAX, GOTO_PHASE1_CAP_MS, type GotoResolution,
} from "./goto.js";
import {
	parseEngines, orchestrateEngines,
	type EngineRunOutcome, type EngineRunner,
} from "./engines.js";
import { createEngineHealthStore } from "./health.js";
import { rankConsensus } from "./consensus.js";
import {
	buildProviders, planProviders, runProvider,
	classifyFallback, runFallbackChain,
} from "./provider.js";
import {
	classifyStatus as classifyStatusLevel,
	buildRunNotes,
} from "./status.js";
import type { Page } from "playwright";
import type {
	EngineId, EngineSearchSection, SearchOptions, SearchResponse, SearchResult, ParsedSerp,
} from "./types.js";

/** Default-Gesamtbudget einer Einzel-Suche (L4, Hard Deadline). */
const DEFAULT_DEADLINE_MS = 15_000;
/** Natürliches Cap für waitForSelector("#search, #rso") (L4: wird gecappt). */
const SERP_SELECTOR_CAP_MS = 20_000;
/** Wartezeit zwischen Extraktions-Versuchen bei leerem Parse (L2/L4). */
const EXTRACT_RETRY_MS = 2_500;

/**
 * S4/V4: KEINE Kompat-Re-Exports mehr hier — Lifecycle
 * (registerShutdownHooks/waitForDeferredResolutions/getDeferredStats)
 * lebt in src/lifecycle.ts, die Q2-Status-Re-Exports
 * (GOTO_DEFERRED_NOTE_RE, smoothCacheHitStatus/smoothCacheHitEngines,
 * Response-Form-classifyStatus → classifyStatusResponse) in
 * src/status.ts, das Goto-Mapping-Paket (mapParsedResults/
 * phase1CandidateHrefs/NUM_RESULTS_MAX/GOTO_PHASE1_CAP_MS/
 * GotoResolution) in src/goto.ts — alle Konsumanten waren im Repo und
 * wurden umgestellt (search.ts bleibt reiner Such-Orchestrator).
 */

/** Alles, was die einzelnen Such-Phasen gemeinsam brauchen (Durchreich-Objekt). */
interface SearchRun {
	query: string;
	numResults: number;
	hl: string;
	options: SearchOptions;
	/** Schritt melden + Abbruch prüfen (Pi-Tool-Abbruch via Esc). */
	step: (msg: string) => void;
	/** Hard Deadline (L4): Rest-Budget, Phase-Caps, cutPhase-Note. */
	deadline: DeadlineController;
	/** Latency-Profiling (L1): Phasen-Array für phaseTimings. */
	tracker: PhaseTracker;
	/** Such-Startzeitpunkt (Wall-Time-Basis, L1). */
	startedAt: number;
}

/**
 * Google-Websuche: liefert die besten Treffer als JSON-Struktur UND die
 * Zusammenfassung aus der Google-KI-Suche (AI Overview).
 *
 * Orchestrierungs-Flow (Phasen siehe unten, Details in den Fachmodulen):
 *   cache → connect → warmup → [Engine-Läufe parallel, D2] → snapshot
 *   (+ Deferred-Job, fire-and-forget).
 * Engine-Orchestrierung (D2, src/engines.ts): options.engines (Default
 * ["google"]) wird geparst; google + ddg + bing (plan-bing-ddg-ai.md,
 * Bing-Runner registriert in A3) laufen parallel via
 * Promise.allSettled (je eigener Page im selben Broker-Context). Google
 * bleibt Referenz-Engine (top-level results/aiSummary/status + Wurf bei
 * Ausfall); ohne google gilt die Referenz-Regel aus engines.ts
 * referenceEngine(): erstes Element der Engines-Liste. Nicht-Referenz-
 * Ausfall degradiert nur (Status-Note an der Referenz-Sektion).
 * Engine-Phasen (ddg-/bing-Präfix) landen im eigenen Sektions-Array; das
 * Top-Level-Timing-Array bleibt Google-dominiert (Rückwärtskompatibilität
 * der Reports). Deadline-Strategie:
 * EINE geteilte DeadlineController-Instanz (gemeinsames Absolut-Budget —
 * DDG bekommt das Rest-Budget, caps + notePhase), DDG-Tracker ist eigene.
 * Navigations-Strategie (Stealth-Modi, L3) in navigate.ts; Hard
 * Deadline (L4, options.deadlineMs, Default 15 s) in deadline.ts —
 * überschnittene Phase → TEILERGEBNIS mit Status-Note statt Wurf;
 * Latency-Profiling (L1) in phases.ts (phaseTimings/wallTimeMs am
 * Response-Objekt, Messbasis für tools/bench-latency.ts).
 * Kein globaler Lock (S6): jede Suche bekommt eine eigene Page im (warmen)
 * Broker-Context – 18 parallele Suchen = 18 Pages. Den Aufbau (connect/
 * launch) schützt der Connect-Singleton in browser.ts; den Throttle
 * übernimmt der Runner per Stagger. Der Suchlauf hält bewusst keine
 * seiteneits globalen Zustände – alle Lauf-Zustände sind lokale Variablen.
 */
export async function googleSearch(
	query: string,
	options: SearchOptions = {},
): Promise<SearchResponse> {
	const trimmed = query.trim();
	if (!trimmed) throw new GoogleSearchError("Query darf nicht leer sein.");

	const numResults = Math.min(Math.max(options.numResults ?? 10, 1), NUM_RESULTS_MAX);
	const hl = options.language ?? "de";
	/** Schritt melden + Abbruch prüfen (S5/V5: step-Factory aus runtime.ts). */
	const step = makeStep({ onProgress: options.onProgress, signal: options.signal });

	const startedAt = Date.now();
	const tracker = new PhaseTracker();

	// Cache: frische gespeicherte Response direkt ausliefern (24 h TTL
	// Default, 0 = immer frisch; Deep-Links trägt upgradeSnapshot() schon
	// im JSON mit). Antwort-Pfad (Slice + Glättung + "cache"-Phase):
	// persist.cacheHitResponse() (S2/V2).
	const cached = await loadCachedResponse(trimmed, options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS);
	if (cached) {
		step("Aus dem Cache…");
		return cacheHitResponse(cached, numResults, Date.now() - startedAt, tracker);
	}

	const run: SearchRun = {
		query: trimmed, numResults, hl, options, step,
		deadline: createDeadline(options.deadlineMs ?? DEFAULT_DEADLINE_MS),
		tracker,
		startedAt,
	};

	// Engines-Option parsen (D2): Default ["google"]; Duplikate/Unbekanntes
	// gefiltert; leer nach Filter → Fallback google + Status-Note.
	// (bing ist seit A1 gültig und seit A3 als Runner registriert.)
	const enginesParsed = parseEngines(options.engines);

	// Browser-Infrastruktur (connect/warmup) läuft EINMAL vor den Engine-
	// Läufen — sie gehören zum Top-Level- (Google-)Timing-Array, nicht in
	// eine Engine-Sektion.
	await connectPhase(run);
	await warmupPhase(run);

	// Engine-Läufe (D2): Runner hier registrieren, Merge-Regeln liegen in
	// engines.ts (testbar mit Stub-Runnern). Slots (Objekt-Halter statt
	// `let`, TS-Narrowing über Closures): der Snapshot braucht das
	// Google-HTML + goto-Pending (bzw. das HTML der Referenz-Engine, wenn
	// google nicht lief — ddgSlot/bingSlot seit D2/A3).
	const googleSlot: { current: GoogleEngineRun | null } = { current: null };
	const ddgSlot: { html: string | null } = { html: null };
	const bingSlot: { html: string | null } = { html: null };
	const runners: Partial<Record<EngineId, EngineRunner>> = {};
	if (enginesParsed.engines.includes("google")) {
		runners.google = async (): Promise<EngineRunOutcome> => {
			googleSlot.current = await googleEngineRun(run);
			return googleSlot.current;
		};
	}
	if (enginesParsed.engines.includes("duckduckgo")) {
		runners.duckduckgo = async (): Promise<EngineRunOutcome> => {
			const outcome = await ddgEngineRun(run);
			ddgSlot.html = outcome.html;
			return outcome;
		};
	}
	if (enginesParsed.engines.includes("bing")) {
		runners.bing = async (): Promise<EngineRunOutcome> => {
			const outcome = await bingEngineRun(run);
			bingSlot.html = outcome.html;
			return outcome;
		};
	}

	// R8 (plan-r6-r8.md Teil 1): SearchProvider-Schicht über engines.ts —
	// Gewichte, Engine-Health-Cooldowns (.cache/engine-health.json) und
	// der Fallback-Auto-Switch. planProviders() skippt Provider im
	// Cooldown VOR orchestrateEngines(); orchestrateEngines() bekommt
	// weiterhin Runner — per runProvider() health-verpackt (der
	// Fallback-Nachlauf nutzt denselben Wrapper, damit jede Fahrt
	// identisch recordingt).
	const health = createEngineHealthStore();
	const providers = buildProviders(enginesParsed.engines, runners);
	const plan = planProviders(enginesParsed.engines, providers, health);
	const orchestrateRunners: Partial<Record<EngineId, EngineRunner>> = {};
	for (const id of plan.active) {
		const provider = plan.providers[id];
		if (provider !== undefined) {
			orchestrateRunners[id] = () => runProvider(provider, health);
		}
	}

	let sections: Partial<Record<EngineId, EngineSearchSection>>;
	let reference: EngineId;
	/** Referenz-Wurf (google wall/captcha/0 Treffer) — Trigger-Input. */
	let refError: Error | null = null;
	try {
		const orch = await orchestrateEngines(plan.active, orchestrateRunners);
		sections = orch.sections;
		reference = orch.reference;
	} catch (err) {
		// orchestrateEngines wirft NUR bei Referenz-Ausfall — R8a: nicht
		// sofort weiterwerfen, sondern den Fallback-Trigger klassifizieren
		// (fallback: false ⇒ harter Wurf-Pfad wie bisher).
		refError = err instanceof Error ? err : new Error(String(err));
		sections = {};
		reference = plan.reference;
	}

	// R8a: Fallback-Auto-Switch (plan-r6-r8.md Teil 1.3): Trigger →
	// FALLBACK_ORDER (bing → duckduckgo) innerhalb des Rest-Budgets;
	// promote-if-successful; erster Nachlauf mit ≥1 Treffer wird neue
	// Referenz. Default: true, wenn google konfiguriert ist (fallback:
	// false = bisheriger harter Wurf-Pfad für Vergleichsläufe).
	const fallbackEnabled = options.fallback ?? enginesParsed.engines.includes("google");
	let fallbackNotes: string[] = [];
	const trigger = classifyFallback(
		refError !== null
			? { err: refError }
			: (() => {
				const section = sections[reference];
				return section === undefined ? {} : { section };
			})(),
	);
	if (trigger.trigger && fallbackEnabled) {
		const chain = await runFallbackChain({
			engines: plan.active,
			sections,
			reference,
			reason: trigger.reason,
			providers,
			health,
			remainingMs: () => run.deadline.remainingMs(),
		});
		if (chain.accepted) {
			sections = chain.sections;
			reference = chain.reference;
			fallbackNotes = chain.notes;
		} else if (refError !== null) {
			// Alle Fallbacks ausgefallen → bisheriges Wurf-Verhalten.
			throw refError;
		}
	}

	// Cooldown-Skip-Notes + Fallback-Note an der Referenz-Sektion
	// (Reihenfolge = Laufreihenfolge: Cooldown-Skips liefen vor dem
	// Orchestrieren, der Fallback danach). Level neu klassifizieren
	// (classifyStatus: echte Teilausfall-Notes → degraded).
	const refSection = sections[reference];
	if (refSection !== undefined) {
		const skipNotes = plan.skipped.map((s) => s.note);
		if (skipNotes.length > 0 || fallbackNotes.length > 0) {
			refSection.status.notes.push(...skipNotes, ...fallbackNotes);
			refSection.status.level = classifyStatusLevel(refSection.status.notes);
		}
	}

	// engines-Option-Fallback-Note (D2): nur als Teilausfall-Note sichtbar,
	// wenn google die Referenz füllt (bei ddg-only greift der Filter
	// praktisch nie — "duckduckgo" ist gültig).
	if (enginesParsed.fallbackNote !== undefined && reference === "google") {
		const section = sections.google;
		if (section) {
			section.status.notes.push(enginesParsed.fallbackNote);
			// Q2: Level neu klassifizieren (Fallback-Note ist ein echter
			// Teilausfall-Hinweis → degraded; reine deferred-Notes allein
			// würden den Level nicht mehr kippen).
			section.status.level = classifyStatusLevel(section.status.notes);
		}
	}

	// Top-Level-Zuordnung (D2): die Referenz-Sektion füllt
	// results/aiSummary/status; Google füllt top-level (aiSummary da),
	// ddg-only → DDG füllt top-level (aiSummary null). Quelle bleibt
	// "google" (Tool-Identität, nicht Engine-Identität).
	// (reference wirft nie: ein Referenz-Ausfall wurde oben entweder
	// durch den Fallback promoted oder per throw refError weiter-
	// gegeben → Sektion steht.)
	const response: SearchResponse = {
		query: run.query,
		results: refSection?.results ?? [],
		aiSummary: reference === "google" ? (refSection?.aiSummary ?? null) : null,
		searchedAt: new Date().toISOString(),
		source: "google",
		status: refSection?.status ?? { level: "degraded", notes: [] },
		engines: sections,
	};

	// R8b Consensus-Ranking (plan-r6-r8.md Teil 1.4): options.ranking ===
	// "consensus" → top-level results = über alle Engine-Sektionen gemergte
	// Liste (src/consensus.ts rankConsensus: URL-Dedupe per canonicalUrl,
	// Score = Gewichtssumme + Consensus-Bonus, Domain-Cap als Reorder-Pass,
	// foundIn je Treffer). Default "reference" (Rückwärtskompatibilität).
	// Vor saveSnapshot(), damit der Cache-Snapshot das gerankte Ergebnis
	// trägt; die Per-Engine-Sektionen bleiben unverändert.
	if (run.options.ranking === "consensus") {
		response.results = rankConsensus(sections, numResults).map((r, i) => ({
			position: i + 1,
			title: r.title,
			url: r.url,
			snippet: r.snippet,
			foundIn: r.foundIn,
		}));
		response.ranking = "consensus";
	}

	// Phase "snapshot" (D2): Snapshot + Cache-JSON speichern (darf nie
	// kippen; der jsonPath wandert in den Deferred-Job — upgradeSnapshot()
	// schreibt die Deep-Links später in genau dieses JSON; DDG-/Bing-URLs
	// sind schon Klartext, brauchen KEIN goto-Upgrade). HTML-Quelle
	// referenz-first (A3, konsistent zur Referenz-Regel: die Referenz
	// füllt top-level): sections[reference] liefert das html; fällt die
	// Referenz aus (oder liefert kein html), greift der Fallback google
	// > duckduckgo > bing. Deferred-Job (S6): gehaltene /goto-Tokens
	// non-blocking reifen lassen (fire-and-forget). Wall-Time +
	// Phasen-Breakdown (L1) werden erst HIER angehängt, damit
	// saveSnapshot() sie nicht schon ins Cache-JSON schreibt.
	run.tracker.start();
	const slotHtml = (id: EngineId): string | null =>
		id === "google"
			? (googleSlot.current?.html ?? null)
			: id === "duckduckgo"
				? ddgSlot.html
				: bingSlot.html;
	const snapshotHtml =
		slotHtml(reference) ??
		slotHtml("google") ??
		slotHtml("duckduckgo") ??
		slotHtml("bing") ??
		"";
	const saved = await saveSnapshot(run.query, snapshotHtml, response);
	run.tracker.end("snapshot");

	const googleRun = googleSlot.current;
	if (googleRun !== null && googleRun.goto.resolved.pending.length > 0) {
		startDeferredResolution(
			googleRun.goto.resolved.pending, saved, googleRun.goto.map,
			run.options.signal,
		);
	}

	response.wallTimeMs = Date.now() - run.startedAt;
	response.phaseTimings = run.tracker.timings;
	return response;
}

/** Google-Runner-Ergebnis (D2): Outcome + Snapshot-/Deferred-Zutaten. */
interface GoogleEngineRun extends EngineRunOutcome {
	/** Roh-HTML der SERP-Seite (für saveSnapshot). */
	html: string;
	/** Goto-Auflösung (Deferred-Job braucht pending-Liste + href→Ziel-Map). */
	goto: GotoResolution;
}

/**
 * Google-Engine-Lauf (D2): der bisherige googleSearch()-Flow ab
 * "Browser öffnen" — eigene Page, navigate → serp → extract → goto →
 * assemble. Diagnostik bei Wurf bleibt wie bisher (saveDiagnostics);
 * Phase-Timings landen im TOP-LEVEL-Tracker (run.tracker), die
 * Sektion phaseTimings ist dasselbe Live-Array.
 */
async function googleEngineRun(run: SearchRun): Promise<GoogleEngineRun> {
	run.step("Browser öffnen…");
	const page = await newPage();
	try {
		await navigatePhase(run, page);
		await serpPhase(run, page);
		const parsed = await extractPhase(run, page);
		// R6-Pagination (plan-r6-r8.md Teil 2): options.pages > 1 →
		// weitere SERP-Seiten per ?start=10/20 (Stride 10) auf
		// DERSelben Page; Budget-Regel, URL-Dedupe und Page-2+-Degrade
		// liegen in src/pagination.ts (src/paginatePhase).
		const paginated = await paginatePhase(run, page, parsed);
		const goto = await gotoPhase(run, paginated.parsed);
		// Kombi-Extraktion (L5): die KI-Zusammenfassung kam schon im
		// selben page.evaluate wie die Treffer (Phase "ai" entfällt).
		// R6: Pagination-Notes (Page-2+-Degrade/Budget-Skip) wandern
		// vor die buildRunNotes (Reihenfolge = Laufreihenfolge).
		const assembled = await assembleResults(
			run, page, paginated.parsed, goto, paginated.notes,
		);
		return {
			results: assembled.results,
			aiSummary: parsed.aiSummary,
			// Q2: Notes → Level passiert in orchestrateEngines() (dort wird
			// die Sektion gebaut; deferred-only-Notes degradieren nicht).
			notes: assembled.notes,
			phaseTimings: run.tracker.timings,
			wallTimeMs: Date.now() - run.startedAt,
			html: await page.content(),
			goto,
		};
	} catch (err) {
		await saveDiagnostics(page, err, run.query);
		throw err;
	} finally {
		await page.close().catch(() => {});
		scheduleIdleClose();
	}
}

/**
 * DDG-Engine-Lauf (D2): duckDuckGoSearch() mit GETEILTER Deadline
 * (Rest-Budget) und EIGENEM PhaseTracker (ddg-*-Phasen in der Sektion).
 * onProgress ungefiltert durch (Präfix "DuckDuckGo:" schon im Text).
 * Graceful-Degrade-Notes: canary drift, 0 Treffer, unauflösbare URLs.
 */
async function ddgEngineRun(run: SearchRun): Promise<EngineRunOutcome & { html: string }> {
	const tracker = new PhaseTracker();
	const res = await duckDuckGoSearch({
		query: run.query,
		numResults: run.numResults,
		deadline: run.deadline,
		tracker,
		// exactOptionalPropertyTypes: signal/onProgress nur mitschreiben,
		// wenn gesetzt (DuckDuckGoSearchOptions deklariert sie ohne |undefined).
		...(run.options.signal !== undefined ? { signal: run.options.signal } : {}),
		...(run.options.onProgress !== undefined ? { onProgress: run.options.onProgress } : {}),
	});

	const notes: string[] = [];
	if (res.canary === "drift") {
		notes.push(
			"duckduckgo: Selector-Drift oder Anomaly-Challenge (keine .result-Blöcke)",
		);
	} else if (res.results.length === 0) {
		notes.push("duckduckgo: 0 Treffer extrahiert");
	}
	if (res.stats.dropped > 0) {
		notes.push(`duckduckgo: ${res.stats.dropped} Treffer ohne auflösbare URL verworfen`);
	}

	return {
		// DdgResult → SearchResult: strukturell deckungsgleich (position
		// ist in duckDuckGoSearch() bereits fortlaufend ab 1 gemappt).
		results: res.results,
		notes,
		phaseTimings: tracker.timings,
		wallTimeMs: res.wallMs,
		html: res.html,
	};
}

/**
 * Degrade-Notes des Bing-Engine-Laufs (S2, plan-bing-repair.md B/C):
 * als reine Funktion extrahiert, damit der Filler-Guard offline testbar
 * ist (test/serp-quality.test.ts) — der Browser-Kernel bleibt bingSearch().
 *
 *  1. canary drift (Turnstile-Wall/Selector-Drift) ODER 0 Treffer
 *    (bisheriger Pfad, unverändert),
 *  2. NEU: Filler-Guard (src/serp-quality.ts) über die geparsten
 *    Top-Titel: ≤ 1/3 der Top-3-Titel trifft einen Query-Term →
 *    Note „bing: Filler-SERP erkannt (n/3 Top-Titel ohne Query-Bezug)".
 *    Der Wortlaut enthält das Regex-Anker „Filler-SERP" von
 *    ZERO_HIT_DRIFT_RE (provider.ts) — damit sehen classifyFallback()
 *    („degraded: <note>" → Fallback-Trigger) UND outcomeFailureReason()
 *    (→ Health-Store-Failure-Zählung, Threshold 2 → Cooldown) den Filler
 *    als Failure. Die Sektion wird über classifyStatus() (nicht-deferred
 *    Note) automatisch auf degraded gehoben — kein eigener Level-Pfad.
 *
 *  2b. NEU (s3, qs=ns-Retry): das dritte Argument `qsNsRetry` (von
 *    bingSearch()/runBingSerp()) steuert die Retry-Notizen — nur wenn
 *    der (ggf. zweite) Wurf weiterhin filler ist:
 *    - "attempted": Retry-Note VOR der Filler-Note (die Ratio stammt
 *      aus dem ZWEITEN Wurf); sauberer zweiter Wurf → keine Note,
 *      gute Treffer;
 *    - "skipped": Budget-Note + Filler-Note (Rest-Deadline unter
 *      BING_RETRY_MIN_REMAINING_MS, kein zweiter Wurf erlaubt).
 *    Beide Retry-Wortlaute tragen den Regex-Anker „Filler-SERP" von
 *    ZERO_HIT_DRIFT_RE (provider.ts) — dieselbe Failure-Semantik wie
 *    die Plain-Filler-Note. Bei canary=drift/0-Treffern nach dem Retry
 *    behalten Drift/0-Treffer den Vorrang (keine Retry-Note).
 *  3. dropped-Note unverändert (Zifferngrenze-Lookbehind in
 *    ZERO_HIT_DRIFT_RE deckt „10 Treffer … verworfen" ab).
 */
export function bingDegradeNotes(
	query: string,
	res: Pick<BingSearchResponse, "canary" | "results" | "stats">,
	qsNsRetry: BingQsNsRetry = "none",
): string[] {
	const notes: string[] = [];
	if (res.canary === "drift") {
		notes.push(
			"bing: Selector-Drift oder Turnstile-Wall (keine li.b_algo-Blöcke)",
		);
	} else if (res.results.length === 0) {
		notes.push("bing: 0 Treffer extrahiert");
	} else {
		// Filler-Guard: nur bei geparsten Treffern interessant (drift/0
		// Treffer sind schon gemeldet; < FILLER_MIN_TITLES Titel ist der
		// Guard ohnehin nicht urteilbar → serpRelevance judgeable: false).
		const rel = serpRelevance(query, res.results.map((r) => r.title));
		const filler = rel.judgeable && rel.hits * 3 <= rel.checked;
		// Retry-Notizen (s3): nur wenn der (ggf. zweite) Wurf weiterhin
		// filler ist — sauberer zweiter Wurf → keine Note (gute Treffer).
		// „skipped" ist per Konstruktion nur bei Filler gesetzt; die
		// filler-Abfrage absichert auch den attempted-Fall.
		if (filler) {
			if (qsNsRetry === "attempted") {
				notes.push("bing: Filler-SERP → Retry mit &qs=ns gefahren (max. 1 Wurf)");
			} else if (qsNsRetry === "skipped") {
				notes.push(
					`bing: Filler-SERP → qs=ns-Retry übersprungen (Restbudget < ${BING_RETRY_MIN_REMAINING_MS} ms)`,
				);
			}
			notes.push(
				`bing: Filler-SERP erkannt (${rel.checked - rel.hits}/${rel.checked} Top-Titel ohne Query-Bezug)`,
			);
		}
	}
	if (res.stats.dropped > 0) {
		notes.push(`bing: ${res.stats.dropped} Treffer ohne auflösbare URL verworfen`);
	}
	return notes;
}

/**
 * Bing-Engine-Lauf (A3): bingSearch() mit GETEILTER Deadline
 * (Rest-Budget) und EIGENEM PhaseTracker (bing-*-Phasen in der Sektion).
 * onProgress ungefiltert durch (Präfix "Bing:" schon im Text).
 * Graceful-Degrade-Notes: canary drift (Turnstile-Wall/Selector-Drift),
 * 0 Treffer, Filler-SERP (s2), unauflösbare URLs — Spiegel ddgEngineRun().
 */
async function bingEngineRun(run: SearchRun): Promise<EngineRunOutcome & { html: string }> {
	const tracker = new PhaseTracker();
	const res = await bingSearch({
		query: run.query,
		numResults: run.numResults,
		language: run.hl,
		// exactOptionalPropertyTypes: timeRange/signal/onProgress nur
		// mitschreiben, wenn gesetzt (BingSearchOptions deklariert sie
		// ohne |undefined).
		...(run.options.timeRange !== undefined ? { timeRange: run.options.timeRange } : {}),
		deadline: run.deadline,
		tracker,
		...(run.options.signal !== undefined ? { signal: run.options.signal } : {}),
		...(run.options.onProgress !== undefined ? { onProgress: run.options.onProgress } : {}),
	});

	const notes = bingDegradeNotes(run.query, res, res.qsNsRetry);

	return {
		// BingResult → SearchResult: strukturell deckungsgleich (position
		// ist in bingSearch() bereits fortlaufend ab 1 gemappt).
		results: res.results,
		notes,
		phaseTimings: tracker.timings,
		wallTimeMs: res.wallMs,
		html: res.html,
	};
}

/**
 * Phase "connect": Browser-Context verbinden + Rate-Limit nur bei
 * Cold-Start UND Frischprofil (S3/L9): throttleSearch() (8–25 s) läuft
 * nur ohne Historie-Cookies im Profil — warm = kein Throttle, den
 * Stagger übernimmt der Parallel-Runner (S7). Erst verbinden, dann
 * fragen: brokerWasCold()/profileHasHistory() antworten erst danach.
 */
async function connectPhase(run: SearchRun): Promise<void> {
	run.tracker.start();
	await getBrowserContext();
	if (brokerWasCold()) {
		const fresh = !(await profileHasHistory());
		if (fresh) {
			run.step("Rate-Limit…");
			searchLog("[rate-limit] Cold + Frischprofil (keine Historie-Cookies) – Throttle 8–25 s");
			await throttleSearch();
		} else {
			searchLog("[rate-limit] Cold-Start, aber Historie-Cookie im Profil – Throttle übersprungen");
		}
	}
	run.tracker.end("connect");
}

/**
 * Phase "warmup": Cold-Profil? Erst die Startseite „anfahren" (L2) —
 * warmer Broker bedeutet aufgewärmtes Profil (sonst 4–6 s Suche extra).
 */
async function warmupPhase(run: SearchRun): Promise<void> {
	if (!brokerWasCold()) return;
	run.step("Profil aufwarmsen…");
	run.tracker.start();
	await warmUpProfile();
	run.tracker.end("warmup");
}

/** Q3-Filter aus den SearchOptions destillieren (timeRange → tbs, gl →
 * Regions-Parameter); exactOptionalPropertyTypes: nur gesetzte Optionen. */
function searchFiltersOf(options: SearchOptions): SearchFilters {
	return {
		...(options.timeRange !== undefined ? { timeRange: options.timeRange } : {}),
		...(options.gl !== undefined ? { gl: options.gl } : {}),
	};
}

/** Phase "navigate": Ankunft auf der Ergebnis-Seite + Captcha-Frühprüfung. */
async function navigatePhase(run: SearchRun, page: Page): Promise<void> {
	run.step("Startseite laden & Query eintippen…");
	run.tracker.start();
	const filters = searchFiltersOf(run.options);
	await goToResultsPage(page, run.query, run.hl, run.options.stealth, filters);
	await assertNoCaptchaPage(page, filters);
	run.tracker.end("navigate");
}

/**
 * Phasen "serp-wait" + "scroll": Selector-Wait, Readiness-Poll und
 * Scroll-Fastpath für Lazy-Loading. Phase-Caps (L4) klemmen aufs
 * Rest-Budget; ein Selector-Timeout ist kein Fehler (Poll + Extraction
 * versuchen das SERP trotzdem).
 */
async function serpPhase(run: SearchRun, page: Page): Promise<void> {
	run.step("SERP-Readiness abwarten…");
	run.tracker.start();
	const serpSelectorCap = run.deadline.phaseCap(SERP_SELECTOR_CAP_MS);
	try {
		await page.waitForSelector("#search, #rso", { timeout: Math.max(1, serpSelectorCap) });
	} catch {
		// Deadline überschritten (oder langsam gerendertes SERP):
		// Readiness-Poll/Extraction geben dem SERP letzte Chance.
	}
	// Readiness-Poll (L2) statt Fix-Timeout: Early-Exit bei stabiler Trefferzahl.
	const readinessCap = run.deadline.phaseCap(SERP_READY_CAP_MS);
	if (readinessCap > 0) await waitForSerpReadiness(page, readinessCap);
	run.tracker.end("serp-wait", serpSelectorCap < SERP_SELECTOR_CAP_MS);
	run.deadline.notePhase("serp-wait");

	// Lazy-Loading (L2): max. SCROLL_MAX_ROUNDS Runden; ab
	// SCROLL_FAST_PATH_MIN_HITS Treffern genügt EINE stabile Runde.
	run.step("SERP scrollen (Fastpath)…");
	run.tracker.start();
	// Arrow-Wrapper statt unbundled `run.deadline.remainingMs` (this-Bindung).
	await scrollUntilResultsStabilize(page, () => run.deadline.remainingMs());
	run.tracker.end("scroll", run.deadline.remainingMs() <= 0);
	run.deadline.notePhase("scroll");
}

/**
 * Phase "extract": Kombi-Kernel (L5) — Treffer UND AI-Overview in einem
 * page.evaluate; Retry (mind. 3 Anläufe) bei leerem Parse. Das evaluate
 * läuft auch bei überschrittener Deadline WENDESTENS einmal (L4:
 * Teilergebnis schlägt Wurf); nur die Retry-Wartezeiten klemmen aufs
 * Rest-Budget.
 */
async function extractPhase(run: SearchRun, page: Page): Promise<ParsedSerp> {
	run.step("Treffer extrahieren…");
	run.tracker.start();
	let parsed = await page.evaluate(extractSerpFromDom);
	for (let attempt = 0; parsed.results.length === 0 && attempt < 2; attempt++) {
		const retryCap = run.deadline.phaseCap(EXTRACT_RETRY_MS);
		if (retryCap <= 0) break;
		await page.waitForTimeout(retryCap);
		parsed = await page.evaluate(extractSerpFromDom);
	}
	run.tracker.end("extract", run.deadline.remainingMs() <= 0);
	run.deadline.notePhase("extract");
	return parsed;
}

/**
 * R6-Pagination (plan-r6-r8.md Teil 2): options.pages > 1 → Folge-Seiten
 * per ?start=10/20 auf DERSelben Page (SERP identischer Query, kein
 * zweiter Page nötig). Der Loop (Budget-Regel, URL-Dedupe, Page-2+-
 * Degrade, Early-Stop) lives browserfrei in src/pagination.ts —
 * hier bleibt die Orchestrierung: loadSerpPage() als echtes
 * loadPage()-Callback, Tracker/Deadline/step durchgereicht. Die
 * AI-Overview kommt von Seite 1 (die KI-Antwort ist seiten-unabhängig);
 * die Degrade-/Budget-Notes kommen als notes-Flanke zurück und
 * wandern in assembleResults() (vor die buildRunNotes — Reihenfolge
 * = Laufreihenfolge).
 */
async function paginatePhase(
	run: SearchRun,
	page: Page,
	parsed: ParsedSerp,
): Promise<{ parsed: ParsedSerp; notes: string[] }> {
	const pages = clampPages(run.options.pages);
	if (pages < 2) return { parsed, notes: [] };
	const outcome = await runPaginationPages({
		pages,
		numResults: run.numResults,
		page1: parsed,
		remainingMs: () => run.deadline.remainingMs(),
		loadPage: (start) => loadSerpPage(run, page, start),
		step: run.step,
		tracker: run.tracker,
		notePhase: (name) => { run.deadline.notePhase(name); },
	});
	return {
		parsed: {
			results: outcome.results,
			aiSummary: parsed.aiSummary,
			stats: outcome.stats,
		},
		notes: outcome.notes,
	};
}

/**
 * Eine Folge-Seite laden + extrahieren (R6): Direkt-Navigation auf die
 * ?start=…-URL (gleiche Page, Consent ggf. erneut), SERP-Wait mit
 * Extract-Cap (PAGE_EXTRACT_BUDGET_MS oder Rest-Budget — eine sparse
 * Seite soll die Suche nicht verbrennen), danach ein Extraction-
 * Rundlauf. Leere Seite (Wall/Captcha/keine weiteren Treffer) → Wurf:
 * der Loop in pagination.ts degradiert ihn zur Status-Note.
 */
async function loadSerpPage(run: SearchRun, page: Page, start: number): Promise<ParsedSerp> {
	const url = buildSearchUrl(run.query, run.hl, searchFiltersOf(run.options), start);
	await page.goto(url, { waitUntil: "domcontentloaded" });
	await handleConsentPage(page);
	const waitCap = run.deadline.phaseCap(PAGE_EXTRACT_BUDGET_MS);
	try {
		await page.waitForSelector("#search, #rso", { timeout: Math.max(1, waitCap) });
	} catch {
		// Wall/Captcha/slow: der Extract gibt der Seite letzte Chance.
	}
	const parsed = await page.evaluate(extractSerpFromDom);
	if (parsed.results.length === 0) {
		throw new GoogleSearchError("0 Treffer extrahiert (Wall oder keine weiteren Treffer)");
	}
	return parsed;
}

/**
 * Phase "goto-phase1": /goto-Auflösung node-seitig (resolveGoto.ts,
 * L6: reines Sofort-Fragen). 302er werden gefangen, alles andere wandert
 * non-blocking in den Deferred-Job. Phase-1-Cap (L4): min.
 * GOTO_PHASE1_CAP_MS oder Rest-Budget, per AbortSignal.any() mit dem
 * Such-Signal (Esc) verkettet; bei überschrittener Deadline vor Phase 1
 * wird gar nicht erst gefragt (alle Tokens direkt in den Deferred-Job).
 * Phase-1-Scope (Q2): blocking nur die ersten numResults unique Hrefs;
 * die Note-Zählung rechnet über goto.hrefs (alle Tokens) — pending
 * deckt beide Gruppen (Phase-1-held/aborted + Q2-Scope-Skips) ab.
 * Die Fachlogik (Scope-Split, Cap-Verkettung, pending-Zusammenführung)
 * lebt seit V3 in goto.ts resolveGotoPhase() — hier bleiben nur die
 * Orchestrierungs-Anteile (Phase-Timings + Deadline-Notaufnahme).
 */
async function gotoPhase(run: SearchRun, parsed: ParsedSerp): Promise<GotoResolution> {
	const gotoHrefs = parsed.results
		.filter((r) => r.gotoHref)
		.map((r) => r.gotoHref as string);
	run.tracker.start();
	const gotoBudgetMs = run.deadline.remainingMs();
	const gotoCapped = gotoHrefs.length > 0 && gotoBudgetMs <= GOTO_PHASE1_CAP_MS;
	const goto = await resolveGotoPhase({
		gotoHrefs,
		numResults: run.numResults,
		budgetMs: gotoBudgetMs,
		capMs: GOTO_PHASE1_CAP_MS,
		// exactOptionalPropertyTypes: signal nur mitschreiben, wenn gesetzt.
		...(run.options.signal !== undefined ? { signal: run.options.signal } : {}),
	});
	run.tracker.end("goto-phase1", gotoCapped);
	run.deadline.notePhase("goto-phase1");
	return goto;
}

/** Treffer-Mapping + Graceful-Degrade-Notes (siehe buildRunNotes, status.ts);
 * nur ein komplett ungerendertes SERP ist ein echter Fehler (Wurf). */
async function assembleResults(
	run: SearchRun,
	page: Page,
	parsed: ParsedSerp,
	goto: GotoResolution,
	/** R6: Pagination-Notes (Page-2+-Degrade/Budget-Skip) — voran. */
	extraNotes: string[] = [],
): Promise<{ results: SearchResult[]; notes: string[] }> {
	const results = mapParsedResults(parsed.results, run.numResults, goto.map);

	// Note-Rechnung (S2/V2): die reine Liste lives in status.ts
	// buildRunNotes() (Fachlogik, browserfrei — reine Verschiebung).
	// R6: Pagination-Notes stehen vorn (Laufreihenfolge: Pagination
	// läuft vor Goto/Extraktions-Notes).
	// Die 0-Treffer-Diagnose BLEIBT hier: der SERP-Präsenz-Check ist
	// browserhaltig (page.locator) — SERP da → Zero-Hit-Note als letzte
	// Note anhängen; kein SERP → Wurf.
	const notes = [
		...extraNotes,
		...buildRunNotes({
		cutPhase: run.deadline.cutPhase,
		gotoHrefs: goto.hrefs,
		gotoResolved: goto.map.size,
		gotoPending: goto.resolved.pending.length,
		dropped: parsed.stats.dropped,
		canaryDrift: parsed.stats.canary === "drift",
		}),
	];
	if (results.length === 0) {
		const serpPresent =
			(await page.locator("#search, #rso").count()) > 0 ||
			(await page.locator("div.yuRUbf").count()) > 0;
		if (serpPresent) {
			notes.push("0 Treffer extrahiert trotz vorhandenem SERP (DOM-Struktur geändert?)");
		} else {
			throw new GoogleSearchError("Keine Suchtreffer gefunden (DOM-Struktur geändert?).");
		}
	}
	return { results, notes };
}