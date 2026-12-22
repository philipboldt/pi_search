/**
 * Pi extension: schemas + /psearch args parser (S4/V4, pulled out of
 * pi-search.ts — pure data/functions, no pi-coding-agent import,
 * only typebox + project types).
 *
 *  - TypeBox schemas for the tools (RESULT_ITEM/PHASE_TIMING/
 *    ENGINE_SECTION/SEARCH_RESPONSE — parity with src/types.ts:
 *    deliberately loose shape so both paths (fresh search + old
 *    cache snapshots without engine sections) pass).
 *  - parseGsearchArgs(): /psearch flag parser (engine flags +ddg/+both/
 *    +ddg-only/+google/+bing/+bing-only/+all, time flags
 *    +day/+week/+month/+year).
 *
 * pi-search.ts stays the wiring layer (ExtensionAPI registration,
 * tool handlers, renderers, commands).
 */
import { Type } from "typebox";
import type { EngineId, RankingMode, TimeRange } from "../../../src/types.js";

export const RESULT_ITEM_SCHEMA = Type.Object({
	position: Type.Number(),
	title: Type.String(),
	// url stays String: on URL-less rescues (Q1) it is "" — the
	// result is rescued via title/snippet (resolvedVia: "title").
	url: Type.String(),
	snippet: Type.String(),
	resolvedVia: Type.Optional(Type.String()),
	/**
	 * Engines that brought the same canonical result (R8,
	 * src/consensus.ts) — only set in the ranking: 'consensus' mode.
	 */
	foundIn: Type.Optional(Type.Array(Type.String())),
});

/** Phase breakdown of an engine run (EngineSearchSection.phaseTimings). */
export const PHASE_TIMING_SCHEMA = Type.Object({
	name: Type.String(),
	ms: Type.Number(),
	capped: Type.Optional(Type.Boolean()),
});

/**
 * Result section of a single engine (src/types.ts EngineSearchSection,
 * D2). Deliberately loose: DDG omits aiSummary, old snapshots don't know
 * the section → everything Optional or extensible.
 */
export const ENGINE_SECTION_SCHEMA = Type.Object({
	results: Type.Array(RESULT_ITEM_SCHEMA),
	aiSummary: Type.Optional(Type.Union([Type.String(), Type.Null()])),
	status: Type.Object({
		level: Type.String(),
		notes: Type.Array(Type.String()),
	}),
	phaseTimings: Type.Array(PHASE_TIMING_SCHEMA),
	wallTimeMs: Type.Number(),
});

/** outputSchema of the web search (loosely typed, so both paths fit). */
export const SEARCH_RESPONSE_SCHEMA = Type.Object({
	query: Type.String(),
	results: Type.Array(RESULT_ITEM_SCHEMA),
	aiSummary: Type.Union([Type.String(), Type.Null()]),
	searchedAt: Type.String(),
	source: Type.String(),
	/**
	 * Per-engine sections (D2, A4): present only per ACTUALLY run engine
	 * (ddg-only → only duckduckgo, bing-only → only bing); missing in
	 * old cache snapshots.
	 */
	engines: Type.Optional(
		Type.Object({
			google: Type.Optional(ENGINE_SECTION_SCHEMA),
			duckduckgo: Type.Optional(ENGINE_SECTION_SCHEMA),
			bing: Type.Optional(ENGINE_SECTION_SCHEMA),
		}),
	),
	status: Type.Optional(
		Type.Object({
			level: Type.String(),
			notes: Type.Array(Type.String()),
		}),
	),
	/** Ranking mode of the top-level results (R8; missing = 'reference'/old). */
	ranking: Type.Optional(Type.String()),
	error: Type.Optional(Type.String()),
});

/**
 * Decompose /psearch args (D3 + Q3): engine AND time flags pulled off as
 * own words, rest = query. Simple pattern — flags are searched
 * case-insensitively:
 *  - "+ddg" / "+both"      → engines ["google", "duckduckgo"] (parallel)
 *  - "+ddg-only" / "+ddgonly" → engines ["duckduckgo"] (alone)
 *  - "+bing"               → engines ["google", "bing"] (parallel, A4)
 *  - "+bing-only" / "+bingonly" → engines ["bing"] (alone)
 *  - "+all"                → engines ["google", "duckduckgo", "bing"]
 *                            (explicit form of the default)
 *  - "+google"             → engines ["google"] (switch to Google
 *                            alone), no-op if another engine flag
 *                            ran before
 *  - "+day" / "+week" / "+month" / "+year" (Q3) → timeRange
 *    (Google tbs=qdr:d|w|m|y — fresh news without legacy dominance;
 *    also switches Bing to the news vertical and adds df= to DDG)
 *  - "+page2" / "+page3" (R6) → pages 2 / 3 (follow-up pages via
 *    ?start=10/20; budget rule + URL dedupe in src/pagination.ts)
 *  - "+consensus" (R8) → ranking "consensus" (top-level results =
 *    list merged across engines, src/consensus.ts)
 *  - "+nofallback" / "+no-fallback" (R8) → fallback false (hard throw path
 *    instead of the fallback auto-switch — comparison runs)
 * without a flag → engines omitted → googleSearch default
 * DEFAULT_ENGINES ["google", "duckduckgo", "bing"] (all three parallel);
 * without a time flag → timeRange omitted (no tbs parameter; Bing stays
 * on the web vertical, DDG without df);
 * without pages/ranking/fallback flags → googleSearch defaults.
 * Exported for the extension parameter test (test/query-filters.test.ts,
 * test/psearch-args.test.ts).
 */
export function parseGsearchArgs(args: string): {
	query: string;
	engines?: EngineId[];
	timeRange?: TimeRange;
	pages?: number;
	ranking?: RankingMode;
	fallback?: boolean;
} {
	let engines: EngineId[] | undefined;
	let timeRange: TimeRange | undefined;
	let pages: number | undefined;
	let ranking: RankingMode | undefined;
	let fallback: boolean | undefined;
	const queryWords: string[] = [];
	for (const word of args.trim().split(/\s+/)) {
		if (!word) continue;
		const flag = word.toLowerCase();
		if (flag === "+ddg" || flag === "+both") {
			engines = ["google", "duckduckgo"];
		} else if (flag === "+ddg-only" || flag === "+ddgonly") {
			engines = ["duckduckgo"];
		} else if (flag === "+bing") {
			engines = ["google", "bing"];
		} else if (flag === "+bing-only" || flag === "+bingonly") {
			engines = ["bing"];
		} else if (flag === "+all") {
			engines = ["google", "duckduckgo", "bing"];
		} else if (flag === "+google") {
			engines ??= ["google"];
		} else if (
			flag === "+day" || flag === "+week" || flag === "+month" || flag === "+year"
		) {
			timeRange = flag.slice(1) as TimeRange;
		} else if (flag === "+page2") {
			pages = 2;
		} else if (flag === "+page3") {
			pages = 3;
		} else if (flag === "+consensus") {
			ranking = "consensus";
		} else if (flag === "+nofallback" || flag === "+no-fallback") {
			fallback = false;
		} else {
			queryWords.push(word);
		}
	}
	return {
		query: queryWords.join(" "),
		...(engines !== undefined ? { engines } : {}),
		...(timeRange !== undefined ? { timeRange } : {}),
		...(pages !== undefined ? { pages } : {}),
		...(ranking !== undefined ? { ranking } : {}),
		...(fallback !== undefined ? { fallback } : {}),
	};
}