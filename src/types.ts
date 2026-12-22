/** A single search result from the Google results. */
export interface SearchResult {
	/** Position in the result list, starting at 1. */
	position: number;
	title: string;
	/**
	  * Target URL of the result. May be `""`: a result without a resolvable
	  * URL, but with title/snippet, is RESCUED as a partial hit (resolvedVia:
	  * "title") instead of dropped — position and text are not lost anyway.
	 */
	url: string;
	snippet: string;
	/**
	  * How the URL was resolved (diagnostics):
	  *  - "direct": direct external href
	  *  - "url-q":  google.com/url?q=<plaintext> redirect
	  *  - "goto":   /goto CAES blob resolved node-side with Chrome session
	  *             cookies (src/resolveGoto.ts)
	  *  - "cite":   <cite> breadcrumb as fallback (goto failed)
	  *  - "title":  no resolvable URL (url = "") — the result is rescued
	  *             by title + snippet alone (Q1, plan-search-quality)
	 */
	resolvedVia?: ResolvedVia;
	/**
	  * Engines that delivered the same (canonically normalized) result
	  * (R8, plan-r6-r8.md part 1.4 — src/consensus.ts rankConsensus()).
	  * Only set in consensus ranking mode (options.ranking: "consensus");
	  * absent in reference mode (default).
	 */
	foundIn?: EngineId[];
	/**
	  * The /goto CAES href of the result (if present) — already provided by
	  * the parser (RawResult). Serves diagnostics and the deferred upgrade:
	  * persist.upgradeSnapshot() uses it to backfill the resolved target URL
	  * into old cache snapshots after the fact.
	 */
	gotoHref?: string;
}

/** Resolution path of a result URL ("title" = URL-less rescue, url = ""). */
type ResolvedVia = "direct" | "url-q" | "goto" | "cite" | "title";

/**
  * A raw search result, as extracted from the DOM (parserDom.ts).
  * Structural mirror in src/parserDom.ts — the file runs as a
  * page.evaluate kernel in the browser context and may only use erasable
  * TS there (no imports); the types are therefore defined locally there.
 */
interface RawResult {
	title: string;
	/** Target URL; `""` for URL-less rescues (resolvedVia: "title"). */
	url: string;
	snippet: string;
	/** Resolution path of the URL (diagnostics). */
	resolvedVia?: ResolvedVia;
	/** CAES blob href (/goto) — resolved node-side by search.ts. */
	gotoHref?: string | undefined;
}

/**
  * Diagnostics counters of the DOM extraction (basis for graceful
  * degrade): how many entries were collected/dropped and how the
  * /goto resolution went.
 */
export interface ParseStats {
	/** Collected entries before URL dedupe/dropping. */
	entries: number;
	/**
	  * Entries without a resolvable URL that ALSO had title AND snippet
	  * empty (dropped). URL-less entries with text get rescued as
	  * resolvedVia: "title" and no longer count.
	 */
	dropped: number;
	/** Entries with /goto href (resolved node-side in search.ts). */
	gotoPending: number;
	/**
	  * Selector canary: "ok" = structural anchors (div.yuRUbf /
	  * a[jsname=UWckNb]) present; "drift" = Google changed the layout and
	  * pass 2 (anchor scan) ran alone.
	 */
	canary: "ok" | "drift";
}

/** Raw result of the DOM extraction: results + diagnostics counters. */
export interface RawParseResult {
	results: RawResult[];
	stats: ParseStats;
}

/**
  * Raw result of the combined extraction (L5): results + AI summary +
  * diagnostics counters — from a single page.evaluate round.
 */
export interface ParsedSerp {
	results: RawResult[];
	/** Summary from the Google AI search (AI Overview), null if not found. */
	aiSummary: string | null;
	stats: ParseStats;
}

/**
  * Quality status of a search (graceful degrade): partial failures
  * (e.g. unresolvable /goto tokens, results without URL) don't break
  * the search but get annotated here — model: pi-webaio `googleStatus`.
 * Vorbild: pi-webaio `googleStatus`.
  * Status semantics (Q2, plan-search-quality.md — deferred honesty):
  *  - `level: "degraded"` means a REAL partial failure: canary drift,
  *    0 results despite SERP, parse/deadline errors, lost engine,
  *    unresolvable /goto URLs (cite fallback), dropped results.
  *  - Pure deferred notes („X /goto-Token(s) deferred
  *    (Hintergrund-Job)") are INFO: the tokens resolve in the background
  *    job anyway. They do NOT make the status degraded — level stays
  *    "ok" and the note still sits in the array (visible, but not
  *    judgmental). Authoritative is the classification status.ts
  *    classifyStatus() (SSOT).
  *  - Cache-hit honesty (Q2): a snapshot may be smoothed by
  *    upgradeSnapshot(); the cache-hit path smooths the level
  *    additionally (status.ts smoothStatus()) — no reload on the
  *    hotpath.
 */
export interface SearchStatus {
	level: "ok" | "degraded";
	/**
	  * Human-readable diagnostic notes (empty on "ok"). May also carry
	  * entries on "ok" (Q2: pure deferred notes are info notes and no
	  * longer degrade the level).
	 */
	notes: string[];
}

/**
  * One measured phase of a search run (L1 latency profiling):
  * googleSearch() records the measured duration per phase (connect,
  * warmup, navigate, …) here — measurement basis for
  * tools/bench-latency.ts and the latency plan (plan-latency.md,
  * completed — history; the refactoring status lives in
  * plan-refactoring.md). Optional, so old cache snapshots and tests don't break.
 */
export interface PhaseTiming {
	/** Phase name (e.g. "connect", "warmup", "navigate", "serp-wait", "scroll", "extract", "goto-phase1", "snapshot", "cache"). */
	name: string;
	/** Duration of the phase in milliseconds. */
	ms: number;
	/**
	  * Phase was clamped or cut by the deadline budget (L4)
	  * (optional — absent on unlimited runs).
	 */
	capped?: boolean;
}

// ---------------------------------------------------------------------------
// Parallel engines (step D2, plan-ddg-parallel.md): engine identification
// + section building. Top-level results/aiSummary/status stay the
// reference section (Google, or DDG when DDG is configured alone) —
// old consumers, cache snapshots and tools don't break.
// ---------------------------------------------------------------------------

/**
  * Identification of a search engine (googleSearch option `engines`):
  *  - "google":     Google SERP (reference engine, provides aiSummary),
  *  - "duckduckgo": DDG SERP (uddg decode in the parser),
  *  - "bing":       Bing SERP (`li.b_algo`; ck/a redirect wrapper
  *                  decoded in src/bing.ts — plan-bing-ddg-ai.md, A1–A3).
 */
export type EngineId = "google" | "duckduckgo" | "bing";

/**
  * Result section of a single engine (D2): results, status, own phase
  * timings + wall time. Additive on the SearchResponse (field
  * `engines`), so old snapshots/consumers stay valid.
 */
export interface EngineSearchSection {
	/** Results of this engine (positioned, from 1). */
	results: SearchResult[];
	/**
	  * AI summary (AI Overview) — provided by (first) the Google engine.
	  * DDG and Bing sections OMIT the field (cleaner form under
	  * exactOptionalPropertyTypes instead of `aiSummary: null`
	  * placeholders); Google sets string | null. The Bing section CAN
	  * carry the aiSummary slot (like Google) but provides null/omitted
	  * for now (plan-bing-ddg-ai.md).
	 */
	aiSummary?: string | null;
	/**
	  * Quality status of this engine (Q2 semantics: degraded only on
	  * real partial failures — pure deferred notes stay info on "ok").
	 */
	status: SearchStatus;
	/** Phase breakdown of this engine (Google: top-level names; DDG: `ddg-` prefix). */
	phaseTimings: PhaseTiming[];
	/** Wall time of this engine run in milliseconds. */
	wallTimeMs: number;
}

/** Complete response of a web search. */
export interface SearchResponse {
	query: string;
	/** The best results (default: 5). */
	results: SearchResult[];
	/** Summary from the Google AI search (AI Overview), null if not found. */
	aiSummary: string | null;
	/** ISO-8601 timestamp of the search. */
	searchedAt: string;
	source: "google";
	/**
	  * Per-engine sections (D2; absent in old cache snapshots → not
	  * required). Partial<Record<…>> instead of a full record: there is only
	  * a section per ACTUALLY run engine (ddg-only → only duckduckgo). With
	  * engines=["google"] the google section is still set (consistency). DDG
	  * URLs are already plaintext → no goto-upgrade path needed for the DDG
	  * section. Bing URLs are ck/a wrappers, but already decoded to
	  * plaintext in the runner.
	 */
	engines?: Partial<Record<EngineId, EngineSearchSection>>;
	/** Quality status (absent in old cache snapshots → treat as "ok"). */
	status?: SearchStatus;
	/**
	  * Ranking mode of the top-level results (R8, plan-r6-r8.md part 1.4):
	  *  - "reference": reference section (default, backward compatibility
	  *    and old cache snapshots without the field),
	  *  - "consensus": list merged across engines (src/consensus.ts
	  *    rankConsensus — consensus bonus for multi-engine results, domain
	  *    cap as reorder pass); the per-engine sections stay.
	 */
	ranking?: RankingMode;
	/**
	  * Phase breakdown of the search run (L1 profiling; absent in old cache
	  * snapshots and on searches without timing → not required).
	 */
	phaseTimings?: PhaseTiming[];
	/** Wall time of the search in milliseconds (L1 profiling; optional). */
	wallTimeMs?: number;
}

/**
  * Ranking mode of the top-level results (R8, plan-r6-r8.md part 1.4):
  * "reference" = reference section (default), "consensus" = list merged
  * across engines + consensus-weighted (src/consensus.ts).
 */
export type RankingMode = "reference" | "consensus";

/**
  * Stealth/navigation mode (L3): steers how googleSearch() reaches the
  * results page — "balanced" = direct URL as primary path with human
  * fallback, "human" = classic homepage + typing.
 */
export type StealthMode = "balanced" | "human";

/**
  * Time filter of a search (Q3, plan-search-quality.md): mapped by the
  * navigation layer onto the Google `tbs` parameter (src/navigate.ts
  * timeRangeToTbs): day→qdr:d, week→qdr:w, month→qdr:m, year→qdr:y.
  * Fresh news without legacy-article dominance. Unknown/omitted values
  * → no tbs parameter (Google default).
 */
export type TimeRange = "day" | "week" | "month" | "year";

// ---------------------------------------------------------------------------
// DuckDuckGo engine (step D1, plan-ddg-parallel.md): types of the DDG
// search function. Structural mirror in src/ddgDom.ts — the file runs
// as a page.evaluate kernel in the browser context and may only use
// erasable TS there (no imports); the types are therefore defined locally there.
// ---------------------------------------------------------------------------

/** A DDG search result, as extracted from the DOM (ddgDom.ts). */
interface RawDdgResult {
	title: string;
	url: string;
	snippet: string;
}

/**
  * Diagnostics counters of the DDG DOM extraction (basis for graceful degrade).
 */
export interface DdgParseStats {
	/** `.result` blocks in the DOM (before ad/URL dropping). */
	entries: number;
	/** Entries without a resolvable target URL (dropped). */
	dropped: number;
	/** Blocks recognized as ads and filtered out (result--ad/badge). */
	ads: number;
	/**
	  * Selector canary: "ok" = div.result anchor present; "drift" = DDG
	  * changed the layout or served the anomaly challenge.
	 */
	canary: "ok" | "drift";
}

/** Raw result of the DDG DOM extraction: results + diagnostics counters. */
export interface DdgParseResult {
	results: RawDdgResult[];
	stats: DdgParseStats;
}

/** A DDG search result (positioned, mapped by duckDuckGoSearch()). */
export interface DdgResult {
	/** Position in the result list, starting at 1. */
	position: number;
	title: string;
	/** Plaintext target URL (uddg redirect decoded in the parser). */
	url: string;
	snippet: string;
}

// ---------------------------------------------------------------------------
// Bing engine (step A2, plan-bing-ddg-ai.md): types of the Bing SERP
// extraction. Structural mirror in src/bingDom.ts — the file runs as
// a page.evaluate kernel in the browser context and may only use
// erasable TS there (no imports); the types are therefore defined
// locally there (same pattern as ddgDom.ts ↔ types.ts).
// ---------------------------------------------------------------------------

/** A Bing search result, as extracted from the DOM (bingDom.ts). */
interface RawBingResult {
	title: string;
	url: string;
	snippet: string;
}

/**
  * Diagnostics counters of the Bing DOM extraction (basis for graceful degrade).
 */
export interface BingParseStats {
	/** `li.b_algo` blocks in the DOM (before ad/URL dropping). */
	entries: number;
	/** Entries without a resolvable target URL (dropped). */
	dropped: number;
	/** Blocks recognized as ads and filtered out (data-isalc/Ad badge). */
	ads: number;
	/**
	  * Selector canary: "ok" = li.b_algo anchor present; "drift" = Bing
	  * changed the layout or served the Turnstile wall — both cases: check
	  * parser selectors resp. source (A0 finding §4/§5).
	 */
	canary: "ok" | "drift";
}

/** Raw result of the Bing DOM extraction: results + diagnostics counters. */
export interface BingParseResult {
	results: RawBingResult[];
	stats: BingParseStats;
}

/** A Bing search result (positioned, mapped by bingSearch(); A3). */
export interface BingResult {
	/** Position in the result list, starting at 1. */
	position: number;
	title: string;
	/** Plaintext target URL (ck/a redirect decoded in the parser; news vertical: plaintext data-url). */
	url: string;
	snippet: string;
	/**
	 * Publishing source (NEWS vertical only, s2: data-author, e. g. „DER SPIEGEL“).
	 * Not set by the WEB vertical. SearchResult does not declare it, but
	 * BingResult is structurally assignable — the field rides along into
	 * the engine section (serialization keeps it).
	 */
	source?: string;
	/**
	 * Freshness string as-is (NEWS vertical only, s2: „Vor 5 Stunden“).
	 * Not set by the WEB vertical; the news runner additionally mirrors
	 * it into `snippet` (see mapBingNewsResults()).
	 */
	publishedAgo?: string;
}

// ---------------------------------------------------------------------------
// Bing NEWS vertical (bing.com/news/search): article-card extraction for
// news-intent queries — the WEB vertical serves topic/overview pages there,
// the NEWS vertical serves real article cards (live probe, Dec 2026:
// test-artifacts/bing-news-probe-news-vertical.html). Structural mirror in
// src/bingNewsDom.ts (same erasable-TS kernel pattern as bingDom.ts).
// ---------------------------------------------------------------------------

/** A raw Bing news card, as extracted from the DOM (bingNewsDom.ts). */
interface RawBingNewsResult {
	title: string;
	/** Plaintext article URL (data-url — the NEWS vertical serves unencrypted target URLs, no ck/a wrappers). */
	url: string;
	/** Publishing source (data-author, e. g. „DER SPIEGEL"); null if absent. */
	source: string | null;
	/**
	 * Freshness string as-is from the card (span aria-label, e. g.
	 * „Vor 5 Stunden" / „Vor einem Tag" / „24.11.2026"); null if absent.
	 */
	publishedAgo: string | null;
}

/** Diagnostics counters of the Bing news-card extraction. */
export interface BingNewsParseStats {
	/** `div.news-card.newsitem` blocks in the DOM (before dedupe/dropping). */
	entries: number;
	/**
	 * Selector canary: "ok" = news-card anchor present; "drift" = Bing
	 * changed the NEWS-vertical layout (or the WEB vertical got served —
	 * no news cards at all).
	 */
	canary: "ok" | "drift";
}

/** Raw result of the Bing news extraction: results + diagnostics counters. */
export interface BingNewsParseResult {
	results: RawBingNewsResult[];
	stats: BingNewsParseStats;
}

/** A Bing news result (positioned, mapped by the news runner; s2). */
export interface BingNewsResult {
	/** Position in the result list, starting at 1. */
	position: number;
	title: string;
	/** Plaintext article URL. */
	url: string;
	/** Publishing source (data-author); null if the card carries none. */
	source: string | null;
	/** Freshness string as-is („Vor 5 Stunden"); null if the card carries none. */
	publishedAgo: string | null;
}

// ---------------------------------------------------------------------------
// DuckDuckGo AI search (step B1, plan-bing-ddg-ai.md): types of the
// DuckAssist-/Duck.ai extraction (src/ddgAi.ts) + combined kernel
// src/ddgAiDom.ts. Structural mirror in ddgAiDom.ts — the file runs
// as a page.evaluate kernel in the browser context and may only use
// erasable TS there (no imports); the types are therefore defined
// locally there (same pattern as ddgDom.ts/bingDom.ts ↔ types.ts).
// ---------------------------------------------------------------------------

/**
  * Poll snapshot of a DuckAssist answer (stability rule B0 §1): the
  * runner polls on a 1 s cadence until the text block is > 80 characters
  * and hasn't changed for 2×1 s.
 */
export interface DdgAiAssistPoll {
	/** Length of the answer text block (characters). */
	len: number;
	/**
	  * aria-busy of the busy wrapper (parent chain ≤ 8 up) — "true" while
	  * streaming, "false" on a finished answer, null = module missing
	  * entirely (B0 doc note: „busy=?" means "module was missing", not "unknown").
	 */
	busy: string | null;
}

/**
  * Poll snapshot of a Duck.ai streaming answer (finish signal B0 §2):
  * the stop button „Aufhören zu generieren" does NOT flip after FINISH and
  * aria-busy is missing in the chat DOM → finish = content stability
  * (amMax > 100 + 8×0.3 s unchanged + no „Abbrechen" button).
 */
export interface DdgAiChatPoll {
	/** Largest textContent length across all assistant messages. */
	amMax: number;
	/** Presence of a button aria-label="Abbrechen" (streaming running). */
	abort: boolean;
	/** Lottie spinner count (secondary telemetry only, not a gate). */
	lottie: number;
}

/** Diagnostics counters of the DuckAssist page (B1). */
export interface DdgAiAssistStats {
	/** `duckassist-answer-content` modules in the DOM (0 = module missing). */
	modules: number;
	/** Length of the answer text block (characters); 0 = module missing/empty. */
	answerLen: number;
	/** Source links in the answer module (http(s), deduplicated). */
	sources: number;
	/** Organic SERP results (`[data-testid="result"]`) — canary B. */
	results: number;
	/**
	  * "ok" = Assist module OR organic results present; "drift" = neither
	  * (challenge shell/layout drift). Module missing on an intact SERP →
	  * "ok" (transitive miss, B0 §1: the miss is probabilistic per
	  * navigation, a retry served 5/5 misses).
	 */
	canary: "ok" | "drift";
}

/** Diagnostics counters of the Duck.ai chat page (B1). */
export interface DdgAiChatStats {
	/** Assistant messages in the DOM (`div[id*="assistant-message"]`). */
	messages: number;
	/** Length of the answer block (largest direct-child DIV of the message). */
	answerLen: number;
	/** "ok" = assistant message present; "drift" = chat empty/broken. */
	canary: "ok" | "drift";
}

/** Diagnostics counters of the DDG-AI extraction (both surfaces). */
export interface DdgAiParseStats {
	/** DuckAssist page (zero values if the Assist path didn't run). */
	assist: DdgAiAssistStats;
	/** Duck.ai chat (zero values if the chat fallback didn't run). */
	chat: DdgAiChatStats;
}

/** DuckAssist side of the extraction kernel (src/ddgAiDom.ts). */
export interface DdgAiAssistExtraction {
	/** Smoothed answer text (null = module missing or empty). */
	answer: string | null;
	/** Source links in the answer module (http(s), deduplicated). */
	sources: string[];
	/** aria-busy of the busy wrapper ("true"/"false"/null; see DdgAiAssistPoll). */
	busy: string | null;
	stats: DdgAiAssistStats;
}

/** Duck.ai side of the extraction kernel (src/ddgAiDom.ts). */
export interface DdgAiChatExtraction {
	/** Smoothed answer text (null = no assistant message). */
	answer: string | null;
	/**
	  * Model badge text from the answer header (first `<strong>` of the
	  * assistant message, e.g. "GPT-6 Luna" — B0 finding: the picker has
	  * no data-testid but aria-label="Modell wechseln"; the badge sits in
	  * the header DIV above the answer block).
	 */
	model: string | null;
	/** „Im Web suchen" block in the message (Duck.ai search in the chat). */
	webSearchBlock: boolean;
	stats: DdgAiChatStats;
}

/**
  * Raw result of the DDG-AI combined kernel: BOTH surfaces from one
  * page.evaluate round (a page typically carries only one of the two;
  * the missing side provides zero stats + answer null).
 */
export interface DdgAiExtractResult {
	assist: DdgAiAssistExtraction;
	chat: DdgAiChatExtraction;
}

/** Result of the DuckDuckGo AI search (B1 form; B2 wires up pi_ai_search). */
export interface DdgAiSearchResponse {
	/** The prompt (trimmed). */
	prompt: string;
	/**
	  * Summary text; null = no source delivered an answer — deliberate
	  * PARTIAL RESULT, not an error (analogous to Google: „nicht jede Query
	  * hat eine AI Overview"; B0 decision §3).
	 */
	summary: string | null;
	/** Delivering source: DuckAssist module (SERP) or Duck.ai chat. */
	source: "duckassist" | "duckai";
	/** Canary of the delivering (resp. last run) surface. */
	canary: "ok" | "drift";
	/** Diagnostics counters of both surfaces. */
	stats: DdgAiParseStats;
	/** Source links (Assist path; empty on the chat path). */
	sources: string[];
	/** Model badge (chat path; otherwise null). */
	model: string | null;
	/** Wall time of the run in milliseconds. */
	wallMs: number;
	/** Raw HTML of the last page (before page.close(); empty on abort). */
	html: string;
}

export interface SearchOptions {
	/** Maximum number of results (1–20, default 10). */
	numResults?: number;
	/** Language parameter for Google (e.g. "de", "en"). Default "de". */
	language?: string;
	/**
	  * Cache age in milliseconds: a stored response for the same query
	  * that is not older is served directly (no Google visit). Default:
	  * 24 h (from persist.ts). 0 = always search fresh. Snapshots are
	  * stored after every search in both cases.
	 */
	cacheTtlMs?: number;
	/** Abort signal (e.g. Pi tool abort via Esc). */
	signal?: AbortSignal;
	/**
	  * Stealth/navigation mode (L3):
	  *  - "balanced" (default): direct URL `/search?q=…` as primary path
	  *    (handle consent on the SERP page if needed); homepage + typing
	  *    only as fallback, in case the direct URL renders nothing.
	  *  - "human": as before — load homepage, type the query like a human.
	 */
	stealth?: StealthMode;
	/**
	  * Total budget of the search in milliseconds (L4, hard deadline): from
	  * search start (after the cache check) to the response object. Phase
	  * caps (SERP wait, readiness poll, scroll, extraction retry, goto
	  * phase 1) clamp to the remaining budget; if a phase overruns the
	  * deadline, it is skipped/aborted and the search returns a partial
	  * result with a status note instead of throwing. Default: 15_000.
	 */
	deadlineMs?: number;
	/** Progress callback for the tool UI (browser starts, types, scrolls…). */
	onProgress?: (message: string) => void;
	/**
	  * Time filter (Q3): Google `tbs` parameter (qdr:d|w|m|y) for fresh
	  * results — fresh news without legacy-article dominance. Unknown
	  * values deliberately fall back to „kein tbs" (navigate.ts). DDG
	  * section: provisionally Google-only (DDG filter not carried along).
	 */
	timeRange?: TimeRange;
	/**
	  * Region parameter `gl` (Q3): country code of the search (e.g. "DE").
	  * Default derived from `language` (hl mapping, de→DE —
	  * src/navigate.ts glFromHl). Deliberately PARAMETER ONLY, no domain
	  * switch to google.de: the domain would pull consent/redirect chains
	  * (google.de → www.google.de/NCSU…) and a different layout; `gl`
	  * steers the region without navigation-side risk.
	 */
	gl?: string;
	/**
	  * Engines to run in parallel (D2, plan-ddg-parallel.md; Bing added:
	  * plan-bing-ddg-ai.md; engine-switch change):
	  *  - Default / missing: ["google", "duckduckgo", "bing"] — all three
	  *    run in parallel (src/engines.ts DEFAULT_ENGINES); this option is
	  *    the SWITCH to narrow down to one or more engines, e.g.
	  *    ["google"] for Google alone.
	  *  - Runs go in parallel via Promise.allSettled, each with its
	  *    own page; Google remains the reference engine (top-level + throw
	  *    on failure), DDG/Bing failure only degrades (status note).
	  *  - Without google the reference rule applies: first element of the
	  *    list (["bing"] → bing; ["bing", "duckduckgo"] → bing).
	  *  - The Bing section can (like Google) carry the aiSummary slot, but
	  *    provides null/omitted for now.
	  * Duplicates and unknown values are filtered; empty after filtering →
	  * fallback DEFAULT_ENGINES with status note (src/engines.ts
	  * parseEngines).
	 */
	engines?: EngineId[];
	/**
	  * Pages to run (R6, plan-r6-r8.md part 2): 1–3, default 1 (opt-in —
	  * no auto-upgrade at numResults > 10, deadline risk). pages > 1 loads
	  * further SERP pages via `?start=`10/20…` (stride 10) on THE SAME
	  * page; URL dedupe across pages (src/urls.ts canonicalUrl); budget
	  * rule: next page only attempted when remaining budget >= 2 s
	  * (PAGE_BUDGET_FLOOR_MS) — otherwise partial result with status note;
	  * page-2+-errors degrade (note instead of throw). Google-only
	  * (src/pagination.ts; DDG/Bing stay page-1-only). Suggestion:
	  * pages: 2 when numResults > 10.
	 */
	pages?: number;
	/**
	  * Fallback auto-switch (R8, plan-r6-r8.md part 1.3): when the
	  * reference engine fails (google throws — captcha/wall — or delivers
	  * a degrade partial result with 0 results/selector drift), the
	  * fallback chain (bing → duckduckgo) runs within the remaining
	  * budget; the first follow-up run with ≥1 result becomes the new
	  * reference (partial result with status note
	  * "fallback: <ref> → <new> (<Grund>)" instead of a throw). Engines in
	  * engine-health cooldown are skipped (.cache/engine-health.json;
	  * src/health.ts). Default: true when google is configured (fallback:
	  * false = previous hard throw path — for pure comparison
	  * runs/tests).
	 */
	fallback?: boolean;
	/**
	  * Ranking mode of the top-level results (R8, plan-r6-r8.md part 1.4):
	  *  - "reference" (default): the reference section fills results
	  *    (backward compatibility),
	  *  - "consensus": list merged across all engine sections
	  *    (src/consensus.ts rankConsensus — URL normalization + dedupe,
	  *    score = weight sum + consensus bonus (n−1)×2, domain cap as
	  *    reorder pass); the per-engine sections stay, every result
	  *    carries foundIn (the delivering engines).
	 */
	ranking?: RankingMode;
	/**
	  * Origin of the search (stats entry, src/stats.ts): "tool" = pi_search
	  * tool call (default), "command" = /psearch. Threaded by the extension
	  * layer (.pi/extensions/pi-search.ts); direct callers (tools, tests)
	  * get "tool" when omitted.
	 */
	source?: "tool" | "command";
}

// ---------------------------------------------------------------------------
// Search statistics (per-search stats, JSONL): one SearchStatsEntry per
// search run — written by the tool/command path (src/stats.ts, appended to
// the stats JSONL under the cache dir), read back by the reader tool.
// ---------------------------------------------------------------------------

/**
  * One measured entry per search run (JSONL append). Records the query +
  * the effective parameters, the cache-hit decision, the per-engine
  * outcomes and the top results — basis for per-engine success rates,
  * latency and captcha/wall statistics.
  */
export interface SearchStatsEntry {
	/** ISO-8601 timestamp of the search START (before the cache check). */
	ts: string;
	/** Short random id (8 hex chars) — per-entry identifier for the stats log (the cache dir is keyed by query slug, not by this id). */
	id: string;
	/** Origin of the search: "tool" = pi_search tool call, "command" = /psearch. */
	source: "tool" | "command";
	/** The raw query as asked (untrimmed of engine-side decorations). */
	query: string;
	/** Effective parameters of the search (after option normalization). */
	params: {
		/** Maximum number of results (default 5). */
		numResults: number;
		/** Engines configured for the run (after parseEngines filtering). */
		engines: EngineId[];
		/** Ranking mode of the top-level results (R8). */
		ranking: RankingMode;
		/** Time filter of the run (absent when no filter was set). */
		timeRange?: TimeRange;
		/** Stealth/navigation mode (L3). */
		stealth: StealthMode;
	};
	/** True when a stored response was served from the cache (no live search). */
	cacheHit: boolean;
	/**
	  * Per-engine outcome (Partial<Record<…>>: only the engines that ACTUALLY
	  * ran carry an entry — e.g. google-only runs, engine-health cooldown
	  * skips, fallback chain misses).
	  */
	perEngine: Partial<
		Record<
			EngineId,
			{
				/** Engine was launched (run started; false = skipped, e.g. cooldown). */
				ran: boolean;
				/** ≥1 result parsed in the run. */
				ok: boolean;
				/** Number of results parsed by this engine. */
				resultCount: number;
				/**
				  * AI summary outcome: "yes" = summary delivered, "no" = none
				  * (query had no AI Overview); null ONLY for engines that
				  * cannot provide one at all (DDG SERP, Bing).
				  */
				aiSummary: "yes" | "no" | null;
				/**
				  * Quality level of the engine run — same spelling as
				  * SearchStatus.level (classifyStatus(), src/status.ts is SSOT:
				  * "ok" | "degraded"), extended by "error" for the throw paths
				  * (engine runner threw — captcha/wall, navigation failure).
				  */
				status: "ok" | "degraded" | "error";
				/** Wall time of this engine run in milliseconds. */
				wallTimeMs: number;
				/** True when a captcha/anomaly wall (or Turnstile) was detected. */
				captcha: boolean;
				/**
				  * Phase breakdown of the engine run (PhaseTiming.name → ms),
				  * capped at the TOP-5 phases by duration.
				  */
				phaseMs?: Record<string, number>;
			}
		>
	>;
	/**
	  * Top results of the final (reference/consensus) list — capped at
	  * MAX: 10 entries. `foundIn` only set in consensus ranking mode.
	  */
	topResults: {
		/** Position in the result list, starting at 1. */
		position: number;
		/** Target URL of the result. */
		url: string;
		/** Domain of the URL (e.g. "www.example.com"). */
		domain: string;
		/** Delivering engines (consensus mode only; see SearchResult.foundIn). */
		foundIn?: EngineId[];
	}[];
	/** Wall time of the whole search (cache check → response) in milliseconds. */
	wallTimeMs: number;
	/** True when the search ended on an error path (throw instead of partial result). */
	failed?: boolean;
	/**
	  * Quality telemetry (R12, backlog C2-Quality; src/quality.ts):
	  * the L3 signal above the L1 plumbing (ok/captcha/resultCount) —
	  * the VW evening 2026-12-21 delivered 10/10 „ok" Bing results that
	  * were all topic/hub pages, invisible here before. Optional so old
	  * entries and cache snapshots stay valid; absent on cache hits and
	  * runs without any engine result. Both sub-fields are independent.
	  */
	quality?: {
		/**
		  * Topic/hub-page share per engine (URL heuristic isTopicPage(),
		  * src/quality.ts) — only engines that delivered ≥1 result carry
		  * an entry: { topic, results } (topic pages / results of the run).
		  */
		topicPages?: Partial<Record<EngineId, { topic: number; results: number }>>;
		/**
		  * Freshness coverage: share of results with a parseable
		  * `publishedAgo` (0–1) — written ONLY when the search carried a
		  * timeRange (freshness is the point of a time-filtered search).
		  */
		freshnessParsed?: number;
	};
}
