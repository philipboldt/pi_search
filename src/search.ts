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
	saveSnapshot, loadCachedResponse, cacheHitResponse, cacheFingerprint,
	DEFAULT_CACHE_TTL_MS, type CacheParams,
} from "./persist.js";
import { recordSearch } from "./stats.js";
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
	type BingSearchResponse, type BingQsNsRetry, type BingVertical,
} from "./bing.js";
import { serpRelevance } from "./serp-quality.js";
import {
	resolveGotoPhase, mapParsedResults,
	NUM_RESULTS_MAX, GOTO_PHASE1_CAP_MS, type GotoResolution,
} from "./goto.js";
import {
	parseEngines, orchestrateEngines,
	type EngineRunOutcome, type EngineRunner, type ParsedEngines,
} from "./engines.js";
import { createEngineHealthStore } from "./health.js";
import { rankConsensus } from "./consensus.js";
import {
	buildProviders, planProviders, runProvider,
	classifyFallback, runFallbackChain,
} from "./provider.js";
import {
	classifyStatus as classifyStatusLevel,
	buildRunNotes, bingNewsVerticalNote,
} from "./status.js";
import type { Page } from "playwright";
import type {
	EngineId, EngineSearchSection, SearchOptions, SearchResponse, SearchResult, ParsedSerp,
	TimeRange,
} from "./types.js";

/** Default total budget of a single search (L4, hard deadline). */
const DEFAULT_DEADLINE_MS = 15_000;
/** Natural cap for waitForSelector("#search, #rso") (L4: gets capped). */
const SERP_SELECTOR_CAP_MS = 20_000;
/** Latency between extraction attempts on empty parse (L2/L4). */
const EXTRACT_RETRY_MS = 2_500;

/**
  * S4/V4: NO compatibility re-exports here anymore — lifecycle
  * (registerShutdownHooks/waitForDeferredResolutions/getDeferredStats)
  * lives in src/lifecycle.ts, the Q2 status re-exports
  * (GOTO_DEFERRED_NOTE_RE, smoothCacheHitStatus/smoothCacheHitEngines,
  * Response-form classifyStatus → classifyStatusResponse) in
  * src/status.ts, the goto-mapping package (mapParsedResults/
  * phase1CandidateHrefs/NUM_RESULTS_MAX/GOTO_PHASE1_CAP_MS/
  * GotoResolution) in src/goto.ts — all consumers were in the repo and
  * got moved over (search.ts stays a pure search orchestrator).
 */

/** Everything the individual search phases share (pass-through object). */
interface SearchRun {
	query: string;
	numResults: number;
	hl: string;
	options: SearchOptions;
	/** Report step + check abort (Pi tool abort via Esc). */
	step: (msg: string) => void;
	/** Hard deadline (L4): remaining budget, phase caps, cutPhase note. */
	deadline: DeadlineController;
	/** Latency profiling (L1): phase array for phaseTimings. */
	tracker: PhaseTracker;
	/** Search start time (wall-time basis, L1). */
	startedAt: number;
	/** Param fingerprint for the snapshot stamp suffix (s4, persist.ts). */
	cacheKey: string;
}

/**
  * Google web search: returns the best results as a JSON structure plus
  * the summary from the Google AI search (AI Overview).
  *
  * Orchestration flow (phases see below, details in the specialist modules):
  *   cache → connect → warmup → [engine runs in parallel, D2] → snapshot
  *   (+ deferred job, fire-and-forget).
  * Engine orchestration (D2, src/engines.ts): options.engines (default
  * ["google"]) is parsed; google + ddg + bing (plan-bing-ddg-ai.md,
  * Bing runner registered in A3) run in parallel via Promise.allSettled
  * (each with its own page in the same broker context). Google remains
  * the reference engine (top-level results/aiSummary/status + throw on
  * failure); without google the reference rule from engines.ts
  * referenceEngine() applies: first element of the engines list. A
  * non-reference failure only degrades (status note on the reference
  * section). Engine phases (ddg-/bing-prefix) land in their own section
  * array; the top-level timing array stays Google-dominated (backward
  * compatibility of the reports). Deadline strategy: ONE shared
  * DeadlineController instance (shared absolute budget — DDG gets the
  * remaining budget, caps + notePhase), the DDG tracker is its own.
  * Navigation strategy (stealth modes, L3) in navigate.ts; hard
  * deadline (L4, options.deadlineMs, default 15 s) in deadline.ts —
  * an overrun phase → PARTIAL RESULT with a status note instead of a
  * throw; latency profiling (L1) in phases.ts (phaseTimings/wallTimeMs
  * on the response object, measurement basis for tools/bench-latency.ts).
  * No global lock (S6): every search gets its own page in the (warm)
  * broker context – 18 parallel searches = 18 pages. The setup
  * (connect/launch) is guarded by the connect singleton in browser.ts;
  * the throttle is handled by the runner via stagger. The search run
  * deliberately holds no global state – all run state lives in local variables.
 */
export async function googleSearch(
	query: string,
	options: SearchOptions = {},
): Promise<SearchResponse> {
	const trimmed = query.trim();
	if (!trimmed) throw new GoogleSearchError("Query darf nicht leer sein.");

	const numResults = Math.min(Math.max(options.numResults ?? 10, 1), NUM_RESULTS_MAX);
	const hl = options.language ?? "de";
	/** Report step + check abort (S5/V5: step factory from runtime.ts). */
	const step = makeStep({ onProgress: options.onProgress, signal: options.signal });

	const startedAt = Date.now();
	const tracker = new PhaseTracker();

	// Parse the engines option (D2): default DEFAULT_ENGINES
	// (["google","duckduckgo","bing"]); duplicates/unknown values filtered
	// out; empty after filtering → fallback + status note. Parsed BEFORE
	// the cache check so the stats entry (src/stats.ts) can carry the
	// effective engines list on ALL paths — cache hit included.
	const enginesParsed = parseEngines(options.engines);

	// Param-aware cache key (s4): the RESULT-RELEVANT params fingerprint
	// into the snapshot stamp suffix (persist.ts cacheFingerprint) — a
	// cache hit must match the REQUESTED params, otherwise a google-only
	// week entry got served for an all-engines consensus run of the same
	// query. Engines: effective (parsed) list, order-irrelevant (sorted
	// in the fingerprint); numResults normalized; timeRange/ranking as
	// requested (unset → canonical defaults).
	const cacheParams: CacheParams = {
		engines: enginesParsed.engines,
		numResults,
		timeRange: options.timeRange,
		ranking: options.ranking,
	};
	const cacheKey = cacheFingerprint(cacheParams);

	// Stats (src/stats.ts): constant entry context for all three call
	// sites (cache hit / success / error) — raw query, effective options,
	// normalized numResults, origin ("tool" default; "command" from
	// /psearch via SearchOptions.source) and the search start (ts).
	const statsBase = {
		query,
		options,
		numResults,
		source: options.source ?? "tool",
		startedAtMs: startedAt,
	};

	// Cache: serve a fresh stored response directly (24 h TTL
	// default, 0 = always fresh; upgradeSnapshot() already carries
	// the deep links in the JSON). Response path (slice + smoothing +
	// "cache" phase): persist.cacheHitResponse() (S2/V2). Stats
	// (cache-hit path): minimal entry — cacheHit: true, no perEngine
	// detail (the hotpath stays cheap).
	const cached = await loadCachedResponse(
		trimmed, options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS, cacheParams,
	);
	if (cached) {
		step("Aus dem Cache…");
		const response = cacheHitResponse(cached, numResults, Date.now() - startedAt, tracker);
		await recordSearch({ ...statsBase, engines: enginesParsed.engines, response, cacheHit: true });
		return response;
	}

	const run: SearchRun = {
		query: trimmed, numResults, hl, options, step,
		deadline: createDeadline(options.deadlineMs ?? DEFAULT_DEADLINE_MS),
		tracker,
		startedAt,
		cacheKey,
	};

	// Engine-phase state for the ERROR path (stats): runEnginePhases()
	// mirrors the sections + the failing reference engine into here,
	// so the catch below can record whatever is known at throw time.
	const state: EnginePhaseState = { sections: {}, failedEngine: null };

	try {
		const response = await runEnginePhases(run, enginesParsed, state);
		// Stats (success path): after the deferred start — the entry
		// carries the final (deferred-aware) response. Writer errors
		// never flip the search (src/stats.ts swallows + logs).
		await recordSearch({ ...statsBase, engines: enginesParsed.engines, response });
		return response;
	} catch (err) {
		// Stats (error path): captcha/wall/parser throw — failed: true
		// + whatever engine info is known at throw time.
		await recordSearch({
			...statsBase,
			engines: enginesParsed.engines,
			failure: {
				error: err instanceof Error ? err : new Error(String(err)),
				sections: state.sections,
				...(state.failedEngine !== null ? { failedEngine: state.failedEngine } : {}),
			},
		});
		throw err;
	}
}

/**
  * Engine-phase state of a search run, visible to the error path
  * (stats wiring): runEnginePhases() mirrors the engine sections and
  * the failing reference engine into here whenever they change, so the
  * catch in googleSearch() records whatever is known at throw time.
 */
interface EnginePhaseState {
	/** Engine sections known so far ({} before the orchestration). */
	sections: Partial<Record<EngineId, EngineSearchSection>>;
	/** Engine that threw (reference failure) — null when unknown. */
	failedEngine: EngineId | null;
}

/**
  * Engine phases of a search run (everything after the cache check):
  * connect/warmup → parallel engine runs (D2) → provider layer (R8) →
  * fallback auto-switch (R8a) → status notes → response assembly →
  * ranking (R8b) → snapshot + deferred job → timings. Extracted from
  * the former googleSearch() tail (stats wiring): the success and
  * error call sites of recordSearch() stay thin in googleSearch().
  * The orchestration comments travel with the code.
  */
async function runEnginePhases(
	run: SearchRun,
	enginesParsed: ParsedEngines,
	state: EnginePhaseState,
): Promise<SearchResponse> {
	// Browser infrastructure (connect/warmup) runs ONCE before the
	// engine runs — it belongs to the top-level (Google) timing
	// array, not into an engine section.
	await connectPhase(run);
	await warmupPhase(run);

	// Engine runs (D2): runners register here, merge rules live in
	// engines.ts (testable with stub runners). Slots (object holders
	// instead of `let`, TS narrowing across closures): the snapshot
	// needs the Google HTML + goto pending (or the HTML of the
	// reference engine, when google didn't run — ddgSlot/bingSlot since D2/A3).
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

	// R8 (plan-r6-r8.md part 1): SearchProvider layer over engines.ts —
	// weights, engine health cooldowns (.cache/engine-health.json) and
	// the fallback auto-switch. planProviders() skips providers in
	// cooldown BEFORE orchestrateEngines(); orchestrateEngines() still
	// gets runners — wrapped with health via runProvider() (the
	// fallback follow-up uses the same wrapper, so every trip records
	// identically).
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
	/** Reference run (google wall/captcha/0 results) — trigger input. */
	let refError: Error | null = null;
	try {
		const orch = await orchestrateEngines(plan.active, orchestrateRunners);
		sections = orch.sections;
		reference = orch.reference;
		state.sections = sections;
	} catch (err) {
		// orchestrateEngines throws ONLY on reference failure — R8a:
		// don't rethrow right away, but classify the fallback trigger
		// (fallback: false ⇒ hard throw path as before).
		refError = err instanceof Error ? err : new Error(String(err));
		sections = {};
		reference = plan.reference;
		state.sections = sections;
	}

	// R8a: fallback auto-switch (plan-r6-r8.md part 1.3): trigger →
	// FALLBACK_ORDER (bing → duckduckgo) within the remaining budget;
	// promote-if-successful; first follow-up run with ≥1 result becomes
	// the new reference. Default: true when google is configured
	// (fallback: false = previous hard throw path for comparison runs).
	const fallbackEnabled = run.options.fallback ?? enginesParsed.engines.includes("google");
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
			state.sections = sections;
		} else if (refError !== null) {
			// All fallbacks failed → previous throw behavior. Stats
			// (error path): the reference engine died — record it.
			state.failedEngine = reference;
			throw refError;
		}
	}

	// Cooldown skip notes + fallback note on the reference section
	// (order = run order: cooldown skips ran before the
	// orchestration, the fallback after). Reclassify the level
	// (classifyStatus: real partial-failure notes → degraded).
	const refSection = sections[reference];
	if (refSection !== undefined) {
		const skipNotes = plan.skipped.map((s) => s.note);
		if (skipNotes.length > 0 || fallbackNotes.length > 0) {
			refSection.status.notes.push(...skipNotes, ...fallbackNotes);
			refSection.status.level = classifyStatusLevel(refSection.status.notes);
		}
	}

	// Engines-option fallback note (D2): only visible as a partial-failure
	// note when google fills the reference (on ddg-only the filter
	// practically never kicks in — "duckduckgo" is valid).
	if (enginesParsed.fallbackNote !== undefined && reference === "google") {
		const section = sections.google;
		if (section) {
			section.status.notes.push(enginesParsed.fallbackNote);
			// Q2: reclassify the level (fallback note is a real
			// partial-failure indicator → degraded; pure deferred notes alone
			// wouldn't flip the level anymore).
			section.status.level = classifyStatusLevel(section.status.notes);
		}
	}

	// Top-level assignment (D2): the reference section fills
	// results/aiSummary/status; Google fills top-level (aiSummary
	// present there), ddg-only → DDG fills top-level (aiSummary
	// null). Source stays "google" (tool identity, not engine
	// identity). (reference never throws: a reference failure was
	// either promoted via the fallback above or rethrown via
	// throw refError → section stands.)
	const response: SearchResponse = {
		query: run.query,
		results: refSection?.results ?? [],
		aiSummary: reference === "google" ? (refSection?.aiSummary ?? null) : null,
		searchedAt: new Date().toISOString(),
		source: "google",
		status: refSection?.status ?? { level: "degraded", notes: [] },
		engines: sections,
	};

	// R8b consensus ranking (plan-r6-r8.md part 1.4): options.ranking ===
	// "consensus" → top-level results = list merged across all engine
	// sections (src/consensus.ts rankConsensus: URL dedupe via canonicalUrl,
	// score = weight sum + consensus bonus, domain cap as reorder pass,
	// foundIn per result). Default "reference" (backward compatibility).
	// Before saveSnapshot(), so the cache snapshot carries the ranked result;
	// the per-engine sections stay unchanged.
	if (run.options.ranking === "consensus") {
		response.results = rankConsensus(sections, run.numResults).map((r, i) => ({
			position: i + 1,
			title: r.title,
			url: r.url,
			snippet: r.snippet,
			foundIn: r.foundIn,
		}));
		response.ranking = "consensus";
	}

	// Phase "snapshot" (D2): save snapshot + cache JSON (must never fail;
	// the jsonPath travels into the deferred job — upgradeSnapshot() writes
	// the deep links into exactly this JSON later; DDG/Bing URLs are already
	// plaintext, need NO goto upgrade). HTML source reference-first (A3,
	// consistent with the reference rule: the reference fills top-level):
	// sections[reference] provides the html; if the reference fails (or
	// provides no html), the fallback google > duckduckgo > bing kicks in.
	// Deferred job (S6): let held /goto tokens mature non-blocking
	// (fire-and-forget). Wall time + phase breakdown (L1) get attached
	// only HERE, so saveSnapshot() doesn't write them into the cache JSON
	// already.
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
	const saved = await saveSnapshot(run.query, snapshotHtml, response, run.cacheKey);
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

/** Google runner result (D2): outcome + snapshot/deferred ingredients. */
interface GoogleEngineRun extends EngineRunOutcome {
	/** Raw HTML of the SERP page (for saveSnapshot). */
	html: string;
	/** Goto resolution (deferred job needs pending list + href→target map). */
	goto: GotoResolution;
}

/**
  * Google engine run (D2): the previous googleSearch() flow from
  * "open browser" — own page, navigate → serp → extract → goto →
  * assemble. Diagnostics on a run stay as before
  * (saveDiagnostics); phase timings land in the TOP-LEVEL tracker
  * (run.tracker), the section phaseTimings is the same live array.
 */
async function googleEngineRun(run: SearchRun): Promise<GoogleEngineRun> {
	run.step("Browser öffnen…");
	const page = await newPage();
	try {
		await navigatePhase(run, page);
		await serpPhase(run, page);
		const parsed = await extractPhase(run, page);
		// R6 pagination (plan-r6-r8.md part 2): options.pages > 1 →
		// further SERP pages via ?start=10/20 (stride 10) on
		// THE SAME page; budget rule, URL dedupe and page-2+-degrade
		// live in src/pagination.ts (src/paginatePhase).
		const paginated = await paginatePhase(run, page, parsed);
		const goto = await gotoPhase(run, paginated.parsed);
		// Combined extraction (L5): the AI summary already came in the
		// same page.evaluate as the results (phase "ai" drops out).
		// R6: pagination notes (page-2+-degrade/budget-skip) travel
		// ahead of the buildRunNotes (order = run order).
		const assembled = await assembleResults(
			run, page, paginated.parsed, goto, paginated.notes,
		);
		return {
			results: assembled.results,
			aiSummary: parsed.aiSummary,
			// Q2: notes → level happens in orchestrateEngines() (that's
			// where the section is built; deferred-only notes don't degrade).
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
  * DDG engine run (D2): duckDuckGoSearch() with a SHARED deadline
  * (remaining budget) and its OWN PhaseTracker (ddg-*-phases in the
  * section). onProgress passes through unfiltered (prefix "DuckDuckGo:"
  * already in the text). Graceful-degrade notes: canary drift, 0 results, unresolvable URLs.
  * Time filter (s3): options.timeRange rides the html endpoint as
  * `&df=d|w|m|y` (duckduckgo.ts ddgSearchUrl; weak SERP effect, correct
  * semantics — news vertical stays backlog).
 */
async function ddgEngineRun(run: SearchRun): Promise<EngineRunOutcome & { html: string }> {
	const tracker = new PhaseTracker();
	const res = await duckDuckGoSearch({
		query: run.query,
		numResults: run.numResults,
		deadline: run.deadline,
		tracker,
		// exactOptionalPropertyTypes: only write timeRange/signal/onProgress
		// when set (DuckDuckGoSearchOptions declares them without |undefined).
		...(run.options.timeRange !== undefined ? { timeRange: run.options.timeRange } : {}),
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
		// DdgResult → SearchResult: structurally identical (position is
		// already mapped sequentially from 1 in duckDuckGoSearch()).
		results: res.results,
		notes,
		phaseTimings: tracker.timings,
		wallTimeMs: res.wallMs,
		html: res.html,
	};
}

/**
  * Degrade notes of the Bing engine run (S2, plan-bing-repair.md B/C):
  * extracted as a pure function so the filler guard is testable offline
  * (test/serp-quality.test.ts) — the browser kernel stays bingSearch().
 *
  *  1. canary drift (Turnstile wall/selector drift) OR 0 results
  *    (previous path, unchanged),
  *  2. NEW: filler guard (src/serp-quality.ts) over the parsed top
  *    titles: ≤ 1/3 of the top-3 titles matches a query term →
  *    note „bing: Filler-SERP erkannt (n/3 Top-Titel ohne Query-Bezug)".
  *    The wording carries the regex anchor „Filler-SERP" from
  *    ZERO_HIT_DRIFT_RE (provider.ts) — so classifyFallback()
  *    ("degraded: <note>" → fallback trigger) AND outcomeFailureReason()
  *    (→ health-store failure count, threshold 2 → cooldown) see the
  *    filler as a failure. The section gets raised to degraded
  *    automatically via classifyStatus() (non-deferred note) — no own level path.
 *
  *  2b. NEW (s3, qs=ns-retry): the third argument `qsNsRetry` (from
  *    bingSearch()/runBingSerp()) steers the retry notes — only when
  *    the (possibly second) run is still filler:
  *    - "attempted": retry note BEFORE the filler note (the ratio
  *      comes from the SECOND run); clean second run → no note, good
  *      results;
  *    - "skipped": budget note + filler note (remaining deadline under
  *      BING_RETRY_MIN_REMAINING_MS, no second run allowed).
  *    Both retry wordings carry the regex anchor „Filler-SERP" from
  *    ZERO_HIT_DRIFT_RE (provider.ts) — same failure semantics as the
  *    plain filler note. On canary=drift/0-results after the retry,
  *    drift/0-results keep priority (no retry note).
  *  2c. NEW (s2, news vertical): `vertical` (4th argument, from
  *    BingSearchResponse.vertical) — "news" (timeRange query): the
  *    marker INFO note \"bing: News-Vertical (timeRange=…)\" lands FIRST
  *    (exempt from classifyStatus(), see NEWS_VERTICAL_NOTE_RE in
  *    status.ts — the level stays "ok"), the drift note names the
  *    news-card selector, and the filler guard is SKIPPED (the filler
  *    rule is web-vertical specific — news article titles legitimately
  *    diverge from the query; the qs=ns retry is skipped runner-side
  *    too). 5th argument `timeRange` (only read on vertical="news").
  *  3. dropped-Note unchanged (digit-boundary lookbehind in
  *    ZERO_HIT_DRIFT_RE covers „10 Treffer … verworfen").
 */
export function bingDegradeNotes(
	query: string,
	res: Pick<BingSearchResponse, "canary" | "results" | "stats">,
	qsNsRetry: BingQsNsRetry = "none",
	/** Vertical of the run (s2): "news" → marker note + news drift wording + no filler guard. */
	vertical: BingVertical = "web",
	/** timeRange (s2): only read on vertical="news" — the marker note carries it. */
	timeRange: TimeRange | undefined = undefined,
): string[] {
	const notes: string[] = [];
	if (vertical === "news" && timeRange !== undefined) {
		// Marker note (INFO — exempt from classifyStatus() via
		// NEWS_VERTICAL_NOTE_RE): the bing section came from the NEWS
		// vertical (timeRange query). First note, level stays "ok".
		notes.push(bingNewsVerticalNote(timeRange));
	}
	if (res.canary === "drift") {
		notes.push(
			vertical === "news"
				? "bing: Selector-Drift oder Turnstile-Wall (keine news-card-Blöcke)"
				: "bing: Selector-Drift oder Turnstile-Wall (keine li.b_algo-Blöcke)",
		);
	} else if (res.results.length === 0) {
		notes.push("bing: 0 Treffer extrahiert");
	} else if (vertical === "web") {
		// Filler guard: only interesting with parsed results (drift/0
		// results are already reported; < FILLER_MIN_TITLES titles leaves
		// the guard nothing to judge → serpRelevance judgeable: false).
		// WEB vertical only (s2): news article titles legitimately
		// diverge from the query — no filler judgement on news cards.
		const rel = serpRelevance(query, res.results.map((r) => r.title));
		const filler = rel.judgeable && rel.hits * 3 <= rel.checked;
		// Retry notes (s3): only when the (possibly second) run is still
		// filler — clean second run → no note (good results).
		// "skipped" is by construction only set on filler; the filler
		// query also secures the attempted case.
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
  * Bing engine run (A3): bingSearch() with a SHARED deadline
  * (remaining budget) and its OWN PhaseTracker (bing-*-phases in the
  * section). onProgress passes through unfiltered (prefix "Bing:"
  * already in the text). Graceful-degrade notes: canary drift (Turnstile wall/selector drift),
  * 0 results, filler SERP (s2), unresolvable URLs — mirror of ddgEngineRun().
  * Vertical (s2): timeRange queries run the NEWS vertical —
  * BingSearchResponse.vertical ("web"|"news") + timeRange flow into
  * bingDegradeNotes() (marker note + news drift wording, no filler guard).
 */
async function bingEngineRun(run: SearchRun): Promise<EngineRunOutcome & { html: string }> {
	const tracker = new PhaseTracker();
	const res = await bingSearch({
		query: run.query,
		numResults: run.numResults,
		language: run.hl,
		// exactOptionalPropertyTypes: only write timeRange/signal/onProgress
		// when set (BingSearchOptions declares them without |undefined).
		...(run.options.timeRange !== undefined ? { timeRange: run.options.timeRange } : {}),
		deadline: run.deadline,
		tracker,
		...(run.options.signal !== undefined ? { signal: run.options.signal } : {}),
		...(run.options.onProgress !== undefined ? { onProgress: run.options.onProgress } : {}),
	});

	const notes = bingDegradeNotes(
		run.query, res, res.qsNsRetry, res.vertical, run.options.timeRange,
	);

	return {
		// BingResult → SearchResult: structurally identical (position is
		// already mapped sequentially from 1 in bingSearch(); news vertical:
		// mapped by mapBingNewsResults() — snippet = freshness label,
		// source/publishedAgo ride along as optional fields).
		results: res.results,
		notes,
		phaseTimings: tracker.timings,
		wallTimeMs: res.wallMs,
		html: res.html,
	};
}

/**
  * Phase "connect": connect the browser context + rate limit only on
  * cold start AND fresh profile (S3/L9): throttleSearch() (8–25 s) runs
  * only without history cookies in the profile — warm = no throttle, the
  * stagger is handled by the parallel runner (S7). Connect first, then
  * ask: brokerWasCold()/profileHasHistory() only answer afterwards.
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
  * Phase "warmup": cold profile? Drive the homepage first (L2) — a warm
  * broker means a warmed-up profile (otherwise 4–6 s extra on the search).
 */
async function warmupPhase(run: SearchRun): Promise<void> {
	if (!brokerWasCold()) return;
	run.step("Profil aufwarmsen…");
	run.tracker.start();
	await warmUpProfile();
	run.tracker.end("warmup");
}

/** Distill the Q3 filter from the SearchOptions (timeRange → tbs, gl →
  * region parameter); exactOptionalPropertyTypes: only set options. */
function searchFiltersOf(options: SearchOptions): SearchFilters {
	return {
		...(options.timeRange !== undefined ? { timeRange: options.timeRange } : {}),
		...(options.gl !== undefined ? { gl: options.gl } : {}),
	};
}

/** Phase "navigate": arrival on the results page + early captcha check. */
async function navigatePhase(run: SearchRun, page: Page): Promise<void> {
	run.step("Startseite laden & Query eintippen…");
	run.tracker.start();
	const filters = searchFiltersOf(run.options);
	await goToResultsPage(page, run.query, run.hl, run.options.stealth, filters);
	await assertNoCaptchaPage(page, filters);
	run.tracker.end("navigate");
}

/**
  * Phases "serp-wait" + "scroll": selector wait, readiness poll and
  * scroll fast path for lazy loading. Phase caps (L4) clamp to the
  * remaining budget; a selector timeout is not an error (poll +
  * extraction try the SERP anyway).
 */
async function serpPhase(run: SearchRun, page: Page): Promise<void> {
	run.step("SERP-Readiness abwarten…");
	run.tracker.start();
	const serpSelectorCap = run.deadline.phaseCap(SERP_SELECTOR_CAP_MS);
	try {
		await page.waitForSelector("#search, #rso", { timeout: Math.max(1, serpSelectorCap) });
	} catch {
		// Deadline exceeded (or slowly rendered SERP): readiness
		// poll/extraction give the SERP a last chance.
	}
	// Readiness poll (L2) instead of a fixed timeout: early exit on stable result count.
	const readinessCap = run.deadline.phaseCap(SERP_READY_CAP_MS);
	if (readinessCap > 0) await waitForSerpReadiness(page, readinessCap);
	run.tracker.end("serp-wait", serpSelectorCap < SERP_SELECTOR_CAP_MS);
	run.deadline.notePhase("serp-wait");

	// Lazy loading (L2): max. SCROLL_MAX_ROUNDS rounds; from
	// SCROLL_FAST_PATH_MIN_HITS results one stable round suffices.
	run.step("SERP scrollen (Fastpath)…");
	run.tracker.start();
	// Arrow wrapper instead of unbundled `run.deadline.remainingMs` (this-binding).
	await scrollUntilResultsStabilize(page, () => run.deadline.remainingMs());
	run.tracker.end("scroll", run.deadline.remainingMs() <= 0);
	run.deadline.notePhase("scroll");
}

/**
  * Phase "extract": combined kernel (L5) — results AND AI overview in
  * one page.evaluate; retry (min. 3 attempts) on empty parse. The
  * evaluate also runs AT LEAST once when the deadline was exceeded
  * (L4: partial result beats throw); only the retry wait times clamp
  * to the remaining budget.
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
  * R6 pagination (plan-r6-r8.md part 2): options.pages > 1 → follow-up
  * pages via ?start=10/20 on THE SAME page (SERP of the same query,
  * no second page needed). The loop (budget rule, URL dedupe,
  * page-2+-degrade, early stop) lives browser-free in
  * src/pagination.ts — here the orchestration stays: loadSerpPage()
  * as the real loadPage() callback, tracker/deadline/step passed
  * through. The AI overview comes from page 1 (the AI answer is
  * page-independent); the degrade/budget notes come back as a notes
  * side-channel and travel into assembleResults() (ahead of the
  * buildRunNotes — order = run order).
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
  * Load + extract one follow-up page (R6): direct navigation to the
  * ?start=… URL (same page, consent possibly again), SERP wait with
  * extract cap (PAGE_EXTRACT_BUDGET_MS or remaining budget — a sparse
  * page shouldn't burn the search), then one extraction round. Empty
  * page (wall/captcha/no further results) → throw: the loop in
  * pagination.ts degrades it to a status note.
 */
async function loadSerpPage(run: SearchRun, page: Page, start: number): Promise<ParsedSerp> {
	const url = buildSearchUrl(run.query, run.hl, searchFiltersOf(run.options), start);
	await page.goto(url, { waitUntil: "domcontentloaded" });
	await handleConsentPage(page);
	const waitCap = run.deadline.phaseCap(PAGE_EXTRACT_BUDGET_MS);
	try {
		await page.waitForSelector("#search, #rso", { timeout: Math.max(1, waitCap) });
	} catch {
		// Wall/captcha/slow: the extract gives the page a last chance.
	}
	const parsed = await page.evaluate(extractSerpFromDom);
	if (parsed.results.length === 0) {
		throw new GoogleSearchError("0 Treffer extrahiert (Wall oder keine weiteren Treffer)");
	}
	return parsed;
}

/**
  * Phase "goto-phase1": /goto resolution node-side (resolveGoto.ts,
  * L6: pure ask-now). 302s are caught, everything else travels
  * non-blocking into the deferred job. Phase-1 cap (L4): min.
  * GOTO_PHASE1_CAP_MS or remaining budget, chained with the search
  * signal (Esc) via AbortSignal.any(); when the deadline was exceeded
  * before phase 1, nothing is asked at all (all tokens go straight
  * into the deferred job). Phase-1 scope (Q2): blocking only the first
  * numResults unique hrefs; the note count works over goto.hrefs (all
  * tokens) — pending covers both groups (phase-1-held/aborted + Q2-scope
  * skips). The specialist logic (scope split, cap chaining, pending
  * merge) lives since V3 in goto.ts resolveGotoPhase() — here only the
  * orchestration parts stay (phase timings + deadline emergency).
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
		// exactOptionalPropertyTypes: only write signal when set.
		...(run.options.signal !== undefined ? { signal: run.options.signal } : {}),
	});
	run.tracker.end("goto-phase1", gotoCapped);
	run.deadline.notePhase("goto-phase1");
	return goto;
}

/** Results mapping + graceful-degrade notes (see buildRunNotes, status.ts);
  * only a completely unrendered SERP is a real error (throw). */
async function assembleResults(
	run: SearchRun,
	page: Page,
	parsed: ParsedSerp,
	goto: GotoResolution,
	/** R6: pagination notes (page-2+-degrade/budget-skip) — ahead. */
	extraNotes: string[] = [],
): Promise<{ results: SearchResult[]; notes: string[] }> {
	const results = mapParsedResults(parsed.results, run.numResults, goto.map);

	// Note computation (S2/V2): the pure list lives in status.ts
	// buildRunNotes() (specialist logic, browser-free — pure move).
	// R6: pagination notes come first (run order: pagination runs
	// before goto/extraction notes). The 0-results diagnosis STAYS
	// here: the SERP presence check is browser-bound
	// (page.locator) — SERP present → append zero-hit note as the
	// last note; no SERP → throw.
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