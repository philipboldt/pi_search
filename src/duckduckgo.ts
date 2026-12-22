import { newPage, scheduleIdleClose } from "./browser.js";
import { extractDdgSerp } from "./ddgDom.js";
import type { DeadlineController } from "./deadline.js";
import { GoogleSearchError } from "./errors.js";
import { PhaseTracker } from "./phases.js";
import { combinedSignal, makeStep, raceAbort } from "./runtime.js";
import type { DdgParseResult, DdgParseStats, DdgResult, TimeRange } from "./types.js";

/**
 * DuckDuckGo web search (additional engine, step D1 from plan-ddg-parallel.md).
 *
 * Source: `https://html.duckduckgo.com/html/?q=<query>` — server-rendered,
 * plain HTML without JS requirement and without API key (markup findings and
 * redirect format documented in the header of src/ddgDom.ts; the extraction
 * itself is the page.evaluate kernel extractDdgSerp).
 *
 * Run shape (deliberately leaner sibling of googleSearch(), D1 without
 * cache/warmup/goto phase — the parallel orchestration comes with D2):
 *   own page in the (warm) broker context via newPage() → goto with
 *   timeout → waitForSelector("div.result", natural cap 10 s) →
 *   page.evaluate(extractDdgSerp) → mapping onto DdgResult[] →
 *   page.close() ALWAYS in the finally.
 *
 * Graceful degrade instead of throw: the html.duckduckgo.com endpoint throttles
 * per IP address (after a few requests comes an HTTP 202 with
 * anomaly.js challenge — observed during the live verification 12/2026).
 * A challenge page has no `.result` blocks → the kernel reports
 * canary "drift" with 0 results as PARTIAL RESULT; only an empty query /
 * signal abort throws. D2 wires this into the engine section
 * (degraded note on canary=drift or 0 results).
 *
 * Signal abort (pattern from search.ts): step() checks the signal at every
 * phase; goto/waiting additionally run via raceAbort() against the signal —
 * on abort the page still flies cleanly shut in the finally.
 *
 * D2 wiring (plan-ddg-parallel.md, src/engines.ts):
 *  - `deadline`: shared DeadlineController instance from search.ts (common
 *    absolute budget, no own timer): goto/selector caps clamp onto the
 *    remaining budget; a remaining-budget AbortSignal (chained with the
 *    user signal via AbortSignal.any()) aborts goto → PARTIAL RESULT (0 results,
 *    canary drift) instead of throw. notePhase() reports cut-off ddg phases
 *    for the cutPhase note.
 *  - `tracker`: own PhaseTracker — phases ddg-navigate / ddg-wait /
 *    ddg-extract land in the engine section (phaseTimings), NOT in the
 *    top-level timing array (backwards compatibility of the reports).
 *  - `html`: raw HTML of the DDG page (before page.close()) — the snapshot
 *    stores it instead, if DDG ran alone as configured.
 *
 * Time filter (s3): `options.timeRange` (day|week|month|year) rides the
 * html endpoint as `&df=d|w|m|y` (ddgSearchUrl() — pure, testable).
 * Probe finding (12/2026): the SERP effect of df= is WEAK on the
 * server-rendered html endpoint (the ranking barely moves), but the
 * semantics are correct and the param rides along (verified on the wire
 * via the browser runner; a bare curl probe gets a 202 anomaly
 * challenge with AND without df — the browser profile is what counts) —
 * cheap and honest freshness signal, mirrored from Google tbs / Bing
 * filters.
 * Unknown/undefined at runtime → no param. Backlog (NOT wired): the DDG
 * news vertical (html.duckduckgo.com/news/ mangles the query; the
 * full-site vertical is JS-heavy).
 */

/** DDG endpoint (server-rendered HTML SERP; see module doc + ddgDom.ts). */
const DDG_ENDPOINT = "https://html.duckduckgo.com/html/";

/**
 * DDG html-endpoint time-filter value per TimeRange: day→d, week→w,
 * month→m, year→y. Unknown value (defensive, runtime only — the type is
 * closed) → undefined (no df param), mirroring bingTimeRangeFilter().
 */
function ddgTimeRangeFilter(timeRange: TimeRange | undefined): "d" | "w" | "m" | "y" | undefined {
	switch (timeRange) {
		case "day": return "d";
		case "week": return "w";
		case "month": return "m";
		case "year": return "y";
		default: return undefined;
	}
}

/**
 * DDG search URL (pure — testable without a browser): the html endpoint
 * with the encoded query + optional `&df=<d|w|m|y>` time filter
 * (timeRange set AND known). exactOptionalPropertyTypes: the df param is
 * only appended when the filter resolves.
 */
export function ddgSearchUrl(query: string, timeRange?: TimeRange): string {
	const df = ddgTimeRangeFilter(timeRange);
	return `${DDG_ENDPOINT}?q=${encodeURIComponent(query)}${df !== undefined ? `&df=${df}` : ""}`;
}
/** Timeout of the navigation (domcontentloaded; the page is plain). */
const GOTO_TIMEOUT_MS = 20_000;
/**
 * Natural cap for waitForSelector("div.result") (like SERP_SELECTOR_CAP_MS
 * in search.ts, only smaller: DDG renders server-side, there is no
 * lazy loading — 10 s are more than enough; a timeout is not an error,
 * the kernel reports drift/empty).
 */
const RESULT_SELECTOR_CAP_MS = 10_000;

export interface DuckDuckGoSearchOptions {
	/** The search query. */
	query: string;
	/** Maximum number of results (1–10, default 10; DDG delivers 10/page). */
	numResults?: number;
	/**
	 * Time filter (s3): maps onto the html-endpoint param `&df=d|w|m|y`
	 * (ddgSearchUrl(); probe finding: weak SERP effect, correct semantics —
	 * see module doc). Unknown/undefined → no param.
	 */
	timeRange?: TimeRange;
	/** Abort signal (e. g. Pi tool abort via Esc). */
	signal?: AbortSignal;
	/** Progress callback for the tool UI. */
	onProgress?: (message: string) => void;
	/**
	 * Hard deadline (D2): shared DeadlineController instance from search.ts
	 * (common absolute budget). goto/selector caps clamp onto the
	 * remaining budget; if the deadline runs over during goto/waiting, a
	 * PARTIAL RESULT comes (0 results, canary drift) instead of a throw —
	 * a user-signal abort on the other hand flies through.
	 */
	deadline?: DeadlineController;
	/**
	 * Phase tracker (D2): records ddg-navigate / ddg-wait / ddg-extract in
	 * the engine section (phaseTimings). Missing → no profiling.
	 */
	tracker?: PhaseTracker;
}

/** Result of a DDG search (D1 shape; D2 embeds it in EngineSearchSection). */
export interface DuckDuckGoSearchResponse {
	/** Results, positioned and capped at numResults. */
	results: DdgResult[];
	/** Selector canary of the extraction ("ok" | "drift"; see DdgParseStats). */
	canary: DdgParseStats["canary"];
	/** Diagnostic counters of the DOM extraction (entries/dropped/ads/canary). */
	stats: DdgParseStats;
	/** Wall-time of the run in milliseconds. */
	wallMs: number;
	/**
	 * Raw HTML of the DDG page (before page.close(); D2: the snapshot stores it,
	 * if DDG ran alone as configured). Empty on the deadline partial result
	 * (navigation was aborted).
	 */
	html: string;
}

/**
 * DuckDuckGo search: delivers the best organic results as
 * positioned list (ads filtered out) + diagnostics.
 */
export async function duckDuckGoSearch(
	opts: DuckDuckGoSearchOptions,
): Promise<DuckDuckGoSearchResponse> {
	const trimmed = opts.query.trim();
	if (!trimmed) throw new GoogleSearchError("Query darf nicht leer sein.");
	const numResults = Math.min(Math.max(opts.numResults ?? 10, 1), 10);

	const startedAt = Date.now();
	/** Report a step + check abort (S5/V5: step factory from runtime.ts). */
	const step = makeStep({ onProgress: opts.onProgress, signal: opts.signal });

	/** Wall-time since run start (for all return paths). */
	const wallMs = (): number => Date.now() - startedAt;
	/** Zero stats for the deadline partial result (navigation was aborted). */
	const zeroStats = (): DdgParseStats => ({ entries: 0, dropped: 0, ads: 0, canary: "drift" });
	/** End a phase + report it to the deadline (capped flag for the timing). */
	const endPhase = (name: string, capped: boolean): void => {
		opts.tracker?.end(name, capped);
		opts.deadline?.notePhase(name);
	};

	step("DuckDuckGo: Seite öffnen…");
	const page = await newPage();
	try {
		const url = ddgSearchUrl(trimmed, opts.timeRange);
		// User signal + remaining-budget deadline chained as ONE signal (D2):
		// raceAbort() breaks on either; the catch below tells them apart.
		const signal = combinedSignal(opts.signal, opts.deadline);

		// Phase ddg-navigate: cap onto the remaining budget; deadline overrun
		// → PARTIAL RESULT (the page never even arrived), user abort flies.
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

		// Phase ddg-wait: selector timeout is not an error (anomaly challenge,
		// empty SERP, deadline): the kernel runs anyway and reports
		// drift/empty. A signal abort on the other hand flies through.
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

		// Phase ddg-extract: the kernel runs after a deadline abort
		// AT LEAST once (partial result beats throw, as in search.ts).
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

// raceAbort() + step factory + combinedSignal() live since S5/V5 resp.
// A3 (plan-bing-ddg-ai.md) in src/runtime.ts — combinedSignal was pulled
// in there, so duckduckgo.ts and bing.ts import the same signal chaining
// (signature/message unchanged).