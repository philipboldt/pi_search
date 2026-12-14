import { newPage, scheduleIdleClose } from "./browser.js";
import { extractDdgSerp } from "./ddgDom.js";
import type { DeadlineController } from "./deadline.js";
import { GoogleSearchError } from "./errors.js";
import { PhaseTracker } from "./phases.js";
import type { DdgParseResult, DdgParseStats, DdgResult } from "./types.js";

/**
 * DuckDuckGo-Websuche (Zusatz-Engine, Schritt D1 aus plan-ddg-parallel.md).
 *
 * Quelle: `https://html.duckduckgo.com/html/?q=<query>` — servergerendertes,
 * schlichtes HTML ohne JS-Pflicht und ohne API-Key (Markup-Befunde und
 * Redirect-Format im Kopf von src/ddgDom.ts dokumentiert; die Extraktion
 * selbst ist der page.evaluate-Kernel extractDdgSerp).
 *
 * Lauf-Form (bewusst schlanker Bruder von googleSearch(), D1 ohne
 * Cache/Warmup/Goto-Phase — die Parallel-Orchestrierung kommt mit D2):
 *   eigene Page im (warmen) Broker-Context via newPage() → goto mit
 *   Timeout → waitForSelector("div.result", natürliches Cap 10 s) →
 *   page.evaluate(extractDdgSerp) → Mapping auf DdgResult[] →
 *   page.close() IMMER im finally.
 *
 * Graceful Degrade statt Wurf: Die html.duckduckgo.com-Endpoint drosselt
 * IP-adressiert (nach wenigen Requests kommt ein HTTP 202 mit
 * anomaly.js-Challenge — bei der Live-Verifikation 12/2026 beobachtet).
 * Eine Challenge-Seite hat keine `.result`-Blöcke → der Kernel meldet
 * canary "drift" mit 0 Treffern als TEILERGEBNIS; erst ein leerer Query /
 * Signal-Abbruch wirft. D2 verdrahtet das in die Engine-Sektion
 * (degraded-Note bei canary=drift oder 0 Treffern).
 *
 * Signal-Abbruch (Muster aus search.ts): step() prüft das Signal an jeder
 * Phase; goto/warten laufen zusätzlich per raceAbort() gegen das Signal —
 * bei Abbruch fliegt die Page im finally trotzdem sauber zu.
 *
 * D2-Verdrahtung (plan-ddg-parallel.md, src/engines.ts):
 *  - `deadline`: geteilte DeadlineController-Instanz aus search.ts (gemeinsames
 *    Absolut-Budget, kein eigener Timer): goto/Selector-Caps klemmen aufs
 *    Rest-Budget; ein Rest-Budget-AbortSignal (per AbortSignal.any() mit dem
 *    User-Signal verkettet) bricht goto ab → TEILERGEBNIS (0 Treffer,
 *    canary drift) statt Wurf. notePhase() meldet überschnittene ddg-Phasen
 *    für die cutPhase-Note.
 *  - `tracker`: eigener PhaseTracker — Phasen ddg-navigate / ddg-wait /
 *    ddg-extract landen in der Engine-Sektion (phaseTimings), NICHT im
 *    Top-Level-Timing-Array (Rückwärtskompatibilität der Reports).
 *  - `html`: Roh-HTML der DDG-Seite (vor page.close()) — der Snapshot
 *    es speichert stattdessen, wenn DDG allein konfiguriert lief.
 */

/** DDG-Endpoint (servergerendertes HTML-SERP; s. Modul-Doc + ddgDom.ts). */
const DDG_ENDPOINT = "https://html.duckduckgo.com/html/";
/** Timeout der Navigation (domcontentloaded; die Seite ist schlicht). */
const GOTO_TIMEOUT_MS = 20_000;
/**
 * Natürliches Cap für waitForSelector("div.result") (wie SERP_SELECTOR_CAP_MS
 * in search.ts, nur kleiner: DDG rendert serverseitig, es gibt kein
 * Lazy-Loading — 10 s sind mehr als genug; ein Timeout ist kein Fehler,
 * der Kernel meldet drift/leer).
 */
const RESULT_SELECTOR_CAP_MS = 10_000;

export interface DuckDuckGoSearchOptions {
	/** Die Suchanfrage. */
	query: string;
	/** Maximale Anzahl Treffer (1–10, Standard 10; DDG liefert 10/Page). */
	numResults?: number;
	/** Abbruch-Signal (z. B. Pi-Tool-Abbruch via Esc). */
	signal?: AbortSignal;
	/** Fortschritts-Callback für die Tool-UI. */
	onProgress?: (message: string) => void;
	/**
	 * Hard Deadline (D2): geteilte DeadlineController-Instanz aus search.ts
	 * (gemeinsames Absolut-Budget). goto/Selector-Caps klemmen aufs
	 * Rest-Budget; läuft die Deadline in goto/warten über, kommt ein
	 * TEILERGEBNIS (0 Treffer, canary drift) statt eines Wurfs — ein
	 * User-Signal-Abbruch dagegen fliegt durch.
	 */
	deadline?: DeadlineController;
	/**
	 * Phase-Tracker (D2): verzeichnet ddg-navigate / ddg-wait / ddg-extract in
	 * der Engine-Sektion (phaseTimings). Fehlt → kein Profiling.
	 */
	tracker?: PhaseTracker;
}

/** Ergebnis einer DDG-Suche (D1-Form; D2 bettet sie in EngineSearchSection ein). */
export interface DuckDuckGoSearchResponse {
	/** Treffer, positioniert und auf numResults gecappt. */
	results: DdgResult[];
	/** Selector-Canary der Extraktion ("ok" | "drift"; s. DdgParseStats). */
	canary: DdgParseStats["canary"];
	/** Diagnose-Zähler der DOM-Extraktion (entries/dropped/ads/canary). */
	stats: DdgParseStats;
	/** Wall-Time des Laufs in Millisekunden. */
	wallMs: number;
	/**
	 * Roh-HTML der DDG-Seite (vor page.close(); D2: der Snapshot speichert es,
	 * wenn DDG allein konfiguriert lief). Leer beim Deadline-Teilergebnis
	 * (Navigation wurde abgebrochen).
	 */
	html: string;
}

/**
 * DuckDuckGo-Suche: liefert die besten organischen Treffer als
 * positionierte Liste (Ads aussortiert) + Diagnose.
 */
export async function duckDuckGoSearch(
	opts: DuckDuckGoSearchOptions,
): Promise<DuckDuckGoSearchResponse> {
	const trimmed = opts.query.trim();
	if (!trimmed) throw new GoogleSearchError("Query darf nicht leer sein.");
	const numResults = Math.min(Math.max(opts.numResults ?? 10, 1), 10);

	const startedAt = Date.now();
	/** Schritt melden + Abbruch prüfen (wie der step-Wrapper in search.ts). */
	const step = (msg: string) => {
		opts.onProgress?.(msg);
		if (opts.signal?.aborted) throw new GoogleSearchError("Abgebrochen (Signal).");
	};

	/** Wall-Time seit Lauf-Start (für alle Rückgabe-Pfade). */
	const wallMs = (): number => Date.now() - startedAt;
	/** Zero-Stats für das Deadline-Teilergebnis (Navigation wurde abgebrochen). */
	const zeroStats = (): DdgParseStats => ({ entries: 0, dropped: 0, ads: 0, canary: "drift" });
	/** Phase beenden + an die Deadline melden (capped-Flag fürs Timing). */
	const endPhase = (name: string, capped: boolean): void => {
		opts.tracker?.end(name, capped);
		opts.deadline?.notePhase(name);
	};

	step("DuckDuckGo: Seite öffnen…");
	const page = await newPage();
	try {
		const url = `${DDG_ENDPOINT}?q=${encodeURIComponent(trimmed)}`;
		// User-Signal + Rest-Budget-Deadline als EIN Signal verkettet (D2):
		// raceAbort() bricht bei beidem; der Catch unten unterscheidet.
		const signal = combinedSignal(opts.signal, opts.deadline);

		// Phase ddg-navigate: Cap aufs Rest-Budget; Deadline-Überschreitung
		// → TEILERGEBNIS (die Seite kam gar nicht erst an), User-Abbruch fliegt.
		opts.tracker?.start();
		const gotoCap = opts.deadline ? opts.deadline.phaseCap(GOTO_TIMEOUT_MS) : GOTO_TIMEOUT_MS;
		try {
			await raceAbort(
				page.goto(url, { waitUntil: "domcontentloaded", timeout: Math.max(1, gotoCap) }),
				signal,
			);
		} catch (err) {
			if (opts.signal?.aborted && err instanceof GoogleSearchError) throw err;
			endPhase("ddg-navigate", true);
			return {
				results: [],
				canary: "drift",
				stats: zeroStats(),
				wallMs: wallMs(),
				html: "",
			};
		}
		endPhase("ddg-navigate", gotoCap < GOTO_TIMEOUT_MS);

		// Phase ddg-wait: Selector-Timeout ist kein Fehler (Anomaly-Challenge,
		// leeres SERP, Deadline): der Kernel läuft trotzdem und meldet
		// drift/leer. Ein Signal-Abbruch dagegen fliegt durch.
		opts.tracker?.start();
		step("DuckDuckGo: Treffer abwarten…");
		const waitCap = opts.deadline ? opts.deadline.phaseCap(RESULT_SELECTOR_CAP_MS) : RESULT_SELECTOR_CAP_MS;
		try {
			await raceAbort(
				page.waitForSelector("div.result", { timeout: Math.max(1, waitCap) }),
				signal,
			);
		} catch (err) {
			if (opts.signal?.aborted && err instanceof GoogleSearchError) throw err;
		}
		endPhase("ddg-wait", waitCap < RESULT_SELECTOR_CAP_MS);

		// Phase ddg-extract: der Kernel läuft auch nach Deadline-Abbruch
		// WENDESTENS einmal (Teilergebnis schlägt Wurf, wie in search.ts).
		opts.tracker?.start();
		step("DuckDuckGo: Treffer extrahieren…");
		const parsed: DdgParseResult = await page.evaluate(extractDdgSerp);
		opts.tracker?.end("ddg-extract", (opts.deadline?.remainingMs() ?? 1) <= 0);
		opts.deadline?.notePhase("ddg-extract");

		const results = parsed.results.slice(0, numResults).map((r, i) => ({
			position: i + 1,
			title: r.title,
			url: r.url,
			snippet: r.snippet,
		}));
		const html = await page.content();
		return {
			results,
			canary: parsed.stats.canary,
			stats: parsed.stats,
			wallMs: wallMs(),
			html,
		};
	} finally {
		await page.close().catch(() => {});
		scheduleIdleClose();
	}
}

/**
 * User-Signal + Rest-Budget-Deadline zu EINEM Signal verkettet (D2):
 * AbortSignal.any() für raceAbort(); kein Deadline-Option → nur das
 * User-Signal (bzw. undefined). Ein bereits abgelaufenes Budget liefert
 * kein Timeout-Signal (der 1-ms-Cap in goto/waitForSelector fängt es ab).
 */
function combinedSignal(
	user: AbortSignal | undefined,
	deadline: DeadlineController | undefined,
): AbortSignal | undefined {
	const parts: AbortSignal[] = [];
	if (user) parts.push(user);
	if (deadline) {
		const remaining = deadline.remainingMs();
		if (remaining > 0) parts.push(AbortSignal.timeout(remaining));
	}
	if (parts.length === 0) return undefined;
	const only = parts.length === 1 ? parts[0] : undefined;
	return only ?? AbortSignal.any(parts);
}

/**
 * Playwright-Promise gegen ein AbortSignal racing (goto/waitForSelector
 * haben KEIN signal-Option): Abbruch → GoogleSearchError, die Page stirbt
 * im finally. Listener wird nach Lauf Ende wieder abgehängt.
 */
function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
	if (!signal) return promise;
	if (signal.aborted) return Promise.reject(new GoogleSearchError("Abgebrochen (Signal)."));
	return new Promise<T>((resolve, reject) => {
		const onAbort = () => reject(new GoogleSearchError("Abgebrochen (Signal)."));
		signal.addEventListener("abort", onAbort, { once: true });
		promise.then(resolve, reject).finally(() => {
			signal.removeEventListener("abort", onAbort);
		});
	});
}