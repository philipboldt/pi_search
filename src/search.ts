import * as path from "node:path";
import { searchLog } from "./log.js";
import {
	newPage,
	handleConsentPage,
	warmUpProfile,
	scheduleIdleClose,
	closeBrowser,
	getBrowserContext,
	brokerWasCold,
	profileHasHistory,
} from "./browser.js";
import { ARTIFACT_DIR } from "./paths.js";
import { extractSerpFromDom } from "./parser.js";
import {
	resolveGotoTargets,
	resolveDeferred,
	ABORTED_HELD_FALLBACK_MS,
	type PendingGoto,
} from "./resolveGoto.js";
import { throttleSearch } from "./rateLimit.js";
import { humanScroll, humanPause, humanType } from "./human.js";
import { detectCaptchaPrompt, resolveCaptchaPrompt } from "./captcha.js";
import { CaptchaError, GoogleSearchError } from "./errors.js";
import {
	saveSnapshot,
	upgradeSnapshot,
	loadCachedResponse,
	DEFAULT_CACHE_TTL_MS,
} from "./persist.js";
import type { Page } from "playwright";
import type {
	SearchOptions,
	SearchResponse,
	SearchResult,
	PhaseTiming,
	StealthMode,
} from "./types.js";

const GOOGLE_HOME = "https://www.google.com/";
const SEARCH_BOX = 'textarea[name="q"]';

/** Default-Gesamtbudget einer Einzel-Suche (L4, Hard Deadline). */
const DEFAULT_DEADLINE_MS = 15_000;
/** Natürliches Cap für waitForSelector("#search, #rso") (L4: wird gecappt). */
const SERP_SELECTOR_CAP_MS = 20_000;
/** Wartezeit zwischen Extraktions-Versuchen bei leerem Parse (L2/L4). */
const EXTRACT_RETRY_MS = 2_500;
/**
 * Cap der Goto-Phase 1 (L4, greift gegen das Rest-Deadline-Budget):
 * min. GOTO_PHASE1_CAP_MS oder Rest-Budget. Der innere Gesamt-Cap der
 * Phase (L6: PHASE1_DEADLINE_MS in resolveGoto.ts, ~2,5 s) sitzt IM
 * resolveGotoTargets selbst — hier wird zusätzlich aufs Deadline-
 * Rest-Budget geklemmt.
 */
const GOTO_PHASE1_CAP_MS = 3_000;

/**
 * Google-Websuche: liefert die besten Treffer (Standard 5) als JSON-Struktur
 * UND die Zusammenfassung aus der Google-KI-Suche (AI Overview).
 *
 * Navigations-Strategie (Stealth-Modi, L3):
 *  1. Warmup: frisches Profil zuerst auf der google-Startseite vorbeibringen
 *  2. balanced (Default): Direkt-URL `/search?q=…` als Primärpfad
 *     (Consent kann auf der SERP-Seite liegen); der Human-Pfad
 *     (Startseite + Tippen) greift nur als Fallback, wenn die Direkt-URL
 *     auf Consent-/Interstitial-Seite ohne renderbares SERP landet.
 *  3. human: klassischer Pfad — Startseite laden (nicht direkt /search?q=…
 *     – Direct-SERP-Hits sind das stärkste Bot-Signal), Query wie ein
 *     Mensch ins Suchfeld TYPEN und Enter drücken; Fallback auf Direkt-URL,
 *     falls das Suchfeld fehlt.
 * Captcha wird früh erkannt und mit einem Recovery-Ladder behandelt
 * (menschlicher Klick → ggf. neuer Versuch → erst dann Abbruch).
 *
 * Kein globaler Lock (S6): jede Suche bekommt eine eigene Page im (warmen)
 * Broker-Context – 18 parallele Suchen = 18 Pages. Den Aufbau (connect/
 * launch) schützt der Connect-Singleton in browser.ts; den Throttle
 * übernimmt der Runner per Stagger. Der Suchlauf hält bewusst keine
 * seiteneits globalen Zustände – alle Lauf-Zustände sind lokale Variablen.
 *
 * Latency-Profiling (L1): pro Phase wird die Dauer gemessen und am
 * Response-Objekt mitgeliefert (phaseTimings/wallTimeMs, optional –
 * Messbasis für tools/bench-latency.ts). Die step()-Labels bleiben
 * Parallel-Log; das Timing ist zusätzlich.
 *
 * Hard Deadline (L4): options.deadlineMs (Default 15 s) spannt ab dem
 * Such-Start (nach Cache-Check) ein Gesamt-Budget auf. Phasen-Caps
 * (SERP-Wait-Selector, Readiness-Poll, Scroll-Runden, Extraction-Retry,
 * Goto-Phase-1 mit eigenem ~3-s-Cap) klemmen gegen das Rest-Budget.
 * Läuft die Deadline in einer Phase über, wird sie übersprungen/
 * abgebrochen und die Suche liefert ein TEILERGEBNIS mit Status-Note
 * ("Deadline erreicht: <Phase> abgeschnitten", status.level degraded)
 * statt zu werfen — webaio-`collectProviderResults`-Philosophie: ein
 * billiges page.evaluate läuft auch bei überschrittenem Budget noch
 * einmal (Teilergebnis schlägt Wurf). Abgebrochene /goto-Tokens zählen
 * als pending in den Deferred-Job, nie als „nicht auflösbar".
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

	// Latency-Profiling (L1): Such-Startzeitpunkt + Phasen-Array. Jeder
	// Abschnitt setzt phaseStart und meldet seine Dauer per endPhase().
	const startedAt = Date.now();
	const phaseTimings: PhaseTiming[] = [];
	let phaseStart: number;
	/**
	 * Phase beenden: gemessene Dauer seit phaseStart einsammeln.
	 * `capped` (L4): Phase wurde durch das Deadline-Budget gestutzt
	 * oder abgeschnitten — markiert am PhaseTiming.
	 */
	const endPhase = (name: string, start: number, capped = false) => {
		phaseTimings.push({ name, ms: Date.now() - start, ...(capped ? { capped: true } : {}) });
	};

	// Cache: frische gespeicherte Response für dieselbe Query direkt ausliefern,
	// damit Google nicht unnötig oft kontaktiert wird. Standard: 24 h TTL,
	// per cacheTtlMs überschätzbar (0 = immer frisch suchen).
	// Deep-Links beim Cache-Hit: loadCachedResponse liefert das JSON, das
	// ein Deferred-Job via upgradeSnapshot() nachgerüstet hat – url/resolvedVia
	// stehen dann schon auf den Ziel-URLs. Hier ist nichts zu tun.
	const cached = await loadCachedResponse(trimmed, options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS);
	if (cached) {
		step("Aus dem Cache…");
		// Cache-Treffer (L1): eigene Wall-Time + Einzel-Phase "cache".
		const wallMs = Date.now() - startedAt;
		return {
			...cached,
			results: cached.results.slice(0, numResults),
			wallTimeMs: wallMs,
			phaseTimings: [{ name: "cache", ms: wallMs }],
		};
	}

	// Hard Deadline (L4): Gesamt-Budget der Suche, ab hier (nach Cache)
	// gegen die Antwort. Phasen-Caps klemmen aufs Rest-Budget; die erste
	// Phase, die das Budget überläuft, bekommt die Status-Note.
	const deadline = Date.now() + (options.deadlineMs ?? DEFAULT_DEADLINE_MS);
	/** Restliches Deadline-Budget in ms (≤ 0 = Deadline überschritten). */
	const remainingMs = (): number => deadline - Date.now();
	/** Phasen-Cap: natürliches Budget oder Rest-Budget, was kleiner ist. */
	const phaseCap = (ms: number): number => Math.min(ms, remainingMs());
	/** Erste Phase, die das Budget überschnitt (für die Status-Note). */
	let deadlineCut: string | null = null;
	/** Nach einer Phase: ist das Budget schon weg, die Phase notieren. */
	const noteDeadlineIfOver = (name: string): void => {
		if (deadlineCut === null && remainingMs() <= 0) deadlineCut = name;
	};

	// Rate-Limit nur bei Cold-Start UND Frischprofil (S3/L9): Broker-Spawn
	// oder Local-Launch-Fallback heißt noch nicht frisches Risiko – kommt
	// der Broker nach seinem Idle-Close im selben persistenten Profil
	// wieder, liegen die Historie-Cookies (NID/ENID/SOCS) schon da. Deshalb
	// Profil-Gate: throttleSearch() (8–25 s) nur, wenn das Profil wirklich
	// frisch ist. Warm (Broker lief schon) = kein Throttle, den Stagger
	// übernimmt der Parallel-Runner (S7). Zuerst die Verbindung aufbauen –
	// erst dann liefern brokerWasCold()/profileHasHistory() die Antwort.
	phaseStart = Date.now();
	await getBrowserContext();
	if (brokerWasCold()) {
		const fresh = !(await profileHasHistory());
		if (fresh) {
			step("Rate-Limit…");
			searchLog("[rate-limit] Cold + Frischprofil (keine Historie-Cookies) – Throttle 8–25 s");
			await throttleSearch();
		} else {
			searchLog("[rate-limit] Cold-Start, aber Historie-Cookie im Profil – Throttle übersprungen");
		}
	}
	endPhase("connect", phaseStart);

	// Cold-Profil? Erst die Startseite „anfahren", dann suchen (L2):
	// Warmup NUR beim Cold-Start — warmer Broker bedeutet aufgewärmtes
	// Profil, das Vorbeibringen kostet sonst 4–6 s je Suche.
	if (brokerWasCold()) {
		step("Profil aufwarmsen…");
		phaseStart = Date.now();
		await warmUpProfile();
		endPhase("warmup", phaseStart);
	}

	step("Browser öffnen…");
	const page = await newPage();
	try {
		step("Startseite laden & Query eintippen…");
		phaseStart = Date.now();
		await goToResultsPage(page, trimmed, hl, options.stealth);
		assertNoCaptchaPage(page);
		endPhase("navigate", phaseStart);

		step("SERP-Readiness abwarten…");
		phaseStart = Date.now();
		// Phase-Caps (L4): Selector-Wait und Readiness-Poll aufs Rest-
		// Budget klemmen. Ein Selector-Timeout ist kein Fehler mehr: der
		// Readiness-Poll und die Extraction versuchen das SERP trotzdem.
		const serpSelectorCap = phaseCap(SERP_SELECTOR_CAP_MS);
		try {
			await page.waitForSelector("#search, #rso", { timeout: Math.max(1, serpSelectorCap) });
		} catch {
			// Deadline überschritten (oder langsam gerendertes SERP):
			// Readiness-Poll/Extraction geben dem SERP letzte Chance.
		}
		// Readiness-Poll (L2) statt Fix-Timeout: h3-Treffer zählen und
		// Early-Exit, sobald der Count ≥ 3 über zwei aufeinanderfolgenden
		// Proben stabil ist (natürlicher Cap 4 s, L4: Rest-Budget).
		const readinessCap = phaseCap(SERP_READY_CAP_MS);
		if (readinessCap > 0) await waitForSerpReadiness(page, readinessCap);
		endPhase("serp-wait", phaseStart, serpSelectorCap < SERP_SELECTOR_CAP_MS);
		noteDeadlineIfOver("serp-wait");

		// Lazy-Loading: Google lädt weitere Treffer erst beim Scrollen nach.
		// Fastpath (L2): max. 3 Runden; ab 10 Treffern genügt EINE stabile
		// Runde. Kein humanPause() danach mehr — nur der Readiness-Poll
		// braucht Stabilität (L3-Schalter für den Human-Modus).
		step("SERP scrollen (Fastpath)…");
		phaseStart = Date.now();
		// Phase-Cap (L4): die Schleife prüft pro Runde das Rest-Budget
		// und bricht ab, sobald die Deadline überschritten ist.
		await scrollUntilResultsStabilize(page, remainingMs);
		endPhase("scroll", phaseStart, remainingMs() <= 0);
		noteDeadlineIfOver("scroll");

		// Extraktion mit Retry: ein halb gerendertes SERP (Lazy-Loading,
		// Consent-Overlay) kann h3-Treffer ohne auflösbare URLs enthalten –
		// dann kurz warten und erneut parsen (mind. 3 Anläufe).
		// Kombi-Kernel (L5): Treffer UND AI-Overview laufen in einem einzigen
		// page.evaluate-Rundlauf (ein DOM-Kernel statt zweier); aiSummary
		// kommt direkt aus parsed, ein separater KI-Aufruf entfällt.
		step("Treffer extrahieren…");
		phaseStart = Date.now();
		// Ein page.evaluate ist billig: die Extraktion läuft auch dann
		// WENDESTENS einmal, wenn die Deadline schon überschritten ist
		// (L4) — Teilergebnis schlägt Wurf. Nur die Retry-Wartezeiten
		// klemmen aufs Rest-Budget (bei ≤ 0: kein Retry mehr).
		let parsed = await page.evaluate(extractSerpFromDom);
		for (let attempt = 0; parsed.results.length === 0 && attempt < 2; attempt++) {
			const retryCap = phaseCap(EXTRACT_RETRY_MS);
			if (retryCap <= 0) break;
			await page.waitForTimeout(retryCap);
			parsed = await page.evaluate(extractSerpFromDom);
		}
		endPhase("extract", phaseStart, remainingMs() <= 0);
		noteDeadlineIfOver("extract");

		// /goto-Auflösung (node-seitig, src/resolveGoto.ts): der In-Page-Fetch
		// starb am CORS-Sieg des Cross-Origin-Redirects bzw. am Interstitial
		// ohne Session-Cookie. Node-fetch kennt kein CORS und bekommt die
		// Chrome-Profil-Cookies mit -> sauberer 302 bis ans Ziel.
		// L6: Phase 1 ist reines Sofort-Fragen (intern gecappt auf ~2,5 s,
		// ~2-s-Fetch-Timeout pro Ask) — 302er werden gefangen, alles andere
		// (gehaltene Tokens mit heldDelayMs, Timeout, Abbruch) wandert
		// SOFORT non-blocking in den Deferred-Job unten; die Antwort
		// liefert inzwischen den cite-Fallback für Unresolved.
		const gotoHrefs = parsed.results
			.filter((r) => r.gotoHref)
			.map((r) => r.gotoHref as string);
		phaseStart = Date.now();
		// Phase-1-Cap (L4): min. GOTO_PHASE1_CAP_MS oder Rest-Budget; das
		// Cap-Signal wird per AbortSignal.any() mit dem Such-Signal (Esc)
		// verkettet. Abgebrochene Asks zählen in resolveGoto.ts als
		// pending (Deferred-Job), nie als „nicht auflösbar". Bei
		// überschrittener Deadline vor Phase 1: gar nicht erst fragen —
		// alle Tokens direkt in den Deferred-Job.
		const gotoBudgetMs = remainingMs();
		const gotoCapped = gotoHrefs.length > 0 && gotoBudgetMs <= GOTO_PHASE1_CAP_MS;
		let gotoResolved: { map: Map<string, string>; pending: PendingGoto[] };
		if (gotoHrefs.length === 0) {
			gotoResolved = { map: new Map(), pending: [] };
		} else if (gotoBudgetMs <= 0) {
			gotoResolved = {
				map: new Map(),
				pending: [...new Set(gotoHrefs)].map((href) => ({
					href,
					dueAt: Date.now() + ABORTED_HELD_FALLBACK_MS,
				})),
			};
		} else {
			const capSignal = AbortSignal.timeout(Math.max(1, Math.min(GOTO_PHASE1_CAP_MS, gotoBudgetMs)));
			const gotoSignal = options.signal
				? AbortSignal.any([options.signal, capSignal])
				: capSignal;
			gotoResolved = await resolveGotoTargets(gotoHrefs, gotoSignal);
		}
		const gotoMap = gotoResolved.map;
		endPhase("goto-phase1", phaseStart, gotoCapped);
		noteDeadlineIfOver("goto-phase1");

		const results: SearchResult[] = parsed.results.slice(0, numResults).map((r, i) => {
			const target = r.gotoHref ? gotoMap.get(r.gotoHref) : undefined;
			const resolvedVia = target ? ("goto" as const) : r.resolvedVia;
			return {
				position: i + 1,
				title: r.title,
				url: target ?? r.url,
				snippet: r.snippet,
				// exactOptionalPropertyTypes: resolvedVia nur mitschreiben,
				// wenn überhaupt gesetzt (kein explizites undefined).
				...(resolvedVia !== undefined ? { resolvedVia } : {}),
				// gotoHref spiegeln (S5-Typ): der Deferred-Job (upgradeSnapshot)
				// findet die Zuordnung erst über gotoHref im Cache-JSON.
				...(r.gotoHref ? { gotoHref: r.gotoHref } : {}),
			};
		});

		// Graceful Degrade: Teilausfälle werden annotiert statt geworfen.
		// Nur ein SERP, das überhaupt nicht gerendert hat (kein #rso/#search,
		// keine yuRUbf-Blöcke), ist ein echter Fehler.
		const notes: string[] = [];
		// Deadline-Note (L4): erste überschnittene Phase — Teilergebnis
		// mit Status-Note statt Wurf (status.level wird aus notes degrad).
		if (deadlineCut) notes.push(`Deadline erreicht: ${deadlineCut} abgeschnitten`);
		// Dedupliziert rechnen: Phase 1 meldet held-Delays pro eindeutigem
		// Token; "nicht auflösbar" = alles außer sofort-302 und Deferred
		// (L6: held = pending, auch Timeout/Abbruch zählen als pending —
		// die Rechnung bleibt uniqueGoto − map − pending konsistent).
		const uniqueGoto = new Set(gotoHrefs);
		const gotoFailed = uniqueGoto.size - gotoMap.size - gotoResolved.pending.length;
		if (gotoResolved.pending.length > 0) {
			notes.push(
				`${gotoResolved.pending.length} /goto-Token deferred (Hintergrund-Job)`,
			);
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
				throw new GoogleSearchError(
					"Keine Suchtreffer gefunden (DOM-Struktur geändert?).",
				);
			}
		}

		phaseStart = Date.now();
		// Snapshot für spätere Offline-Analyse (Parser-Tests, DOM-Debug)
		// und Cache-Auslieferung speichern. Darf die Suche nie kippen
		// (saveSnapshot schluckt eigene Fehler, liefert null). Der jsonPath
		// wandert mit in den Deferred-Job: upgradeSnapshot() schreibt die
		// Deep-Links später in genau dieses JSON.
		const response: SearchResponse = {
			query: trimmed,
			results,
			// Kombi-Extraktion (L5): die KI-Zusammenfassung kam schon im
			// selben page.evaluate wie die Treffer (Phase "ai" entfällt).
			aiSummary: parsed.aiSummary,
			searchedAt: new Date().toISOString(),
			source: "google",
			status: {
				level: notes.length > 0 ? "degraded" : "ok",
				notes,
			},
		};
		phaseStart = Date.now();
		const saved = await saveSnapshot(trimmed, await page.content(), response);
		endPhase("snapshot", phaseStart);

		// Deferred-Job (S6): gehaltene /goto-Tokens non-blocking im
		// Hintergrund reifen lassen; Erfolge werden im Snapshot-JSON
		// nachgerüstet. Feuert nie in die Suche zurück (fire-and-forget).
		if (gotoResolved.pending.length > 0) {
			startDeferredResolution(gotoResolved.pending, saved, gotoResolved.map, options.signal);
		}

		// Wall-Time + Phasen-Breakdown (L1) erst HIER anhängen, damit
		// saveSnapshot() sie nicht schon ins Cache-JSON schreibt.
		response.wallTimeMs = Date.now() - startedAt;
		response.phaseTimings = phaseTimings;

		return response;
	} catch (err) {
		// Diagnose: Screenshot + URL + rohes HTML bei Fehler speichern.
		await saveDiagnostics(page, err, trimmed);
		throw err;
	} finally {
		await page.close().catch(() => {});
		scheduleIdleClose();
	}
}

/**
 * Deferred-Job-Registry (S6): alle laufenden Hintergrund-Jobs
 * (resolveDeferred + Snapshot-Upgrade). Runner awaiten
 * waitForDeferredResolutions() am Ende (S7). Best-effort: der Job stirbt
 * mit dem Prozess (die setTimeout-Timer der Runden-Logik halten den
 * Event-Loop zwar offen, aber beforeExit/SIGINT dürfen nicht endlos
 * warten — einprocess-Exit verwirft offene Upgrades).
 */
const deferredJobs = new Set<Promise<void>>();

/** Job in der Registry sammeln und bei Abschluss wieder entfernen. */
function registerDeferredJob(job: Promise<void>): void {
	deferredJobs.add(job);
	void job.finally(() => deferredJobs.delete(job));
}

/**
 * Wartet (best-effort) auf alle laufenden Deferred-Jobs. Der Runner
 * (tools/validate-bundesliga.ts, test/live.ts) awaitet das am Ende, damit
 * Cache-Upgrades abgeschlossen sind, bevor der Prozess endet.
 */
export async function waitForDeferredResolutions(): Promise<void> {
	await Promise.allSettled([...deferredJobs]);
}

/**
 * Deferred-Statistik (S8): Zähler zur Registry — wie viele /goto-Tokens
 * deferred wurden und wie viele davon der Hintergrund-Job nachträglich
 * aufgelöst hat. Kumulativ über den Prozess; Runner snapshoten davor/
 * danach und rechnen die Differenz (funktioniert auch bei parallelen
 * Suchen, wo ein Reset die Zähler gegenseitig löschen würde).
 */
const deferredStats = { deferred: 0, resolved: 0 };

/** Deferred-Zahlen für Runner/Smoke-Test (Kopie der kumulativen Zähler). */
export function getDeferredStats(): { deferred: number; resolved: number } {
	return { ...deferredStats };
}

/**
 * Startet einen Hintergrund-Job pro Pending-Set: resolveDeferred() läuft
 * die Runden-Logik (Reife/Slack/Mop-Up, Budget 400 s) non-blocking ab;
 * jeder Erfolg wandert per onResolved in die resolutions-Map. Läuft der
 * Job durch (oder wirft er), wird upgradeSnapshot(jsonPath, resolutions)
 * aufgerufen — der Cache-JSON bekommt die Deep-Links für nächste
 * Cache-Hits (loadCachedResponse liefert dann goto-URLs zurück).
 *
 * `initial` = die Phase-1-Auflösungen: upgradeSnapshot() zählt die
 * „nicht auflösbar“-Notes über ALLE gotoHrefs im Snapshot-JSON — ohne
 * Phase-1-Map würden schon in Phase 1 gelöste Treffer fälschlich als
 * offen mitgezählt. Die Map wird hier nur gelesen/ergänzt (eigene Kopie).
 *
 * Darf die Suche NIEMALS kippen: jeder Fehler wird nur geloggt.
 * Das Signal der Suche wird durchgereicht (Esc/Stagger-Abbruch killt
 * den Job mit — dokumentierte Best-effort-Semantik).
 */
function startDeferredResolution(
	pending: PendingGoto[],
	snapshot: { htmlPath: string; jsonPath: string } | null,
	initial: Map<string, string>,
	signal?: AbortSignal,
): void {
	const resolutions = new Map(initial);
	// Statistik (S8): Tokens zählen, sobald der Job anläuft; resolved zählt
	// jeden Erfolg der Runden-Logik live mit.
	deferredStats.deferred += pending.length;
	const job = (async () => {
		try {
			await resolveDeferred(pending, {
				onResolved: (href, link) => {
					resolutions.set(href, link);
					deferredStats.resolved += 1;
				},
				// exactOptionalPropertyTypes: kein explizites undefined.
				...(signal !== undefined ? { signal } : {}),
			});
			if (resolutions.size > 0 && snapshot) {
				const upgraded = await upgradeSnapshot(snapshot.jsonPath, resolutions);
				searchLog(
					`[goto] deferred upgrade: ${upgraded?.upgraded ?? "?"} Result(s) im Cache-JSON nachgerüstet`,
				);
			}
		} catch (err) {
			searchLog(
				`[goto] deferred job fehlgeschlagen: ${err instanceof Error ? err.message : String(err)}`,
			);
		}
	})();
	registerDeferredJob(job);
}

/**
 * Treffer-Zähler (DRY, L2): deckungsgleicher Selektor für Readiness-Poll
 * und Scroll-Schleife — zählt die h3-Treffer-Anker im SERP.
 */
async function countResultsIn(page: Page): Promise<number> {
	return page.evaluate(
		() =>
			document.querySelectorAll(
				'a[href] h3, a[href] [role="heading"][aria-level="3"]',
			).length,
	);
}

/** Readiness-Schwellen (L2): Poll-Raster, Early-Exit-Schwelle, Cap. */
const SERP_POLL_INTERVAL_MS = 150;
const SERP_READY_MIN_HITS = 3;
const SERP_READY_CAP_MS = 4_000;

/**
 * Readiness-Poll (L2) statt Fix-Wait: zählt die h3-Treffer alle ~150 ms
 * und exited früh, sobald der Count ≥ SERP_READY_MIN_HITS über zwei
 * aufeinanderfolgenden Proben stabil ist. Cap ~4 s (Dann weiter wie
 * bisher — der Extraction-Retry fängt Unsauberkeit auf).
 *
 * @param capMs Cap des Polls (L4: natürliches SERP_READY_CAP_MS oder
 *         das Rest-Budget der Deadline, was kleiner ist).
 */
async function waitForSerpReadiness(page: Page, capMs: number): Promise<void> {
	const deadline = Date.now() + capMs;
	let lastCount = -1;
	while (Date.now() < deadline) {
		const count = await countResultsIn(page);
		if (count >= SERP_READY_MIN_HITS && count === lastCount) return;
		lastCount = count;
		await page.waitForTimeout(SERP_POLL_INTERVAL_MS);
	}
}

/** Scroll-Fastpath-Schwellen (L2): Runden-Cap + Early-Exit-Schwelle. */
const SCROLL_MAX_ROUNDS = 3;
const SCROLL_FAST_PATH_MIN_HITS = 10;

/**
 * Scroll-Schleife für Lazy-Loaded Results (Fastpath, L2): scrollt
 * weiter, bis die Treffer-Zahl stabil bleibt. Ab SCROLL_FAST_PATH_MIN_HITS
 * Treffern genügt EINE stabile Runde, sonst zwei; Runden-Cap 3,
 * Warte-Fenster pro Runde 300–600 ms (vorher 700–1900).
 *
 * @param remaining L4-Deadline-Check: pro Runde wird das restliche
 *         Budget abgefragt; ist es ≤ 0, bricht die Schleife ab.
 */
async function scrollUntilResultsStabilize(
	page: Page,
	remaining: () => number,
): Promise<void> {
	let lastCount = await countResultsIn(page);
	let stableRounds = 0;
	for (let round = 0; round < SCROLL_MAX_ROUNDS; round++) {
		// Deadline (L4): keine weiteren Scroll-Runden mehr.
		if (remaining() <= 0) return;
		// Ab 10 Treffern ist der SERP i. d. R. komplett gerendert.
		const requiredStable = lastCount >= SCROLL_FAST_PATH_MIN_HITS ? 1 : 2;
		await humanScroll(page);
		await page.waitForTimeout(300 + Math.floor(Math.random() * 300));
		const count = await countResultsIn(page);
		if (count === lastCount) {
			stableRounds++;
			if (stableRounds >= requiredStable) return;
		} else {
			stableRounds = 0;
			lastCount = count;
		}
	}
}

/**
 * Ankunft auf der Ergebnis-Seite (L3): je nach Stealth-Modus
 *  - balanced (Default): Direkt-URL als ERSTEN Versuch; der Human-Pfad
 *    ist nur Fallback, wenn die Direkt-URL nichts Renderbares geliefert hat.
 *  - human: exakt alter Pfad (Startseite + Tippen).
 */
async function goToResultsPage(
	page: Page,
	query: string,
	hl: string,
	stealth: StealthMode = "balanced",
): Promise<void> {
	if (stealth === "balanced") {
		// Primärpfad: Direkt-URL (goToResultsViaUrl behandelt Consent schon
		// auf der SERP-Seite). Renderbar? Dann fertig — sonst Fallback unten.
		await goToResultsViaUrl(page, query, hl);
		if (await serpRendered(page)) return;
		// Direkt-URL hat nichts Renderbares geliefert (Consent-/Interstitial-
		// Seite ohne SERP): wie ein Mensch auf der Startseite suchen.
	}
	await goToResultsViaHome(page, query, hl);
}

/**
 * Human-Pfad (alter Codepfad): Startseite laden, Consent bestätigen,
 * Suchfeld finden und Query menschlich eintippen + Enter. Fallback auf
 * Direkt-URL, falls kein Suchfeld / seltsame Weiterleitung.
 */
async function goToResultsViaHome(page: Page, query: string, hl: string): Promise<void> {
	await page.goto(GOOGLE_HOME, { waitUntil: "domcontentloaded" });
	await handleConsentPage(page);

	const box = page.locator(SEARCH_BOX).first();
	const boxVisible = await box.isVisible({ timeout: 8_000 }).catch(() => false);

	if (boxVisible) {
		// Kurze „Landephähe"-Pause, dann wie ein Mensch: Maus-Approach + Tippen.
		await humanPause(400, 1_200);
		await humanType(page, SEARCH_BOX, query);
		await humanPause(200, 600); // kurze Pause vor Enter
		await page.keyboard.press("Enter");
		await page.waitForURL(/\/search\?/, { timeout: 15_000 }).catch(() => {});
		// Falls Google trotzdem auf der Startseite geblieben ist: Fallback.
		if (!page.url().includes("/search")) {
			await goToResultsViaUrl(page, query, hl);
		}
	} else {
		await goToResultsViaUrl(page, query, hl);
	}
}

/** Schwellen des SERP-Renderbarkeits-Checks (L3): Poll-Raster + Cap. */
const SERP_RENDER_POLL_MS = 150;
const SERP_RENDER_CAP_MS = 2_000;

/**
 * Renderbarkeits-Check (L3): wurde auf der (Direkt-)Seite überhaupt ein
 * SERP gerendert? Pollt bis ~2 s Cap auf h3-Treffer-Anker ODER
 * yuRUbf-Trefferblöcke. true = SERP da (Direkt-URL erfolgreich);
 * false = nichts Renderbares (Consent-/Interstitial-Seite → Human-Fallback).
 */
async function serpRendered(page: Page): Promise<boolean> {
	const deadline = Date.now() + SERP_RENDER_CAP_MS;
	while (Date.now() < deadline) {
		const rendered = await page.evaluate(
			() =>
				document.querySelectorAll(
					'a[href] h3, a[href] [role="heading"][aria-level="3"], div.yuRUbf',
				).length,
		);
		if (rendered > 0) return true;
		await page.waitForTimeout(SERP_RENDER_POLL_MS);
	}
	return false;
}

/** Fallback/neben Primary: Direkt-Navigation auf die Ergebnis-Seite. */
async function goToResultsViaUrl(page: Page, query: string, hl: string): Promise<void> {
	const url = `https://www.google.com/search?q=${encodeURIComponent(query)}&hl=${encodeURIComponent(hl)}&num=20`;
	await page.goto(url, { waitUntil: "domcontentloaded" });
	await handleConsentPage(page);
}

/**
 * Captcha-Erkennung + Recovery-Ladder:
 *  1. Früh prüfen (URL ODER reCAPTCHA-Frame auf der Seite)
 *  2. Menschliche Checkbox-Lösung versuchen (captcha.ts)
 *  3. Ein Neustart der Suche auf frischer Seite
 *  4. Erst dann CaptchaError
 */
async function assertNoCaptchaPage(page: Page): Promise<void> {
	if (!(await detectCaptchaPrompt(page))) return;

	// Versuch 1: menschliche Lösung auf dieser Seite.
	try {
		await resolveCaptchaPrompt(page);
		await page.waitForSelector("#search, #rso", { timeout: 15_000 }).catch(() => {});
		if (!(await detectCaptchaPrompt(page))) return;
	} catch {
		// CaptchaError von resolveCaptchaPrompt -> Neustart-Versuch unten
	}

	// Versuch 2: Seite neu aufmachen und die Suche wiederholen (einmalig).
	await humanPause(2_000, 4_000); // wie ein Mensch, der kurz nachdenkt
	const query = new URL(page.url()).searchParams.get("q");
	if (query) {
		await goToResultsViaUrl(page, query, "de");
		if (!(await detectCaptchaPrompt(page))) {
			try {
				await resolveCaptchaPrompt(page);
			} catch {
				// durchgereicht unten
			}
		}
	}

	if (await detectCaptchaPrompt(page)) {
		throw new CaptchaError(
			"Google-Prüfung auch nach menschlichem Klick + Neustart nicht gelöst.",
		);
	}
}

/** Captcha-Prüfung an der URL (für aiSearch.ts, das die Seite selbst führt). */
export function assertNoCaptcha(url: string): void {
	if (/google\.[a-z.]+\/sorry\//i.test(url) || /[?&]captcha/i.test(url)) {
		throw new CaptchaError();
	}
}

/** Diagnose-Artefakte: Screenshot + URL/Text + HTML-Snapshot bei jedem Suchfehler. */
async function saveDiagnostics(page: Page, err: unknown, query: string): Promise<void> {
	try {
		const fs = await import("node:fs");
		const dir = ARTIFACT_DIR;
		fs.mkdirSync(dir, { recursive: true });
		const stamp = new Date().toISOString().replace(/[:.]/g, "-");
		const html = await page.content().catch(() => "");
		if (html) {
			fs.writeFileSync(path.join(dir, `error-${stamp}.html`), html);
			// Zusätzlich als Snapshot ablegen, damit debug-dom/offline ihn findet.
			void saveSnapshot(query, html);
		}
		await page.screenshot({ path: path.join(dir, `error-${stamp}.png`), fullPage: false });
		fs.writeFileSync(
			path.join(dir, `error-${stamp}.txt`),
			`URL: ${page.url()}\nFehler: ${err instanceof Error ? err.message : String(err)}`,
		);
		searchLog(`[diagnose] Screenshot + URL in test-artifacts/ gespeichert (error-${stamp}.png)`);
	} catch {
		// Diagnose darf den Originalfehler nie verdecken
	}
}

/** processes sauberes Beenden: Browser bei Prozessende schließen. */
export function registerShutdownHooks(): void {
	const cleanup = () => void closeBrowser();
	process.once("beforeExit", cleanup);
	process.once("SIGINT", () => {
		cleanup();
		process.exit(130);
	});
}