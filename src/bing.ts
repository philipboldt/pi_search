import { handleConsentPage, newPage, scheduleIdleClose } from "./browser.js";
import { extractBingSerp } from "./bingDom.js";
import type { DeadlineController } from "./deadline.js";
import { GoogleSearchError } from "./errors.js";
import { PhaseTracker } from "./phases.js";
import { combinedSignal, makeStep, raceAbort } from "./runtime.js";
import { serpRelevance } from "./serp-quality.js";
import type { BingParseResult, BingParseStats, BingResult, TimeRange } from "./types.js";
import type { Page } from "playwright";

/**
  * Bing web search (third engine, step A3 of plan-bing-ddg-ai.md).
 *
  * Nearly 1:1 the DDG pattern (src/duckduckgo.ts): own page in the (warm)
  * broker context via newPage() → direct URL with goto → waitForSelector
  * (natural cap, timeout ≠ error) → page.evaluate(extractBingSerp) →
  * mapping to BingResult[] → page.close() ALWAYS in finally +
  * scheduleIdleClose().
 *
  * Source: `https://www.bing.com/search?q=<query>` — DOM SERP with 10×
  * `li.b_algo` blocks. Markup findings, URL decode (ck/a wrapper) and
  * ad markers live in src/bingDom.ts; here only the navigation part
  * (findings: test-artifacts/probe-bing.md):
 *
  *  - **Direct URL as primary path** (Bing needs no typing, like Google
  *    in balanced mode): `q` + `count=30` + `mkt`/`setlang` + optional
  *    `filters`.
  *  - **`count=30` ALWAYS included** (A0 finding §5.2/§7): the param is
  *    NOT a page-length control (always 10 hits), but the
  *    deterministic Cloudflare-Turnstile bypass — plain `?q=…` URLs
  *    sometimes land in the „Noch ein letzter Schritt" interstitial,
  *    `count=` URLs run through deterministically (~0.2–0.4 s).
  *  - **`mkt`/`setlang` from `language`** (A0 finding §7, derivation like
  *    glFromHl(), but simpler): "de" → mkt=de-DE + setlang=de,
  *    "en" → mkt=en-US + setlang=en; already regionalized ("de-AT") →
  *    carried over 1:1 (language lowercase, region uppercase).
  *  - **Time filter** `filters=ex1:"…"` (A0 finding §6, verified live
  *    via the toolbar links from #b_tween): day→ez1, week→ez2,
  *    month→ez3, year→ez5_<from>_<to> (Bing-internal day indices =
  *    Unix days; the probe on 2026-12-20 delivered ez5_20442_20807 =
  *    [today-365, today]). Underscore forms and the qft legacy form
  *    are ignored by Bing → discarded. Unknown values →
  *    NO filter (Google default rule). Effect on the organic
  *    top titles is demonstrably weak (finding §6) — carry along, but
  *    don't bet on a visible result change.
  *  - **Consent guard** (A0 finding §5.1): the bnp cookie banner appears
  *    only on the FIRST navigation of the browser session and persists
  *    afterwards — no forced click, but handleConsentPage() from
  *    browser.ts is the cheap guard and runs as a no-op when no
  *    banner is visible. The bigger hurdle is Turnstile (§5.2), which
  *    `count=` solves — not consent handling.
 *
  * Graceful degrade instead of throw (mirror of DDG): Turnstile wall / layout
  * drift deliver no `li.b_algo` blocks → the kernel reports canary
  * "drift" with 0 hits as a PARTIAL RESULT; a navigation timeout under
  * shared deadline (remaining-budget AbortSignal) likewise delivers a
  * partial result instead of a throw. A user-signal abort instead flies
  * through. A4/extension wires up the engine section (degraded note at
  * canary=drift or 0 hits); the runner reports the bare notes.
 *
  * D2 wiring (mirror of DDG, src/engines.ts + search.ts):
  *  - `deadline`: shared DeadlineController instance from search.ts
  *    (common absolute budget): goto/selector caps clamp to the
  *    remaining budget; notePhase() reports overrun phases for the
  *    cutPhase note.
  *  - `tracker`: own PhaseTracker — phases bing-navigate / bing-wait /
  *    bing-extract land in the engine section (phaseTimings), NOT in the
  *    top-level timing array (backward compatibility of the reports).
  *  - `html`: raw HTML of the Bing page (before page.close()) — the
  *    snapshot picks it reference-first from the engine slots (search.ts).
 *
  * qs=ns retry (s3, plan-bing-repair.md D):
  *  - if the filler guard (src/serp-quality.ts) detects the SERP-FILL state
  *    (≤ 1/3 of the top-3 titles query-related) and the remaining deadline
  *    sits above BING_RETRY_MIN_REMAINING_MS, runBingSerp() fires ONE
  *    second run with `&qs=ns` on the URL on THE SAME page (the only
  *    filler killer proven in s1: Q2/Q3 base=filler → qs=ns 3/3 relevant).
  *    Max 1 retry, no variant cartesian; below the floor (or a second
  *    run still filler) the filler note stands (degraded).
  *  - The retry status sits on the response as `qsNsRetry` ("none" |
  *    "attempted" | "skipped"); the notes (retry note + filler note with
  *    ratio of the second run) are built by bingDegradeNotes() in src/search.ts.
  *  - The retry runs INSIDE one EngineRun → the health store sees
  *    only the final result (filler AFTER retry = failure). Deliberate: one
  *    run = one Bing lane grading (plan-bing-repair.md D).
 */

/** Bing endpoint (DOM SERP; see module doc + bingDom.ts). */
const BING_ENDPOINT = "https://www.bing.com/search";
/** Timeout of the navigation (domcontentloaded; Bing renders fast). */
const GOTO_TIMEOUT_MS = 20_000;
/**
  * Natural cap for waitForSelector("li.b_algo") (mirror of DDG: 10 s —
  * Bing renders the hit blocks server-side in the DOM; a timeout is
  * no error, the kernel reports drift/empty).
 */
const RESULT_SELECTOR_CAP_MS = 10_000;
/**
  * `count` param value (A0 finding §5.2/§7): NOT a page-length control
  * (always 10 hits), but the deterministic Turnstile bypass —
  * every SERP URL always gets it along.
 */
const TURNSTILE_BYPASS_COUNT = "30";

/**
  * Remaining-deadline floor for the qs=ns retry (s3, plan-bing-repair.md D;
  * pattern: PAGE_BUDGET_FLOOR_MS in src/pagination.ts resp.
  * ASSIST_RETRY_MIN_REMAINING_MS in src/ddgAi.ts): the second run needs
  * goto (≤ 20 s cap, phase-capped) + wait + extract — under 12 s remaining
  * it is more risk than benefit → leave the filler note stand and
  * run through degraded (plan-bing-repair.md D, suggestion 12 s).
 */
export const BING_RETRY_MIN_REMAINING_MS = 12_000;

/**
  * Retry status of the run (on BingSearchResponse, see bingDegradeNotes()
  * in search.ts): "none" = no filler detected, "attempted" = filler
  * detected AND qs=ns retry fired (hits may come from the second
  * run), "skipped" = filler detected, but remaining deadline under
  * BING_RETRY_MIN_REMAINING_MS (retry not allowed).
 */
export type BingQsNsRetry = "none" | "attempted" | "skipped";

export interface BingSearchOptions {
		/** The search query. */
	query: string;
		/** Maximum number of hits (1–10, default 10; Bing delivers 10/page). */
	numResults?: number;
	/**
	  * Language/region parameter (mirror of SearchOptions.language, e.g.
	  * "de", "en", "de-AT") → `mkt`/`setlang` (A0 finding §7). Default "de".
	 */
	language?: string;
	/**
	  * Time filter → `filters=ex1:"ez…"` mapping (A0 finding §6);
	  * unknown/omitted → no filter.
	 */
	timeRange?: TimeRange;
		/** Abort signal (e.g. Pi tool abort via Esc). */
	signal?: AbortSignal;
		/** Progress callback for the tool UI. */
	onProgress?: (message: string) => void;
	/**
	  * Hard deadline (D2): shared DeadlineController instance from search.ts
	  * (common absolute budget). goto/selector caps clamp to the
	  * remaining budget; if the deadline overruns in goto/wait, a
	  * PARTIAL RESULT (0 hits, canary drift) comes instead of a throw — a
	  * user-signal abort instead flies through.
	 */
	deadline?: DeadlineController;
	/**
	  * Phase tracker (D2): records bing-navigate / bing-wait /
	  * bing-extract in the engine section (phaseTimings). Missing → no
	  * profiling.
	 */
	tracker?: PhaseTracker;
}

/** Result of a Bing search (A3 form; search.ts embeds it into an EngineSearchSection). */
export interface BingSearchResponse {
	/** Hits, positioned and capped to numResults. */
	results: BingResult[];
	/** Selector canary of the extraction ("ok" | "drift"; see BingParseStats). */
	canary: BingParseStats["canary"];
	/** Diagnostics counters of the DOM extraction (entries/dropped/ads/canary). */
	stats: BingParseStats;
	/**
	  * qs=ns retry status (s3): "none" | "attempted" | "skipped"
	  * (see BingQsNsRetry). Hits/canary/HTML come, for "attempted", from the
	  * SECOND run (unless it was cut off by the deadline).
	 */
	qsNsRetry: BingQsNsRetry;
		/** Wall time of the run in milliseconds. */
	wallMs: number;
	/**
	  * Raw HTML of the Bing page (before page.close()). Empty on the
	  * deadline partial result (navigation was aborted).
	 */
	html: string;
}

/**
  * Derive the language/region parameter for Bing (A0 finding §7, pattern
  * glFromHl() from navigate.ts, but simpler): already regionalized
  * `language` ("de-AT") → 1:1 (language lowercase, region uppercase); pure
  * language code → default region ("de"→DE, "en"→US, otherwise region
  * code = language code in uppercase — Bing interprets indulgently).
 */
export function bingMktFromLanguage(
	language: string,
): { mkt: string; setlang: string } {
	const parts = language.split("-");
	const lang = (parts[0] ?? "").toLowerCase();
	if (lang === "") return { mkt: "de-DE", setlang: "de" };
	if (parts.length > 1) {
		return { mkt: `${lang}-${(parts[1] ?? "").toUpperCase()}`, setlang: lang };
	}
	const DEFAULT_REGION: Record<string, string> = { de: "DE", en: "US" };
	const region = DEFAULT_REGION[lang] ?? lang.toUpperCase();
	return { mkt: `${lang}-${region}`, setlang: lang };
}

/**
  * timeRange → Bing `filters` value (A0 finding §6, verified live via the
  * toolbar links from #b_tween): day→ez1, week→ez2, month→ez3,
  * year→ez5_<from>_<to> with Bing-internal day indices (= Unix days from
  * 1970-01-01; the probe on 2026-12-20 delivered ez5_20442_20807 =
  * [today-365, today]). Unknown at runtime (e.g. raw input) →
  * undefined → the caller attaches NO filters param
  * (Google default rule, mirror of timeRangeToTbs()).
 */
export function bingTimeRangeFilter(
	timeRange: TimeRange | undefined,
): string | undefined {
	switch (timeRange) {
		case "day":
			return 'ex1:"ez1"';
		case "week":
			return 'ex1:"ez2"';
		case "month":
			return 'ex1:"ez3"';
		case "year": {
			const to = Math.floor(Date.now() / 86_400_000);
			return `ex1:"ez5_${to - 365}_${to}"`;
		}
		default:
			return undefined;
	}
}

/**
  * Build the Bing SERP direct URL (mirror of buildSearchUrl() from navigate.ts):
  * q + count=30 (Turnstile bypass, A0 finding §5.2) + mkt/setlang from
  * language + optional filters from timeRange. Deliberately www.bing.com
  * (not bing.de) — an indulgent endpoint like Google's.
 */
export function buildBingUrl(
	query: string,
		// `| undefined` explicitly: exactOptionalPropertyTypes — the runner
		// passes opts.language/opts.timeRange straight through.
	opts: {
		language?: string | undefined;
		timeRange?: TimeRange | undefined;
			/** Retry variant (s3): append `&qs=ns` (the only proven filler killer). */
		qsNs?: boolean | undefined;
	} = {},
): string {
	const params = new URLSearchParams({ q: query, count: TURNSTILE_BYPASS_COUNT });
	const { mkt, setlang } = bingMktFromLanguage(opts.language ?? "de");
	params.set("mkt", mkt);
	params.set("setlang", setlang);
	const filter = bingTimeRangeFilter(opts.timeRange);
	if (filter !== undefined) params.set("filters", filter);
	if (opts.qsNs === true) params.set("qs", "ns");
	return `${BING_ENDPOINT}?${params.toString()}`;
}

/**
  * Retry decision (s3, plan-bing-repair.md D): filler detection via the
  * guard (serpRelevance) + budget gate for the qs=ns retry.
 *
  * `remainingMs` = remaining budget of the shared deadline; undefined =
  * direct call without D2 → fixed budget, retry allowed (plan-bing-repair.md
  * D). Below the floor → "skipped" — the caller lets the filler note
  * stand (runs through degraded).
 */
export function bingQsNsRetryDecision(
	query: string,
	titles: string[],
	remainingMs: number | undefined,
): BingQsNsRetry {
	const rel = serpRelevance(query, titles);
		// Not filler (or not judgeable) → no retry needed:
	if (!rel.judgeable || rel.hits * 3 > rel.checked) return "none";
	if (remainingMs === undefined) return "attempted";
	return remainingMs >= BING_RETRY_MIN_REMAINING_MS ? "attempted" : "skipped";
}

/**
  * Result of a load+extraction run on a page (no wallMs —
  * the wall time belongs to the run, not to the throw).
 */
interface BingSerpAttempt {
	results: BingResult[];
	canary: BingParseStats["canary"];
	stats: BingParseStats;
	html: string;
}

/**
  * One load+extraction run on the GIVEN page: goto → consent guard
  * → selector wait → kernel → content(). Per-throw semantics (mirror of
  * the previous single path): a user-signal abort flies through; a
  * deadline overrun in goto delivers undefined (partial result: the
  * page never even arrived), in wait/extract a partial result with
  * drift/0 hits (partial result beats throw, as in search.ts).
 *
  * The qs=ns retry (s3) calls the same function with the variant URL —
  * same page type, same graceful-degrade rules.
 */
async function loadBingSerpAttempt(
	page: Page,
	url: string,
	opts: BingSearchOptions,
	numResults: number,
	step: (message: string) => void,
): Promise<BingSerpAttempt | undefined> {
		/** End phase + report to the deadline (capped flag for the timing). */
	const endPhase = (name: string, capped: boolean): void => {
		opts.tracker?.end(name, capped);
		opts.deadline?.notePhase(name);
	};

	step("Bing: Seite öffnen…");
	// User signal + remaining-budget deadline chained as ONE signal
	// (combinedSignal() from runtime.ts — same chaining as DDG):
	// raceAbort() breaks on both; the catch below distinguishes.
	const signal = combinedSignal(opts.signal, opts.deadline);

	// Phase bing-navigate: cap to the remaining budget; deadline overrun
	// → PARTIAL RESULT (the page never even arrived), user abort flies through.
	opts.tracker?.start();
	const gotoCap = opts.deadline ? opts.deadline.phaseCap(GOTO_TIMEOUT_MS) : GOTO_TIMEOUT_MS;
	try {
		await raceAbort(
			page.goto(url, { waitUntil: "domcontentloaded", timeout: Math.max(1, gotoCap) }),
			signal,
		);
	} catch (err) {
		if (opts.signal?.aborted && err instanceof GoogleSearchError) throw err;
		endPhase("bing-navigate", true);
		return undefined;
	}
	endPhase("bing-navigate", gotoCap < GOTO_TIMEOUT_MS);

	// Consent guard (A0 finding §5.1): the bnp cookie banner appears only
	// on the first navigation of the session and persists afterwards —
	// handleConsentPage() is the cheap guard (no-op without banner; the
	// selector list covers the bnp buttons via text/aria-label).
	await handleConsentPage(page);

	// Phase bing-wait: selector timeout is no error (Turnstile wall,
	// empty SERP, deadline): the kernel runs anyway and reports
	// drift/empty. A signal abort instead flies through.
	opts.tracker?.start();
	step("Bing: Treffer abwarten…");
	const waitCap = opts.deadline ? opts.deadline.phaseCap(RESULT_SELECTOR_CAP_MS) : RESULT_SELECTOR_CAP_MS;
	try {
		await raceAbort(
			page.waitForSelector("li.b_algo", { timeout: Math.max(1, waitCap) }),
			signal,
		);
	} catch (err) {
		if (opts.signal?.aborted && err instanceof GoogleSearchError) throw err;
	}
	endPhase("bing-wait", waitCap < RESULT_SELECTOR_CAP_MS);

	// Phase bing-extract: the kernel runs even after a deadline abort
	// AT LEAST once (partial result beats throw, as in search.ts).
	opts.tracker?.start();
	step("Bing: Treffer extrahieren…");
	const parsed: BingParseResult = await page.evaluate(extractBingSerp);
	opts.tracker?.end("bing-extract", (opts.deadline?.remainingMs() ?? 1) <= 0);
	opts.deadline?.notePhase("bing-extract");

	const results = parsed.results.slice(0, numResults).map((r, i) => ({
		position: i + 1,
		title: r.title,
		url: r.url,
		snippet: r.snippet,
	}));
	const html = await page.content();
	return { results, canary: parsed.stats.canary, stats: parsed.stats, html };
}

/**
  * Bing search on the GIVEN page: navigation/retry orchestration without
  * newPage()/close() shell. Exported for the wiring tests
  * (test/bing-retry.test.ts: injected page + route interception — the
  * broker path stays bingSearch()).
 */
export async function runBingSerp(
	page: Page,
	opts: BingSearchOptions,
): Promise<BingSearchResponse> {
	const trimmed = opts.query.trim();
	if (!trimmed) throw new GoogleSearchError("Query darf nicht leer sein.");
	const numResults = Math.min(Math.max(opts.numResults ?? 10, 1), 10);

	const startedAt = Date.now();
		/** Report step + check abort (S5/V5: step factory from runtime.ts). */
	const step = makeStep({ onProgress: opts.onProgress, signal: opts.signal });
		/** Wall time since run start (for all return paths). */
	const wallMs = (): number => Date.now() - startedAt;

	const url = buildBingUrl(trimmed, {
		language: opts.language,
		timeRange: opts.timeRange,
	});
	let attempt = await loadBingSerpAttempt(page, url, opts, numResults, step);

	// Filler guard + qs=ns retry (s3, plan-bing-repair.md D): interesting
	// only on the first throw if it arrived at all (undefined =
	// deadline partial result of the navigation → drift note suffices).
	let qsNsRetry: BingQsNsRetry = "none";
	if (attempt !== undefined) {
		qsNsRetry = bingQsNsRetryDecision(
			trimmed,
			attempt.results.map((r) => r.title),
			opts.deadline?.remainingMs(),
		);
		if (qsNsRetry === "attempted") {
			step("Bing: Filler-SERP → Retry mit &qs=ns…");
			const retryUrl = buildBingUrl(trimmed, {
				language: opts.language,
				timeRange: opts.timeRange,
				qsNs: true,
			});
			const second = await loadBingSerpAttempt(page, retryUrl, opts, numResults, step);
					// Second throw cut off by the deadline (undefined): the first
					// throw stands — partial-result semantics apply per throw.
			if (second !== undefined) attempt = second;
		}
	}

	return {
		results: attempt?.results ?? [],
		canary: attempt?.canary ?? "drift",
		stats: attempt?.stats ?? { entries: 0, dropped: 0, ads: 0, canary: "drift" },
		qsNsRetry,
		wallMs: wallMs(),
		html: attempt?.html ?? "",
	};
}

/**
  * Bing search: delivers the best organic hits as a positioned
  * list (ads filtered out) + diagnostics. Thin newPage()/close() shell
  * around runBingSerp() (retry orchestration) + scheduleIdleClose().
 */
export async function bingSearch(
	opts: BingSearchOptions,
): Promise<BingSearchResponse> {
	const page = await newPage();
	try {
		return await runBingSerp(page, opts);
	} finally {
		await page.close().catch(() => {});
		scheduleIdleClose();
	}
}