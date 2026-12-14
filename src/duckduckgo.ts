import { newPage, scheduleIdleClose } from "./browser.js";
import { extractDdgSerp } from "./ddgDom.js";
import { GoogleSearchError } from "./errors.js";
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

	step("DuckDuckGo: Seite öffnen…");
	const page = await newPage();
	try {
		const url = `${DDG_ENDPOINT}?q=${encodeURIComponent(trimmed)}`;
		await raceAbort(
			page.goto(url, { waitUntil: "domcontentloaded", timeout: GOTO_TIMEOUT_MS }),
			opts.signal,
		);

		step("DuckDuckGo: Treffer abwarten…");
		try {
			await raceAbort(
				page.waitForSelector("div.result", { timeout: RESULT_SELECTOR_CAP_MS }),
				opts.signal,
			);
		} catch (err) {
			// Selector-Timeout ist kein Fehler (Anomaly-Challenge, leeres SERP,
			// Deadline): der Kernel läuft trotzdem und meldet drift/leer.
			// Ein Signal-Abbruch dagegen fliegt durch (finally schließt die Page).
			if (opts.signal?.aborted && err instanceof GoogleSearchError) throw err;
		}

		step("DuckDuckGo: Treffer extrahieren…");
		const parsed: DdgParseResult = await page.evaluate(extractDdgSerp);

		const results = parsed.results.slice(0, numResults).map((r, i) => ({
			position: i + 1,
			title: r.title,
			url: r.url,
			snippet: r.snippet,
		}));
		return {
			results,
			canary: parsed.stats.canary,
			stats: parsed.stats,
			wallMs: Date.now() - startedAt,
		};
	} finally {
		await page.close().catch(() => {});
		scheduleIdleClose();
	}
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