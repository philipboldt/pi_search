import * as path from "node:path";
import * as fs from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { searchLog } from "./log.js";
import { PACKAGE_ROOT } from "./paths.js";
import { freshnessParsed, isTopicPage } from "./quality.js";
import type {
	EngineId, EngineSearchSection, PhaseTiming, SearchResult, SearchOptions, SearchResponse, SearchStatsEntry,
} from "./types.js";

/**
 * Per-search statistics (JSONL writer): every search appends ONE line
 * (SearchStatsEntry, src/types.ts) to the monthly file
 *
 *   .cache/stats/stats-YYYY-MM.jsonl    (rotation by the entry ts)
 *
 * under the package cache dir — PACKAGE_ROOT/.cache, SIBLING of the SERP
 * cache dir .cache/google, so a /cache clear (clearCache wipes CACHE_DIR)
 * does not take the stats with it.
 *
 * Wiring (search.ts, one call site each):
 *  - cache-hit path: minimal entry (cacheHit, no perEngine detail),
 *  - success path: the entry derives from the FINAL SearchResponse
 *    (engines sections carry results/aiSummary/status/wallTimeMs/
 *    phaseTimings already),
 *  - error path: failed: true + whatever engine info is known at throw
 *    time (sections + the failing reference engine).
 *
 * A write error must NEVER flip a search: entry building AND the append
 * are wrapped in try/catch, failures go to searchLog.
 *
 * Also exported for the reader (tools/stats.ts, `npm run stats`):
 * STATS_DIR + statsFileFor().
 */

/** Stats directory: <packageRoot>/.cache/stats (sibling of CACHE_DIR). */
export const STATS_DIR = path.join(PACKAGE_ROOT, ".cache", "stats");

/** Max. entries of the topResults list. */
const MAX_TOP_RESULTS = 10;
/** Max. phases in the per-engine phaseMs map (top-5 by duration). */
const MAX_PHASES = 5;

/**
 * Captcha/wall indicators: Google throws CaptchaError (/sorry page,
 * reCAPTCHA), Bing carries the Turnstile wall in the drift note, DDG the
 * anomaly challenge — matched against the error text resp. engine notes.
 */
const CAPTCHA_RE = /captcha|turnstile|sorry|anomaly.challenge/i;

/** Per-engine outcome value of a SearchStatsEntry (partial record value). */
type EngineStats = NonNullable<SearchStatsEntry["perEngine"][EngineId]>;

/** Input of recordSearch(): everything the entry building needs. */
export interface RecordSearchInput {
	/** Raw query as asked (untrimmed of engine-side decorations). */
	query: string;
	/** Effective options of the search (params derivation). */
	options: SearchOptions;
	/** Normalized numResults of the run (1–NUM_RESULTS_MAX). */
	numResults: number;
	/** Origin: "tool" = pi_search tool call, "command" = /psearch. */
	source: "tool" | "command";
	/** Search start (ms epoch, BEFORE the cache check) — ts of the entry. */
	startedAtMs: number;
	/** Engines after parseEngines (effective list for params.engines). */
	engines: EngineId[];
	/** Final response (success or cache hit) — absent on the error path. */
	response?: SearchResponse;
	/** True when a stored response was served (minimal entry, no perEngine). */
	cacheHit?: boolean;
	/** Error path: whatever is known about the failed run. */
	failure?: {
		/** The thrown error (captcha/wall/parser). */
		error: Error;
		/** Engine sections known at throw time (may be empty). */
		sections: Partial<Record<EngineId, EngineSearchSection>>;
		/** Engine that threw (reference failure) — recorded as status "error". */
		failedEngine?: EngineId | undefined;
	};
}

/** Normalize unknown → message string (log lines). */
function errMessage(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

/**
 * Record ONE search run: build the SearchStatsEntry and append it as a
 * single JSON line to the monthly file. Never throws — a build or write
 * error is logged via searchLog and swallowed (telemetry must not flip
 * the search).
 */
export async function recordSearch(input: RecordSearchInput): Promise<void> {
	try {
		await appendEntry(buildEntry(input));
	} catch (err) {
		searchLog(`[stats] entry build failed („${input.query}"): ${errMessage(err)}`);
	}
}

/** Monthly file name by entry ts ("2026-12" → stats-2026-12.jsonl). */
export function statsFileFor(ts: string): string {
	return path.join(STATS_DIR, `stats-${ts.slice(0, 7)}.jsonl`);
}

/** Build the entry from the input (pure — the append lives separately). */
function buildEntry(input: RecordSearchInput): SearchStatsEntry {
	const { options } = input;
	const ts = new Date(input.startedAtMs).toISOString();
	const quality = qualityOf(input);
	return {
		ts,
		id: randomBytes(4).toString("hex"),
		source: input.source,
		query: input.query,
		params: {
			numResults: input.numResults,
			engines: input.engines,
			ranking: options.ranking ?? "reference",
			stealth: options.stealth ?? "balanced",
			// exactOptionalPropertyTypes: only write timeRange when set.
			...(options.timeRange !== undefined ? { timeRange: options.timeRange } : {}),
		},
		cacheHit: input.cacheHit === true,
		perEngine: perEngineOf(input),
		topResults: topResultsOf(input.response),
		wallTimeMs: input.response?.wallTimeMs ?? Date.now() - input.startedAtMs,
		...(input.failure !== undefined ? { failed: true } : {}),
		...(quality !== undefined ? { quality } : {}),
	};
}

/**
 * Quality telemetry (R12): the engine sections are the SAME source as
 * perEngineOf() (success/cache path resp. the sections known at throw
 * time). Cache hit: no quality (hotpath stays cheap, like perEngine).
 *
 *  - topicPages: per engine with ≥1 result — { topic, results } via the
 *    URL heuristic isTopicPage() (src/quality.ts); URL-less rescues
 *    (url = "") count in `results` but never as topic page,
 *  - freshnessParsed: share of ALL engine results with a parseable
 *    publishedAgo — ONLY when the search carried a timeRange (without
 *    a time filter the share says nothing; undefined → field omitted).
 *
 * The quality object is written only when at least one sub-field has a
 * value (0-result runs stay quality-less).
 */
function qualityOf(input: RecordSearchInput): SearchStatsEntry["quality"] {
	if (input.cacheHit === true) return undefined;

	const sections = input.failure?.sections ?? input.response?.engines ?? {};
	const topicPages: NonNullable<SearchStatsEntry["quality"]>["topicPages"] = {};
	const allResults: SearchResult[] = [];
	for (const [id, section] of Object.entries(sections)) {
		if (section === undefined) continue;
		allResults.push(...section.results);
		if (section.results.length === 0) continue;
		const topic = section.results.filter((r) => r.url !== "" && isTopicPage(r.url)).length;
		topicPages[id as EngineId] = { topic, results: section.results.length };
	}

	// Freshness coverage: timeRange queries only (freshness is the point
	// of a time-filtered search).
	const freshness = input.options.timeRange !== undefined ? freshnessParsed(allResults) : undefined;

	const quality: NonNullable<SearchStatsEntry["quality"]> = {};
	if (Object.keys(topicPages).length > 0) quality.topicPages = topicPages;
	// exactOptionalPropertyTypes: only write freshnessParsed when defined.
	if (freshness !== undefined) quality.freshnessParsed = freshness;
	return Object.keys(quality).length > 0 ? quality : undefined;
}

/**
 * Per-engine outcomes: only engines that ACTUALLY ran carry an entry
 * (cooldown skips, fallback-chain misses and engines without a section
 * stay out). Source: the response.engines sections (success/cache path)
 * resp. the sections known at throw time (error path) + the failing
 * reference engine (status "error"). Cache hit: empty — no perEngine
 * detail on the hotpath.
 */
function perEngineOf(input: RecordSearchInput): SearchStatsEntry["perEngine"] {
	const out: SearchStatsEntry["perEngine"] = {};
	if (input.cacheHit === true) return out;

	const sections = input.failure?.sections ?? input.response?.engines ?? {};
	for (const [id, section] of Object.entries(sections)) {
		if (section === undefined) continue;
		out[id as EngineId] = sectionStats(section);
	}

	// Reference failure (throw path): the engine died before a section
	// existed — record it with whatever is known from the error.
	const failedEngine = input.failure?.failedEngine;
	if (input.failure !== undefined && failedEngine !== undefined && out[failedEngine] === undefined) {
		out[failedEngine] = failedEngineStats(failedEngine, input.failure.error);
	}
	return out;
}

/** EngineSearchSection → per-engine stats (success/degraded path). */
function sectionStats(section: EngineSearchSection): EngineStats {
	// aiSummary: field presence decides — google/bing sections CAN carry
	// the slot (string | null), DDG sections omit it → null.
	const aiSummary =
		section.aiSummary === undefined ? null
			: section.aiSummary !== null && section.aiSummary !== "" ? "yes"
				: "no";
	const phaseMs = topPhaseMs(section.phaseTimings);
	return {
		ran: true,
		ok: section.results.length > 0,
		resultCount: section.results.length,
		aiSummary,
		status: section.status.level,
		wallTimeMs: section.wallTimeMs,
		captcha: CAPTCHA_RE.test(section.status.notes.join(" ")),
		...(phaseMs !== undefined ? { phaseMs } : {}),
	};
}

/** Throwing engine → per-engine stats (error path; wall time unknown). */
function failedEngineStats(id: EngineId, error: Error): EngineStats {
	return {
		ran: true,
		ok: false,
		resultCount: 0,
		// Engines without an AI summary slot (DDG SERP, Bing) → null.
		aiSummary: id === "google" ? "no" : null,
		status: "error",
		wallTimeMs: 0,
		captcha: CAPTCHA_RE.test(`${error.name} ${error.message}`),
	};
}

/** Phase timings → Record<name, ms>, capped at the TOP-5 by duration. */
function topPhaseMs(timings: PhaseTiming[]): Record<string, number> | undefined {
	if (timings.length === 0) return undefined;
	const out: Record<string, number> = {};
	for (const t of [...timings].sort((a, b) => b.ms - a.ms).slice(0, MAX_PHASES)) {
		out[t.name] = t.ms;
	}
	return out;
}

/** Domain of a result URL (hostname; "" when not parseable). */
function domainOf(url: string): string {
	try {
		return new URL(url).hostname;
	} catch {
		return "";
	}
}

/** Final results → topResults (URL-less rescues filtered out, capped at MAX_TOP_RESULTS). */
function topResultsOf(response: SearchResponse | undefined): SearchStatsEntry["topResults"] {
	if (response === undefined) return [];
	return response.results
		.filter((r) => r.url !== "") // title-only rescues (resolvedVia "title") carry no domain
		.slice(0, MAX_TOP_RESULTS)
		.map((r) => ({
		position: r.position,
		url: r.url,
		domain: domainOf(r.url),
		// exactOptionalPropertyTypes: only write foundIn when present.
		...(r.foundIn !== undefined && r.foundIn.length > 0 ? { foundIn: r.foundIn } : {}),
	}));
}

/** mkdir + ONE appendFile line (monthly file); errors → searchLog. */
async function appendEntry(entry: SearchStatsEntry): Promise<void> {
	try {
		await fs.mkdir(STATS_DIR, { recursive: true });
		await fs.appendFile(statsFileFor(entry.ts), `${JSON.stringify(entry)}\n`, "utf8");
	} catch (err) {
		searchLog(`[stats] append failed (id ${entry.id}): ${errMessage(err)}`);
	}
}