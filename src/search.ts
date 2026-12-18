import { searchLog } from "./log.js";
import {
	newPage, warmUpProfile, scheduleIdleClose, closeBrowser,
	getBrowserContext, brokerWasCold, profileHasHistory,
} from "./browser.js";
import { saveDiagnostics } from "./diagnostics.js";
import { extractSerpFromDom } from "./parser.js";
import {
	resolveGotoTargets, type PendingGoto,
} from "./resolveGoto.js";
import { throttleSearch } from "./rateLimit.js";
import { GoogleSearchError } from "./errors.js";
import { saveSnapshot, loadCachedResponse, DEFAULT_CACHE_TTL_MS } from "./persist.js";
import { abortedGotoPending, startDeferredResolution } from "./deferred.js";
import { createDeadline, type DeadlineController } from "./deadline.js";
import { PhaseTracker } from "./phases.js";
import { assertNoCaptchaPage, goToResultsPage, type SearchFilters } from "./navigate.js";
import {
	SERP_READY_CAP_MS, scrollUntilResultsStabilize, waitForSerpReadiness,
} from "./serp.js";
import { registerShutdownHooks as registerShutdownHooksInState } from "./state.js";
import { duckDuckGoSearch } from "./duckduckgo.js";
import { applyDomainDedupe } from "./dedupe.js";
import {
	parseEngines, orchestrateEngines,
	classifyStatus as classifyStatusLevel,
	type EngineRunOutcome, type EngineRunner,
} from "./engines.js";
import type { Page } from "playwright";
import type {
	EngineId, SearchOptions, SearchResponse, SearchResult, ParsedSerp,
} from "./types.js";

/** Default-Gesamtbudget einer Einzel-Suche (L4, Hard Deadline). */
const DEFAULT_DEADLINE_MS = 15_000;
/** Natürliches Cap für waitForSelector("#search, #rso") (L4: wird gecappt). */
const SERP_SELECTOR_CAP_MS = 20_000;
/** Wartezeit zwischen Extraktions-Versuchen bei leerem Parse (L2/L4). */
const EXTRACT_RETRY_MS = 2_500;
/**
 * Cap der Goto-Phase 1 (L4, greift gegen das Rest-Deadline-Budget):
 * min. GOTO_PHASE1_CAP_MS oder Rest-Budget. Der innere Gesamt-Cap der
 * Phase (L6: PHASE1_DEADLINE_MS in resolveGoto.ts) sitzt IM
 * resolveGotoTargets selbst.
 * Exportiert (Q2: 3_000→5_000 — straffere Phase 1, Rest-Deadline-
 * Klemmung greift weiterhin) für die Konstanten-Tests.
 */
export const GOTO_PHASE1_CAP_MS = 5_000;

/** Re-Export (Q2): das Deferred-Info-Note-Muster lebt in engines.ts. */
export { GOTO_DEFERRED_NOTE_RE } from "./engines.js";

/**
 * Q2-Status-Klassifikation (unit-testbar, browserfrei): reine
 * Deferred-Notes (GOTO_DEFERRED_NOTE_RE, re-Export aus engines.ts)
 * sind Info-Notes — sie machen den Status NICHT degraded, bleiben
 * aber im Notes-Array (level "ok"). `degraded` nur, wenn zugleich
 * eine echte Teilausfall-Note vorliegt (canary drift, 0 Treffer,
 * Parse-/Deadline-Fehler, Engine-Ausfall …).
 * Level-Regel selbst lebt in engines.ts (dort wird der Level beim
 * Sektions-Aufbau gesetzt); hier nur die Response-Form (level+notes).
 */
export function classifyStatus(
	notes: string[],
): { level: "ok" | "degraded"; notes: string[] } {
	return {
		level: classifyStatusLevel(notes),
		notes: [...notes],
	};
}

/**
 * Q2-Cache-Hit-Honesty (unit-testbar): der Snapshot trägt den Status
 * vom Suchzeitpunkt; ein späteres upgradeSnapshot() kann ihn nur gegen
 * „degraded“ GEGEGGLÄTTET haben. Reine deferred-only-Notes → level
 * "ok" (Notes bleiben als Info erhalten). KEIN Nachladen im Hotpath.
 * undefined (alte Snapshots ohne status) → undefined.
 */
export function smoothCacheHitStatus(
	status: SearchResponse["status"],
): SearchResponse["status"] {
	if (status === undefined) return undefined;
	return {
		level: classifyStatusLevel(status.notes),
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
export function smoothCacheHitEngines(
	engines: SearchResponse["engines"],
): SearchResponse["engines"] {
	if (engines === undefined) return undefined;
	const out: NonNullable<SearchResponse["engines"]> = {};
	for (const [id, section] of Object.entries(engines)) {
		if (section === undefined) continue;
		out[id as EngineId] = {
			...section,
			status: smoothCacheHitStatus(section.status) ?? section.status,
		};
	}
	return out;
}

/**
 * Phase-1-Scope (Q2): die ersten numResults unique /goto-Hrefs in
 * SERP-Reihenfolge — Tokens jenseits der Auslieferung werden NICHT mehr
 * blocking gefragt, sondern wandern direkt in den Deferred-Job
 * (abortedGotoPending-Semantik). Dedupe, Slice; numResults ≥
 * unique-Anzahl → alles. Exportiert für Tests.
 */
export function phase1CandidateHrefs(
	gotoHrefs: string[],
	numResults: number,
): string[] {
	return [...new Set(gotoHrefs)].slice(0, numResults);
}

/**
 * Obere Schranke von options.numResults (Q1, plan-search-quality:
 * Cap 10→20 — Cast-/Listen-Queries wollen 15–20 Slots). Exportiert
 * für die Konstanten-Tests (test/search-quality.test.ts).
 */
export const NUM_RESULTS_MAX = 20;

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

/** Ergebnis der Goto-Phase 1 (node-seitige /goto-Auflösung). */
interface GotoResolution {
	/** Alle in den Treffern gefundenen /goto-Hrefs (Duplikate möglich). */
	hrefs: string[];
	/** Phase-1-Auflösungen: gotoHref -> Ziel-URL. */
	map: Map<string, string>;
	/** Roh-Ergebnis inkl. deferred-pending-Liste. */
	resolved: { map: Map<string, string>; pending: PendingGoto[] };
}

/**
 * Google-Websuche: liefert die besten Treffer als JSON-Struktur UND die
 * Zusammenfassung aus der Google-KI-Suche (AI Overview).
 *
 * Orchestrierungs-Flow (Phasen siehe unten, Details in den Fachmodulen):
 *   cache → connect → warmup → [Engine-Läufe parallel, D2] → snapshot
 *   (+ Deferred-Job, fire-and-forget).
 * Engine-Orchestrierung (D2, src/engines.ts): options.engines (Default
 * ["google"]) wird geparst; google + ddg laufen parallel via
 * Promise.allSettled (je eigener Page im selben Broker-Context). Google
 * bleibt Referenz-Engine (top-level results/aiSummary/status + Wurf bei
 * Ausfall); DDG-Ausfall degradiert nur (Status-Note an der Google-
 * Sektion). DDG-Phasen (ddg-navigate/ddg-wait/ddg-extract) landen im
 * eigenen Sektions-Array; das Top-Level-Timing-Array bleibt Google-
 * dominiert (Rückwärtskompatibilität der Reports). Deadline-Strategie:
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
	/** Schritt melden + Abbruch prüfen (Pi-Tool-Abbruch via Esc). */
	const step = (msg: string) => {
		options.onProgress?.(msg);
		if (options.signal?.aborted) throw new GoogleSearchError("Abgebrochen (Signal).");
	};

	const startedAt = Date.now();
	const tracker = new PhaseTracker();

	// Cache: frische gespeicherte Response für dieselbe Query direkt ausliefern
	// (Standard: 24 h TTL, per cacheTtlMs überschätzbar; 0 = immer frisch).
	// Deep-Links beim Cache-Hit: loadCachedResponse liefert das JSON, das ein
	// Deferred-Job via upgradeSnapshot() nachgerüstet hat — hier nichts zu
	// tun. Die engines-Sektion (D2) reist per Spread-Objekt mit (alte
	// Snapshots ohne engines: Feld fehlt → Consumer behandelt es wie bisher).
	const cached = await loadCachedResponse(trimmed, options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS);
	if (cached) {
		step("Aus dem Cache…");
		// Cache-Treffer (L1): eigene Wall-Time + Einzel-Phase "cache".
		const wallMs = Date.now() - startedAt;
		tracker.end("cache");
		// Cache-Hit-Honesty (Q2): der Snapshot trägt den Status vom
		// Suchzeitpunkt — ein späteres Deferred-Upgrade kann ihn nur
		// GEGEN „degraded“ geglättet haben (persist.upgradeSnapshot).
		// Reine deferred-Notes sind Info-Notes (Q2-Status-Semantik):
		// level "ok" bleibt "ok"; ein "degraded" ohne echte Teilausfall-
		// Note wird geglättet. KEIN Nachladen im Hotpath.
		// exactOptionalPropertyTypes: status nur mitschreiben, wenn der
		// Snapshot überhaupt einen trägt (alte Snapshots: Feld fehlt →
		// Consumer behandelt es wie bisher, kein Glätten nötig).
		const smoothedStatus = smoothCacheHitStatus(cached.status);
		// Dasselbe gilt für die engines-Sektionen (upgradeSnapshot glättet
		// nur den Top-Level-Status) — Sektions-Status mitglätten, sonst
		// steht in engines.google womöglich "degraded" bei deferred-only.
		const smoothedEngines = smoothCacheHitEngines(cached.engines);
		return {
			...cached,
			results: cached.results.slice(0, numResults),
			...(smoothedStatus !== undefined ? { status: smoothedStatus } : {}),
			...(smoothedEngines !== undefined ? { engines: smoothedEngines } : {}),
			wallTimeMs: wallMs,
			phaseTimings: tracker.timings,
		};
	}

	const run: SearchRun = {
		query: trimmed, numResults, hl, options, step,
		deadline: createDeadline(options.deadlineMs ?? DEFAULT_DEADLINE_MS),
		tracker,
		startedAt,
	};

	// Engines-Option parsen (D2): Default ["google"]; Duplikate/Unbekanntes
	// gefiltert; leer nach Filter → Fallback google + Status-Note.
	const enginesParsed = parseEngines(options.engines);

	// Browser-Infrastruktur (connect/warmup) läuft EINMAL vor den Engine-
	// Läufen — sie gehören zum Top-Level- (Google-)Timing-Array, nicht in
	// eine Engine-Sektion.
	await connectPhase(run);
	await warmupPhase(run);

	// Engine-Läufe (D2): Runner hier registrieren, Merge-Regeln liegen in
	// engines.ts (testbar mit Stub-Runnern). Runner-Ergebnisse werden lokal
	// festgehalten: der Snapshot braucht das Google-HTML + goto-Pending
	// (bzw. das DDG-HTML, wenn google nicht lief).
	// Slots (Objekt-Halter statt `let`): TS-Narrowing über Closure-
	// Zuweisungen hinweg ist bekanntermaßen dünn — ein Holder liest sich
	// an der Verbrauchsstelle typsauber als GoogleEngineRun | null.
	const googleSlot: { current: GoogleEngineRun | null } = { current: null };
	const ddgSlot: { html: string | null } = { html: null };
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
	const { sections, reference } = await orchestrateEngines(enginesParsed.engines, runners);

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
	// (reference wirft nie: ein Referenz-Ausfall wurde in
	// orchestrateEngines bereits weitergereicht → Sektion steht.)
	const refSection = sections[reference]!;
	const response: SearchResponse = {
		query: run.query,
		results: refSection.results,
		aiSummary: reference === "google" ? (refSection.aiSummary ?? null) : null,
		searchedAt: new Date().toISOString(),
		source: "google",
		status: refSection.status,
		engines: sections,
	};

	// Phase "snapshot" (D2): Snapshot + Cache-JSON speichern (darf nie
	// kippen; der jsonPath wandert in den Deferred-Job — upgradeSnapshot()
	// schreibt die Deep-Links später in genau dieses JSON; DDG-URLs sind
	// schon Klartext, brauchen KEIN goto-Upgrade). HTML: Google-Page, wenn
	// google lief, sonst das DDG-HTML. Deferred-Job (S6): gehaltene
	// /goto-Tokens non-blocking reifen lassen (fire-and-forget) — nur
	// möglich, wenn der Google-Lauf die Referenz war und durchlief.
	// Wall-Time + Phasen-Breakdown (L1) werden erst HIER angehängt,
	// damit saveSnapshot() sie nicht schon ins Cache-JSON schreibt. Die
	// Google-Sektion teilt sich run.tracker.timings (Live-Array) → die
	// "snapshot"-Phase erscheint dort automatisch mit.
	run.tracker.start();
	const saved = await saveSnapshot(run.query, googleSlot.current?.html ?? ddgSlot.html ?? "", response);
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
		const goto = await gotoPhase(run, parsed);
		// Kombi-Extraktion (L5): die KI-Zusammenfassung kam schon im
		// selben page.evaluate wie die Treffer (Phase "ai" entfällt).
		const assembled = await assembleResults(run, page, parsed, goto);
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
 * (Rest-Budget, caps + notePhase) und EIGENEM PhaseTracker (ddg-*-Phasen
 * in der Sektion, nicht im Top-Level-Array). onProgress geht ungefiltert
 * durch — die D1-Meldungen tragen bereits das Präfix "DuckDuckGo:".
 * Graceful-Degrade-Notes der Sektion: canary drift (Selector-Drift /
 * Anomaly-Challenge), 0 Treffer, unauflösbare URLs.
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

/**
 * Q3-Filter aus den SearchOptions destillieren (timeRange → tbs,
 * gl → Regions-Parameter; Default gl leitet navigate.ts aus hl ab).
 * exactOptionalPropertyTypes: nur gesetzte Optionen mitschreiben.
 */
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

	// Lazy-Loading (L2): max. SCROLL_MAX_ROUNDS Scroll-Runden; ab
	// SCROLL_FAST_PATH_MIN_HITS Treffern genügt EINE stabile Runde.
	// Pro Runde prüft die Schleife das Rest-Budget (L4).
	run.step("SERP scrollen (Fastpath)…");
	run.tracker.start();
	// Arrow-Wrapper statt unbundled `run.deadline.remainingMs` (this-Bindung
	// via DeadlineController-Objekt; unbound-method wäre hier ein Latent-Bug).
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
 * Phase "goto-phase1": /goto-Auflösung node-seitig (resolveGoto.ts,
 * L6: reines Sofort-Fragen). 302er werden gefangen, alles andere wandert
 * non-blocking in den Deferred-Job. Phase-1-Cap (L4): min.
 * GOTO_PHASE1_CAP_MS oder Rest-Budget, per AbortSignal.any() mit dem
 * Such-Signal (Esc) verkettet; bei überschrittener Deadline vor Phase 1
 * wird gar nicht erst gefragt (alle Tokens direkt in den Deferred-Job).
 *
 * Phase-1-Scope (Q2): blocking gefragt werden nur die ersten numResults
 * unique Hrefs (SERP-Reihenfolge) — Tokens jenseits der Auslieferung
 * wandern SOFORT in den Deferred-Job (phase1CandidateHrefs →
 * abortedGotoPending-Semantik, kein Phase-1-Ask). Rest-Deadline-
 * Klemmung + Cap wie bisher; die Note-Zählung in assembleResults
 * rechnet über goto.hrefs (alle Tokens) — pending deckt beide Gruppen
 * (Phase-1-held/aborted + Q2-Scope-Skips) ab.
 */
async function gotoPhase(run: SearchRun, parsed: ParsedSerp): Promise<GotoResolution> {
	const gotoHrefs = parsed.results
		.filter((r) => r.gotoHref)
		.map((r) => r.gotoHref as string);
	run.tracker.start();
	const gotoBudgetMs = run.deadline.remainingMs();
	const gotoCapped = gotoHrefs.length > 0 && gotoBudgetMs <= GOTO_PHASE1_CAP_MS;
	let gotoResolved: { map: Map<string, string>; pending: PendingGoto[] };
	if (gotoHrefs.length === 0) {
		gotoResolved = { map: new Map(), pending: [] };
	} else if (gotoBudgetMs <= 0) {
		gotoResolved = { map: new Map(), pending: abortedGotoPending(gotoHrefs) };
	} else {
		// Q2: Phase-1-Scope = Top-N (numResults) unique Hrefs; alles
		// andere bleibt deferred (direkt in den Hintergrund-Job, kein
		// Phase-1-Ask). unique-Liste einmal bauen: phase1Answered =
		// Slice, deferredHrefs = Rest.
		const uniqueHrefs = [...new Set(gotoHrefs)];
		const phase1Answered = phase1CandidateHrefs(uniqueHrefs, run.numResults);
		const deferredHrefs = uniqueHrefs.slice(phase1Answered.length);
		const capSignal = AbortSignal.timeout(Math.max(1, Math.min(GOTO_PHASE1_CAP_MS, gotoBudgetMs)));
		const gotoSignal = run.options.signal
			? AbortSignal.any([run.options.signal, capSignal])
			: capSignal;
		// Phase-1-Scope: resolveGotoTargets() fragt nur die Top-N-Hrefs;
		// die Rest-Tokens (unique, SERP-Reihenfolge) gehen direkt in den
		// Deferred-Job (abortedGotoPending-Semantik, Fallback-Reifezeit).
		const asked = phase1Answered.length > 0
			? await resolveGotoTargets(phase1Answered, gotoSignal)
			: { map: new Map<string, string>(), pending: [] as PendingGoto[] };
		gotoResolved = {
			map: asked.map,
			pending: [...asked.pending, ...abortedGotoPending(deferredHrefs)],
		};
	}
	run.tracker.end("goto-phase1", gotoCapped);
	run.deadline.notePhase("goto-phase1");
	return { hrefs: gotoHrefs, map: gotoResolved.map, resolved: gotoResolved };
}

/**
 * Treffer-Mapping: RawResult[] (Parser) → SearchResult[] (Positionen,
 * Domain-Dedupe, numResults-Cap). Eigene exportierte Funktion (Q1),
 * damit das Mapping ohne Browser unit-testbar ist (test/search-quality.test.ts).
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

/**
 * Treffer-Mapping + Graceful-Degrade-Notes: Teilausfälle werden
 * annotiert statt geworfen. Nur ein komplett ungerendertes SERP ist
 * ein echter Fehler.
 */
async function assembleResults(
	run: SearchRun,
	page: Page,
	parsed: ParsedSerp,
	goto: GotoResolution,
): Promise<{ results: SearchResult[]; notes: string[] }> {
	const results = mapParsedResults(parsed.results, run.numResults, goto.map);

	const notes: string[] = [];
	// Deadline-Note (L4): erste überschnittene Phase — Teilergebnis
	// mit Status-Note statt Wurf (status.level wird aus notes klassifiziert;
	// Q2: deferred-only-Notes degradieren nicht mehr).
	const cutPhase = run.deadline.cutPhase;
	if (cutPhase) notes.push(`Deadline erreicht: ${cutPhase} abgeschnitten`);
	// Dedupliziert rechnen: "nicht auflösbar" = alles außer sofort-302
	// und Deferred (L6: held/Timeout/Abbruch zählen als pending).
	// Q2: Die Scope-Skips (phase1CandidateHrefs-Slice jenseits Top-N)
	// sind per Definition pending (abortedGotoPending) und zählen hier
	// nicht als fehlgeschlagen — gotoFailed bleibt die echte Rest-Rechnung.
	const uniqueGoto = new Set(goto.hrefs);
	const gotoFailed = uniqueGoto.size - goto.map.size - goto.resolved.pending.length;
	if (goto.resolved.pending.length > 0) {
		notes.push(`${goto.resolved.pending.length} /goto-Token deferred (Hintergrund-Job)`);
	}
	if (gotoFailed > 0) {
		notes.push(`${gotoFailed} /goto-URL(s) nicht auflösbar (cite-Fallback)`);
	}
	if (parsed.stats.dropped > 0) {
		notes.push(`${parsed.stats.dropped} Treffer ohne auflösbare URL verworfen`);
	}
	if (parsed.stats.canary === "drift") {
		notes.push(
			"Selector-Drift: keine yuRUbf/UWckNb-Anker mehr (Pass-2-Fallback aktiv) – Parser-Selectoren prüfen!",
		);
	}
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

/**
 * processes sauberes Beenden: Browser bei Prozessende schließen.
 * Dünnschicht über state.ts (R6): die Registration (Idempotenz, Listener-
 * Buchhaltung, Test-Reset) lebt dort — search.ts liefert nur den
 * Cleanup-Callback. Export bleibt hier, weil test/live.ts und tools/*
 * von hier importieren (Re-Export-PATTERN wie R3).
 */
export function registerShutdownHooks(): void {
	registerShutdownHooksInState(() => void closeBrowser());
}

// Deferred-Re-Export (R3): Registry lebt in deferred.ts — search.ts bleibt
// kompatible Import-Quelle für test/live.ts, tools/* (S7/S8).
export { waitForDeferredResolutions, getDeferredStats } from "./deferred.js";