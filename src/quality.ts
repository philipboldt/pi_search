/**
 * Quality heuristics for the stats telemetry (R12, backlog C2-Quality).
 *
 * Motivation (observation VW evening 2026-12-21): Bing delivered 10/10
 * „ok" results that were all topic/hub pages (spiegel.de/thema/vw,
 * handelsblatt.com/themen/vw) — the stats said „ok, 10 results", but
 * not a single one was an article. L1 plumbing (ok/captcha/resultCount)
 * could not see that; these heuristics add the L3 quality signal:
 *
 *  - isTopicPage(): URL-only topic/hub-page detection (conservative),
 *  - freshnessParsed(): share of results with a parseable publishedAgo
 *    (freshness coverage — only meaningful on timeRange queries).
 *
 * Both are pure functions — browser/playwright-free, unit-testable like
 * urls.ts/serp-quality.ts (test/quality.test.ts). Wired by the stats
 * writer (src/stats.ts buildEntry → SearchStatsEntry.quality) and read
 * back by the report (tools/stats.ts, section „Qualität").
 */

import type { SearchResult } from "./types.js";

/**
 * Topic/hub path segments: a result URL whose FIRST path segment is
 * exactly „thema" or „themen" is a topic overview page
 * (spiegel.de/thema/vw, handelsblatt.com/themen/vw, welt.de/themen/…).
 * Exact match only — „thema-des-monats" inside a longer slug is not
 * this signal (conservative).
 */
const TOPIC_SEGMENTS: ReadonlySet<string> = new Set(["thema", "themen"]);

/**
 * Date path segment: bare year („2026") or date („2026-12", „2026-12-21")
 * as a whole path segment marks an article-style URL (news archives,
 * date-routed articles) — a topic page never carries one.
 */
const DATE_SEGMENT_RE = /^20\d{2}(?:-\d{2}(?:-\d{2})?)?$/;

/**
 * File extension on the last path segment („.html", „.pdf", „.aspx",
 * „.php", …): dot + 1–8 letters/digits at the segment end. A result URL
 * pointing at a file is a concrete page (article/document), not a hub.
 */
const FILE_EXT_RE = /\.[A-Za-z0-9]{1,8}$/;

/**
 * Topic/hub-page detection for a result URL (R12) — CONSERVATIVE:
 * false positives cost signal (an article counted as hub), false
 * negatives cost signal the other way; the rule set therefore only
 * fires on shapes a hub page reliably carries:
 *
 *  - first path segment exactly „thema"/„themen" → topic page,
 *  - single path segment WITHOUT file extension (example.com/vw) →
 *    topic page (a bare slug on the domain root is a topic/entity page),
 *
 * and deliberately returns false for:
 *  - the domain root (example.com, example.com/) — homepage, not a hub,
 *  - URLs with a date path segment (/20xx/, /20xx-12-21/…) — article,
 *  - file-extension URLs (.html, .pdf, …) — article/document,
 *  - multiple path segments without the above signals — clear article,
 *  - unparseable/empty URLs (title-less rescues carry url = "").
 *
 * Only `pathname` is inspected (query strings/fragments are ignored:
 * /thema/vw?x=1 stays a topic page). Case-sensitive on purpose (the
 * observed hub shapes are lowercase; a capitalized „Thema/…" slug is
 * rare enough to stay out of the heuristic).
 */
export function isTopicPage(url: string): boolean {
	let parsed: URL;
	try {
	(parsed = new URL(url));
	} catch {
		return false; // Unparseable/empty ("" rescues, „not-a-url") → not judgeable.
	}

	const segments = parsed.pathname.split("/").filter((s) => s !== "");
	if (segments.length === 0) return false; // Domain root → homepage, not a topic page.

	// Date path segment → article-style URL (checked BEFORE the hub
	// signals so a dated slug never slips in as a topic page).
	if (segments.some((s) => DATE_SEGMENT_RE.test(s))) return false;

	// Hub segment: first path segment is exactly „thema"/„themen".
	const first = segments[0];
	if (first !== undefined && TOPIC_SEGMENTS.has(first)) return true;

	// Single segment without file extension → topic/entity page
	// (example.com/vw); with extension → concrete file page.
	if (segments.length === 1) return first !== undefined && !FILE_EXT_RE.test(first);

	// Several segments, no hub/date/file signal → clear article.
	return false;
}

/**
 * Freshness coverage: share of results carrying a parseable
 * `publishedAgo` (0–1). `publishedAgo` rides along as an optional field
 * on the Bing news results (BingNewsResult → structurally assignable to
 * SearchResult; see src/search.ts bing news runner) — counted when it
 * is a non-empty string; null/absent/blank does NOT count.
 *
 * Returns undefined on an empty result list (no denominator — the
 * caller writes the field only when defined). Used by the stats writer
 * ONLY when the search carried a timeRange (freshness is the point of
 * a time-filtered search; without one the share says nothing).
 */
export function freshnessParsed(results: readonly SearchResult[]): number | undefined {
	if (results.length === 0) return undefined;
	let parsed = 0;
	for (const r of results) {
		const ago = (r as SearchResult & { publishedAgo?: unknown }).publishedAgo;
		if (typeof ago === "string" && ago.trim() !== "") parsed++;
	}
	return parsed / results.length;
}