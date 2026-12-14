import { searchLog } from "./log.js";
import {
	newPage, warmUpProfile, scheduleIdleClose, closeBrowser,
	getBrowserContext, brokerWasCold, profileHasHistory,
} from "./browser.js";
import { saveDiagnostics } from "./diagnostics.js";
import { extractSerpFromDom } from "./parser.js";
import { resolveGotoTargets, type PendingGoto } from "./resolveGoto.js";
import { throttleSearch } from "./rateLimit.js";
import { CaptchaError, GoogleSearchError } from "./errors.js";
import { saveSnapshot, loadCachedResponse, DEFAULT_CACHE_TTL_MS } from "./persist.js";
import { abortedGotoPending, startDeferredResolution } from "./deferred.js";
import { createDeadline, type DeadlineController } from "./deadline.js";
import { PhaseTracker } from "./phases.js";
import { assertNoCaptchaPage, goToResultsPage } from "./navigate.js";
import {
	SERP_READY_CAP_MS, scrollUntilResultsStabilize, waitForSerpReadiness,
} from "./serp.js";
import { registerShutdownHooks as registerShutdownHooksInState } from "./state.js";
import type { Page } from "playwright";
import type { SearchOptions, SearchResponse, SearchResult, ParsedSerp } from "./types.js";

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
 */
const GOTO_PHASE1_CAP_MS = 3_000;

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
 *   cache → connect → warmup → navigate → serp-wait → scroll → extract
 *   → goto-phase1 → snapshot (+ Deferred-Job, fire-and-forget).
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

	const numResults = Math.min(Math.max(options.numResults ?? 10, 1), 10);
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
	// Deferred-Job via upgradeSnapshot() nachgerüstet hat — hier nichts zu tun.
	const cached = await loadCachedResponse(trimmed, options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS);
	if (cached) {
		step("Aus dem Cache…");
		// Cache-Treffer (L1): eigene Wall-Time + Einzel-Phase "cache".
		const wallMs = Date.now() - startedAt;
		tracker.end("cache");
		return {
			...cached,
			results: cached.results.slice(0, numResults),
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

	await connectPhase(run);
	await warmupPhase(run);

	step("Browser öffnen…");
	const page = await newPage();
	try {
		await navigatePhase(run, page);
		await serpPhase(run, page);
		const parsed = await extractPhase(run, page);
		const goto = await gotoPhase(run, parsed);
		const assembled = await assembleResults(run, page, parsed, goto);
		// Kombi-Extraktion (L5): die KI-Zusammenfassung kam schon im
		// selben page.evaluate wie die Treffer (Phase "ai" entfällt).
		const response: SearchResponse = {
			query: run.query,
			results: assembled.results,
			aiSummary: parsed.aiSummary,
			searchedAt: new Date().toISOString(),
			source: "google",
			status: {
				level: assembled.notes.length > 0 ? "degraded" : "ok",
				notes: assembled.notes,
			},
		};
		return await snapshotPhase(run, page, response, goto);
	} catch (err) {
		await saveDiagnostics(page, err, trimmed);
		throw err;
	} finally {
		await page.close().catch(() => {});
		scheduleIdleClose();
	}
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

/** Phase "navigate": Ankunft auf der Ergebnis-Seite + Captcha-Frühprüfung. */
async function navigatePhase(run: SearchRun, page: Page): Promise<void> {
	run.step("Startseite laden & Query eintippen…");
	run.tracker.start();
	await goToResultsPage(page, run.query, run.hl, run.options.stealth);
	await assertNoCaptchaPage(page);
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

	// Lazy-Loading (L2): max. 3 Scroll-Runden; ab 10 Treffern genügt
	// EINE stabile Runde. Pro Runde prüft die Schleife das Rest-Budget (L4).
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
		const capSignal = AbortSignal.timeout(Math.max(1, Math.min(GOTO_PHASE1_CAP_MS, gotoBudgetMs)));
		const gotoSignal = run.options.signal
			? AbortSignal.any([run.options.signal, capSignal])
			: capSignal;
		gotoResolved = await resolveGotoTargets(gotoHrefs, gotoSignal);
	}
	run.tracker.end("goto-phase1", gotoCapped);
	run.deadline.notePhase("goto-phase1");
	return { hrefs: gotoHrefs, map: gotoResolved.map, resolved: gotoResolved };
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
	const gotoMap = goto.map;
	const results: SearchResult[] = parsed.results.slice(0, run.numResults).map((r, i) => {
		const target = r.gotoHref ? gotoMap.get(r.gotoHref) : undefined;
		const resolvedVia = target ? ("goto" as const) : r.resolvedVia;
		return {
			position: i + 1,
			title: r.title,
			url: target ?? r.url,
			snippet: r.snippet,
			// exactOptionalPropertyTypes: resolvedVia/gotoHref nur mitschreiben,
			// wenn gesetzt; der Deferred-Job findet die Zuordnung über gotoHref.
			...(resolvedVia !== undefined ? { resolvedVia } : {}),
			...(r.gotoHref ? { gotoHref: r.gotoHref } : {}),
		};
	});

	const notes: string[] = [];
	// Deadline-Note (L4): erste überschnittene Phase — Teilergebnis
	// mit Status-Note statt Wurf (status.level wird aus notes degrad).
	const cutPhase = run.deadline.cutPhase;
	if (cutPhase) notes.push(`Deadline erreicht: ${cutPhase} abgeschnitten`);
	// Dedupliziert rechnen: "nicht auflösbar" = alles außer sofort-302
	// und Deferred (L6: held/Timeout/Abbruch zählen als pending).
	const uniqueGoto = new Set(goto.hrefs);
	const gotoFailed = uniqueGoto.size - gotoMap.size - goto.resolved.pending.length;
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
 * Phase "snapshot": Snapshot + Cache-JSON speichern (darf nie kippen;
 * der jsonPath wandert in den Deferred-Job — upgradeSnapshot() schreibt
 * die Deep-Links später in genau dieses JSON). Deferred-Job (S6):
 * gehaltene /goto-Tokens non-blocking reifen lassen (fire-and-forget).
 * Wall-Time + Phasen-Breakdown (L1) werden erst HIER angehängt, damit
 * saveSnapshot() sie nicht schon ins Cache-JSON schreibt.
 */
async function snapshotPhase(
	run: SearchRun,
	page: Page,
	response: SearchResponse,
	goto: GotoResolution,
): Promise<SearchResponse> {
	run.tracker.start();
	const saved = await saveSnapshot(run.query, await page.content(), response);
	run.tracker.end("snapshot");

	if (goto.resolved.pending.length > 0) {
		startDeferredResolution(goto.resolved.pending, saved, goto.map, run.options.signal);
	}

	response.wallTimeMs = Date.now() - run.startedAt;
	response.phaseTimings = run.tracker.timings;
	return response;
}

/** Captcha-Prüfung an der URL (für aiSearch.ts, das die Seite selbst führt). */
export function assertNoCaptcha(url: string): void {
	if (/google\.[a-z.]+\/sorry\//i.test(url) || /[?&]captcha/i.test(url)) {
		throw new CaptchaError();
	}
}

/**
 * processes sauberes Beenden: Browser bei Prozessende schließen.
 * Dünnschicht über state.ts (R6): die Registration (Idempotenz, Listener-
 * Buchhaltung, Test-Reset) lebt dort — search.ts liefert nur den
 * Cleanup-Callback. Export bleibt hier, weil test/live.ts, tools/* und
 * die Extension von hier importieren (Re-Export-PATTERN wie R3).
 */
export function registerShutdownHooks(): void {
	registerShutdownHooksInState(() => void closeBrowser());
}

// Deferred-Re-Export (R3): Registry lebt in deferred.ts — search.ts bleibt
// kompatible Import-Quelle für test/live.ts, tools/* (S7/S8).
export { waitForDeferredResolutions, getDeferredStats } from "./deferred.js";