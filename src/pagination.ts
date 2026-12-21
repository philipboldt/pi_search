/**
 * SERP pagination (R6, plan-r6-r8.md part 2): ?start=10 multi-page with
 * URL dedupe across pages, deadline budget rule and page-2+-degrade.
 *
 * Pattern (pi-webaio bin/google-cdp-broker.mjs):
 *  - Stride 10: page n → `?start=` (n-1)*10 (Google pagination).
 *  - Budget rule: the next page is only attempted if the
 *    remaining budget of the hard deadline >= PAGE_BUDGET_FLOOR_MS —
 *    otherwise partial result with status note (next page only attempted
 *    when remaining budget suffices).
 *  - Failure semantics: page-1 error propagates as before (throw);
 *    page-2+ errors (nav error, wall, empty page) DEGRADE:
 *    merged page-1 results stay, status note
 *    „pagination: Seite <n> fehlgeschlagen (<Grund>)", level via
 *    classifyStatus() (status.ts — non-deferred note → degraded).
 *  - URL dedupe across pages via canonicalUrl() (src/urls.ts): the same
 *    URL (www-/trailing-slash variants) is not listed twice;
 *    URL-less results (url: "") are always kept.
 *
 * The loop is deliberately browser-free: loading a page comes in as
 * an injected loadPage() callback (real one in search.ts, fake in the
 * tests), tracker/deadline/step likewise — so the budget rule,
 * dedupe, degrade and early-stop are unit-testable without a browser
 * (test/pagination.test.ts). DDG/Bing stay page-1-only
 * (DDG `s=`/Bing `first=` are explicitly out of scope).
 */
import { canonicalUrl } from "./urls.js";
import type { ParsedSerp, ParseStats } from "./types.js";

/** Google pagination stride: page n → `?start=` (n-1) * PAGE_STRIDE. */
export const PAGE_STRIDE = 10;
/**
 * Budget rule (webaio GOOGLE_PAGE_BUDGET_FLOOR_MS): next page only
 * attempted if remaining budget >= floor — otherwise partial result with note.
 */
export const PAGE_BUDGET_FLOOR_MS = 2_000;
/**
 * Extract cap per follow-up page (webaio GOOGLE_PAGE_EXTRACT_BUDGET_MS):
 * a sparse/slow page 2+ should not burn the search.
 */
export const PAGE_EXTRACT_BUDGET_MS = 3_500;
/** Upper bound of options.pages (1–3; 1 = opt-in default, no run). */
export const PAGES_MAX = 3;

/**
 * Clamp options.pages: 1–3 (floor); undefined/NaN/negative values → 1
 * (opt-in default: one run, backwards compatibility).
 */
export function clampPages(pages: number | undefined): number {
	if (pages === undefined || !Number.isFinite(pages)) return 1;
	return Math.min(Math.max(Math.floor(pages), 1), PAGES_MAX);
}

/** Diagnostic entry of a (follow-up) page in the pagination run. */
export interface SerpPageRecord {
	/** 1-based page number (2 = ?start=10, 3 = ?start=20). */
	page: number;
	/** `?start=` offset of this page ((page-1) * PAGE_STRIDE). */
	start: number;
	/** Newly added (unique) results after URL dedupe. */
	added: number;
	/** Error reason (page-2+ degrade: nav error/wall/empty page). */
	error?: string;
}

/** Minimal phase tracker surface (PhaseTracker from phases.ts fits). */
export interface PaginationTracker {
	start(): void;
	end(name: string, capped?: boolean): void;
}

/** Input of the pagination loop (everything injectable → fake-testable). */
export interface PaginationInput {
	/** Desired pages (1–3; < 2 = no follow-up-page run). */
	pages: number;
	/** numResults cap: no further paging once >= unique results. */
	numResults: number;
	/** Page 1: full ParsedSerp (results + stats; not reloaded). */
	page1: ParsedSerp;
	/** Remaining budget of the hard deadline (injected → fake clock in tests). */
	remainingMs: () => number;
	/** Load + extract one follow-up page (real: search.ts loadSerpPage). */
	loadPage: (start: number) => Promise<ParsedSerp>;
	/** Report a step (tool UI) — optional. */
	step?: (msg: string) => void;
	/** Phase timings (paginate-2/paginate-3) — optional. */
	tracker?: PaginationTracker;
	/** Deadline phase note (cutPhase) — optional. */
	notePhase?: (name: string) => void;
}

/** Result of the pagination loop. */
export interface PaginationOutcome {
	/** Merged raw results: page 1 + unique results of the follow-up pages. */
	results: ParsedSerp["results"];
	/** Diagnostic counters merged across all pages. */
	stats: ParseStats;
	/** Diagnostics per FAILED follow-up page (page 1 is implicit). */
	records: SerpPageRecord[];
	/** Status notes (page-2+ error/budget skip; → classifyStatus). */
	notes: string[];
}

/** Page-2+ degrade note: merged results stay, the page drops out. */
export function paginationFailureNote(page: number, reason: string): string {
	return `pagination: Seite ${page} fehlgeschlagen (${reason})`;
}

/** Budget skip note: remaining budget below the floor → page only reported. */
export function paginationBudgetNote(
	page: number,
	start: number,
	remainingMs: number,
): string {
	return (
		`pagination: Seite ${page} (start=${start}) übersprungen ` +
		`(Restbudget ${remainingMs} ms < ${PAGE_BUDGET_FLOOR_MS} ms)`
	);
}

/**
 * Pagination loop: page 1 is already there (page1); from page 2 on,
 * tried per start offset:
 *  1. Early-stop: enough unique results (< numResults violated) → stop
 *     (no error, no note).
 *  2. Budget rule: remainingMs() < PAGE_BUDGET_FLOOR_MS → skip note, stop.
 *  3. loadPage(start): success → URL dedupe against the page-1 set (+
 *     prior follow-up pages), added counting; throw → degrade note, stop
 *     (no further page after a page error).
 * Phase timings are named `paginate-2`/`paginate-3` (capped if the
 * budget is already gone at the phase end).
 */
export async function runPaginationPages(
	input: PaginationInput,
): Promise<PaginationOutcome> {
	const { page1 } = input;
	const merged: ParsedSerp["results"] = [...page1.results];
	/** Dedupe set: canonical URLs of all results held so far. */
	const seen = new Set<string>();
	for (const r of page1.results) {
		const key = canonicalUrl(r.url);
		if (key !== null) seen.add(key);
	}
	// Merged stats: sums across all pages driven; canary drift
	// if ANY page drifts.
	let entries = page1.stats.entries;
	let dropped = page1.stats.dropped;
	let gotoPending = page1.stats.gotoPending;
	let canary: ParseStats["canary"] = page1.stats.canary;

	const records: SerpPageRecord[] = [];
	const notes: string[] = [];
	const pages = clampPages(input.pages);
	// Unique-result counter for the early-stop (start: page 1).
	let kept = page1.results.length;

	for (
		let start = PAGE_STRIDE;
		start <= (pages - 1) * PAGE_STRIDE;
		start += PAGE_STRIDE
	) {
		const pageNo = start / PAGE_STRIDE + 1;
		const phase = `paginate-${pageNo}`;
		// Early-stop: enough results — another page costs budget without
		// added value (silent break, no note).
		if (kept >= input.numResults) break;
		// Budget rule (webaio): next page only attempted if the
		// remaining budget carries the floor — otherwise partial result with note.
		const remaining = input.remainingMs();
		if (remaining < PAGE_BUDGET_FLOOR_MS) {
			notes.push(paginationBudgetNote(pageNo, start, remaining));
			break;
		}
		input.step?.(`Seite ${pageNo} laden (start=${start})…`);
		input.tracker?.start();
		try {
			const parsed = await input.loadPage(start);
			let added = 0;
			for (const r of parsed.results) {
				const key = canonicalUrl(r.url);
				if (key !== null) {
					// URL dedupe across pages: the same canonical URL
					// (www-/trailing-slash variants) counts only once.
					if (seen.has(key)) continue;
					seen.add(key);
				}
				// URL-less results (url: "") are always kept.
				merged.push(r);
				added++;
				kept++;
			}
			records.push({ page: pageNo, start, added });
			entries += parsed.stats.entries;
			dropped += parsed.stats.dropped;
			gotoPending += parsed.stats.gotoPending;
			if (parsed.stats.canary === "drift") canary = "drift";
		} catch (err) {
			// Page-2+ degrade (webaio): merged results stay,
			// the error becomes a status note — no throw, no further page.
			const reason = err instanceof Error ? err.message : String(err);
			records.push({ page: pageNo, start, added: 0, error: reason });
			notes.push(paginationFailureNote(pageNo, reason));
			input.tracker?.end(phase, true);
			input.notePhase?.(phase);
			break;
		}
		input.tracker?.end(phase, input.remainingMs() <= 0);
		input.notePhase?.(phase);
	}

	return {
		results: merged,
		stats: { entries, dropped, gotoPending, canary },
		records,
		notes,
	};
}