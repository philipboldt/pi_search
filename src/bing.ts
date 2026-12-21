import { handleConsentPage, newPage, scheduleIdleClose } from "./browser.js";
import { extractBingSerp } from "./bingDom.js";
import { extractBingNewsSerp } from "./bingNewsDom.js";
import type { DeadlineController } from "./deadline.js";
import { GoogleSearchError } from "./errors.js";
import { PhaseTracker } from "./phases.js";
import { combinedSignal, makeStep, raceAbort } from "./runtime.js";
import { serpRelevance } from "./serp-quality.js";
import type {
	BingNewsParseResult, BingParseResult, BingParseStats, BingResult, TimeRange,
} from "./types.js";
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
  *
  * NEWS vertical (s2 — news-intent queries with options.timeRange):
  *  - `options.timeRange` set to a KNOWN value (day|week|month|year) → the
  *    run uses the Bing NEWS vertical `bing.com/news/search` instead of
  *    the web vertical: the web vertical serves topic/overview pages
  *    (spiegel/thema/vw …) with NO news module for news-intent queries
  *    (live probe, Dec 2026), the NEWS vertical serves real article cards
  *    (src/bingNewsDom.ts). timeRange unset/unknown-at-runtime → web
  *    vertical, unchanged (bingVertical()).
  *  - News URL: q + count=30 (same Turnstile bypass) + mkt/setlang —
  *    NO `filters=` param (the news vertical IS the freshness view;
  *    the qft sortbydate filter is unnecessary — the live probe shows
  *    date-ordered cards without it) and NO qs=ns (the filler rule is
  *    web-vertical specific → the retry is skipped for news, and
  *    bingDegradeNotes() skips the filler guard for news too).
  *  - loadBingSerpAttempt() switches per vertical: selector
  *    `div.news-card.newsitem` resp. `li.b_algo`, kernel
  *    extractBingNewsSerp resp. extractBingSerp. Phase names stay
  *    `bing-*` (navigate/wait/extract) for BOTH verticals.
  *  - Mapping (mapBingNewsResults): BingNewsResult → BingResult —
  *    snippet = the freshness label as-is („Vor 5 Stunden“; "" if the
  *    card carries none), source/publishedAgo ride along as optional
  *    fields (SearchResult does not declare them, but BingResult is
  *    structurally assignable and the fields survive JSON serialization
  *    into the engine section). News stats {entries, canary} normalize
  *    to BingParseStats (dropped/ads: 0 — not applicable).
  *  - Engine-section marker: response field `vertical` ("web"|"news")
  *    + the INFO note „bing: News-Vertical (timeRange=…)“ (built by
  *    bingDegradeNotes(), exempt from classifyStatus() like the /goto
  *    deferred notes — see src/status.ts NEWS_VERTICAL_NOTE_RE).
  *  - Degrade mirrors the web vertical: 0 news cards / drift canary →
  *    partial result (drift note „keine news-card-Blöcke“), the
  *    user-signal abort still flies through.
 */

/** Bing endpoint (DOM SERP; see module doc + bingDom.ts). */
const BING_ENDPOINT = "https://www.bing.com/search";
/**
  * Bing NEWS endpoint (NEWS vertical; see module doc + bingNewsDom.ts):
  * article cards for news-intent queries — the web vertical serves only
  * topic/overview pages there.
 */
const BING_NEWS_ENDPOINT = "https://www.bing.com/news/search";
/** Result selector of the NEWS vertical (mirror of "li.b_algo"). */
const NEWS_RESULT_SELECTOR = "div.news-card.newsitem";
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

/**
  * Bing vertical of a run (s2): "web" = bing.com/search (li.b_algo),
  * "news" = bing.com/news/search (news-card blocks). Derived from
  * timeRange (bingVertical()): a known timeRange → news, else web.
 */
export type BingVertical = "web" | "news";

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
	/**
	 * Vertical of the run (s2): "web" (bing.com/search) | "news"
	 * (bing.com/news/search, timeRange queries). The engine-section
	 * marker note („bing: News-Vertical (timeRange=…)“, built by
	 * bingDegradeNotes()) is derived from this field.
	 */
	vertical: BingVertical;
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
/**
  * Vertical decision (s2): a KNOWN timeRange → the NEWS vertical
  * (the vertical IS the freshness view); unset or unknown-at-runtime
  * (raw tool input, e. g. "fortnight") → the web vertical with NO
  * filters param (Google default rule, mirror of timeRangeToTbs()).
 */
export function bingVertical(timeRange: TimeRange | undefined): BingVertical {
	return bingTimeRangeFilter(timeRange) !== undefined ? "news" : "web";
}

/**
  * Build the Bing SERP direct URL (mirror of buildSearchUrl() from navigate.ts):
  * q + count=30 (Turnstile bypass, A0 finding §5.2) + mkt/setlang from
  * language. VERTICAL (s2, bingVertical()):
  *  - timeRange known → NEWS endpoint (bing.com/news/search): NO
  *    `filters=` param (the news vertical IS the freshness view — the
  *    qft sortbydate filter is unnecessary) and NO `qs=ns` (the filler
  *    rule is web-vertical specific; qsNs is ignored on this branch).
  *  - else → WEB endpoint (bing.com/search), unchanged: the timeRange
  *    `filters` value applies only when the vertical is web (a known
  *    timeRange never reaches this branch — defensive keep).
  * Deliberately www.bing.com (not bing.de) — an indulgent endpoint like
  * Google's.
 */
export function buildBingUrl(
	query: string,
		// `| undefined` explicitly: exactOptionalPropertyTypes — the runner
	// passes opts.language/opts.timeRange straight through.
	opts: {
		language?: string | undefined;
		timeRange?: TimeRange | undefined;
			/** Retry variant (s3): append `&qs=ns` (the only proven filler killer; web vertical only). */
		qsNs?: boolean | undefined;
	} = {},
): string {
	const params = new URLSearchParams({ q: query, count: TURNSTILE_BYPASS_COUNT });
	const { mkt, setlang } = bingMktFromLanguage(opts.language ?? "de");
	params.set("mkt", mkt);
	params.set("setlang", setlang);
	if (bingVertical(opts.timeRange) === "news") {
		// NEWS vertical: freshness comes from the vertical itself —
		// no filters=, no qs=ns (qsNs ignored by contract).
		return `${BING_NEWS_ENDPOINT}?${params.toString()}`;
	}
	const filter = bingTimeRangeFilter(opts.timeRange);
	if (filter !== undefined) params.set("filters", filter);
	if (opts.qsNs === true) params.set("qs", "ns");
	return `${BING_ENDPOINT}?${params.toString()}`;
}

/**
  * Map the NEWS-vertical kernel result → engine-section results (s2):
  * BingNewsResult → BingResult. Snippet decision: the freshness label
  * AS-IS („Vor 5 Stunden“ / „24.11.2026“; "" if the card carries none)
  * — the news cards have no snippet text, and the freshness label is
  * what the news vertical is FOR. Source + publishedAgo ride along as
  * optional fields (exactOptionalPropertyTypes: only written when
  * present); SearchResult does not declare them, but BingResult is
  * structurally assignable and the fields survive serialization into
  * the engine section.
 */
export function mapBingNewsResults(
	parsed: BingNewsParseResult,
	numResults: number,
): BingResult[] {
	return parsed.results.slice(0, numResults).map((r, i) => {
		const result: BingResult = {
			position: i + 1,
			title: r.title,
			url: r.url,
			snippet: r.publishedAgo ?? "",
		};
		if (r.source !== null) result.source = r.source;
		if (r.publishedAgo !== null) result.publishedAgo = r.publishedAgo;
		return result;
	});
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
	vertical: BingVertical,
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
	const resultSelector = vertical === "news" ? NEWS_RESULT_SELECTOR : "li.b_algo";
	try {
		await raceAbort(
			page.waitForSelector(resultSelector, { timeout: Math.max(1, waitCap) }),
			signal,
		);
	} catch (err) {
		if (opts.signal?.aborted && err instanceof GoogleSearchError) throw err;
	}
	endPhase("bing-wait", waitCap < RESULT_SELECTOR_CAP_MS);

	// Phase bing-extract: the kernel runs even after a deadline abort
	// AT LEAST once (partial result beats throw, as in search.ts).
	// Per vertical: the NEWS kernel (news-card blocks) resp. the WEB
	// kernel (li.b_algo); phase names stay bing-* for both.
	opts.tracker?.start();
	step("Bing: Treffer extrahieren…");
	const html = await page.content();
	if (vertical === "news") {
		const parsed: BingNewsParseResult = await page.evaluate(extractBingNewsSerp);
		opts.tracker?.end("bing-extract", (opts.deadline?.remainingMs() ?? 1) <= 0);
		opts.deadline?.notePhase("bing-extract");
		return {
			results: mapBingNewsResults(parsed, numResults),
			canary: parsed.stats.canary,
			// News stats {entries, canary} → BingParseStats: dropped/ads
			// do not apply on the news vertical (the kernel drops
			// URL-less cards internally, uncounted).
			stats: {
				entries: parsed.stats.entries,
				dropped: 0,
				ads: 0,
				canary: parsed.stats.canary,
			},
			html,
		};
	}
	const parsed: BingParseResult = await page.evaluate(extractBingSerp);
	opts.tracker?.end("bing-extract", (opts.deadline?.remainingMs() ?? 1) <= 0);
	opts.deadline?.notePhase("bing-extract");

	const results = parsed.results.slice(0, numResults).map((r, i) => ({
		position: i + 1,
		title: r.title,
		url: r.url,
		snippet: r.snippet,
	}));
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
	// Vertical (s2): known timeRange → NEWS vertical, else web.
	const vertical = bingVertical(opts.timeRange);
	let attempt = await loadBingSerpAttempt(page, url, opts, numResults, step, vertical);

	// Filler guard + qs=ns retry (s3, plan-bing-repair.md D): interesting
	// only on the first throw if it arrived at all (undefined =
	// deadline partial result of the navigation → drift note suffices).
	// WEB vertical ONLY (s2): the filler rule is web-vertical specific —
	// news article titles legitimately diverge from the query, and the
	// qs=ns filler killer was proven on bing.com/search.
	let qsNsRetry: BingQsNsRetry = "none";
	if (attempt !== undefined && vertical === "web") {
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
			const second = await loadBingSerpAttempt(page, retryUrl, opts, numResults, step, vertical);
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
		vertical,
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