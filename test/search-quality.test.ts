/**
 * Q1 tests (plan-search-quality.md, step "result diversity"):
 *  - domain dedupe (src/dedupe.ts): max. 2 results per domain, the rest
 *    slips to the back (order of the best stays stable).
 *  - result mapping (src/goto.ts mapParsedResults): numResults cap,
 *    URL-less rescues (url: "", resolvedVia: "title") keep their
 *    position, goto targets are pulled in.
 *  - cap constant NUM_RESULTS_MAX (10→20).
 *  - scroll constants (SCROLL_MAX_ROUNDS 3→5, SCROLL_FAST_PATH_MIN_HITS
 *    10→15) + fastpath/round-cap behavior with fake page.
 *
 * Parser fixture tests (URL-less rescue + dropping) live in
 * test/parser.test.ts (serp3.html), since they need the browser kernel.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mapParsedResults, NUM_RESULTS_MAX } from "../src/goto.js";
import { applyDomainDedupe, domainOf, MAX_PER_DOMAIN } from "../src/dedupe.js";
import {
	scrollUntilResultsStabilize, SCROLL_MAX_ROUNDS, SCROLL_FAST_PATH_MIN_HITS,
} from "../src/serp.js";
import type { ParsedSerp, SearchResult } from "../src/types.js";
import type { Page } from "playwright";

// ---------------------------------------------------------------------------
// Domain dedupe (pure, without browser)
// ---------------------------------------------------------------------------

test("Dedupe: domainOf extrahiert die registrable Domain", () => {
	assert.equal(domainOf("https://www.Example.com/a/b"), "example.com");
	assert.equal(domainOf("https://example.com"), "example.com");
	// URL-less rescues and junk don't count in the domain counter.
	assert.equal(domainOf(""), null);
	assert.equal(domainOf("nicht-eine-url"), null);
});

test("Dedupe: pro Domain max. 2 Treffer, Rest rutscht nach hinten", () => {
	assert.equal(MAX_PER_DOMAIN, 2, "Q1-Konstante: max. 2 Treffer pro Domain");
	const results = [
		{ url: "https://example.com/a", tag: "ex1" },
		{ url: "https://beta.example/x", tag: "beta1" },
		{ url: "https://example.com/b", tag: "ex2" },
		{ url: "https://example.com/c", tag: "ex3" },
		{ url: "https://www.example.com/d", tag: "ex4" },
	];
	const deduped = applyDomainDedupe(results);
	// example.com: ex1+ex2 stay up front (original position), ex3/ex4
	// (incl. www variant → same domain) slip behind the primary list.
	assert.deepEqual(
		deduped.map((r) => r.tag),
		["ex1", "beta1", "ex2", "ex3", "ex4"],
	);
	// URL-less rescues always stay in the primary list.
	const withRescue = [
		{ url: "", tag: "rescue" },
		{ url: "https://example.com/a", tag: "ex1" },
		{ url: "https://example.com/b", tag: "ex2" },
		{ url: "https://example.com/c", tag: "ex3" },
	];
	assert.deepEqual(applyDomainDedupe(withRescue).map((r) => r.tag), [
		"rescue", "ex1", "ex2", "ex3",
	]);
});

// ---------------------------------------------------------------------------
// Result mapping: cap, rescues, goto targets (pure, without browser)
// ---------------------------------------------------------------------------

/** Raw-result helper for the mapping tests. */
function raw(i: number, domain = "example.com"): ParsedSerp["results"][number] {
	return {
		title: `Treffer ${i}`,
		url: `https://${domain}/page-${i}`,
		snippet: `Snippet ${i}.`,
		resolvedVia: "direct",
	};
}

test("Cap: numResults 15 → bis zu 15 Treffer durchgereicht (Cap-Konstante 20)", () => {
	// The constant itself (clamp in googleSearch() is not reachable here).
	assert.equal(NUM_RESULTS_MAX, 20, "Q1: numResults-Cap 10→20");
	// 20 different domains (no dedupe effect) → cap 15 cuts.
	const parsed = Array.from({ length: 20 }, (_, i) => raw(i, `domain${i}.com`));
	const results = mapParsedResults(parsed, 15, new Map());
	assert.equal(results.length, 15, "numResults 15 → genau 15 Treffer");
	assert.deepEqual(results.map((r) => r.position), Array.from({ length: 15 }, (_, i) => i + 1));
	// First-best stay up front (order stable).
	assert.equal(results[0]!.url, "https://domain0.com/page-0");
	// numResults above the list length → everything through (clamp caps at the top).
	assert.equal(mapParsedResults(parsed, 25, new Map()).length, 20);
});

test("Mapping: URL-lose Rettung behält Position (url: \"\", resolvedVia: \"title\")", () => {
	const parsed: ParsedSerp["results"] = [
		raw(1, "a.example"),
		{ title: "Ohne URL", url: "", snippet: "Nur Titel und Snippet.", resolvedVia: "title" },
		raw(3, "c.example"),
	];
	const results = mapParsedResults(parsed, 10, new Map());
	assert.equal(results.length, 3, "Rettung verdrängt keinen Slot");
	assert.equal(results[1]!.position, 2, "Position bleibt erhalten");
	assert.equal(results[1]!.url, "");
	assert.equal(results[1]!.resolvedVia, "title");
	assert.equal(results[1]!.snippet, "Nur Titel und Snippet.");
	// Typed as SearchResult form (url is string, may be "").
	const typed: SearchResult = results[1]!;
	assert.equal(typeof typed.url, "string");
});

test("Mapping: goto-Ziel aus gotoMap winscht (resolvedVia 'goto')", () => {
	const parsed: ParsedSerp["results"] = [
		{
			title: "Goto Treffer",
			url: "https://cite-fallback.example/a",
			snippet: "S.",
			resolvedVia: "cite",
			gotoHref: "/goto?url=CAESblob",
		},
	];
	const results = mapParsedResults(parsed, 10, new Map([["/goto?url=CAESblob", "https://real.example/ziel"]]));
	assert.equal(results[0]!.url, "https://real.example/ziel");
	assert.equal(results[0]!.resolvedVia, "goto");
	assert.equal(results[0]!.gotoHref, "/goto?url=CAESblob");
});

test("Mapping: Domain-Dedupe wirkt VOR dem numResults-Slice (Slots effizient)", () => {
	// 7 results: 4× example.com up front + beta/gamma/delta — without dedupe
	// the first 4 slots would belong to example.com entirely; with dedupe
	// example.com holds only its 2 allowed slots and beta/gamma slip
	// into the list (delta stays overflow).
	const parsed: ParsedSerp["results"] = [
		raw(1, "example.com"),
		raw(2, "example.com"),
		raw(3, "example.com"),
		raw(4, "example.com"),
		raw(5, "beta.example"),
		raw(6, "gamma.example"),
		raw(7, "delta.example"),
	];
	const results = mapParsedResults(parsed, 4, new Map());
	assert.equal(results.length, 4);
	const domains = results.map((r) => domainOf(r.url));
	// 4 slots, example.com max 2× → at least 3 different domains
	// (without dedupe it would be 1: example.com ×4).
	assert.equal(new Set(domains).size, 3, "example.com maximal 2 Slots, Rest divers");
	assert.equal(
		domains.filter((d) => d === "example.com").length,
		MAX_PER_DOMAIN,
		"example.com hält genau seine 2 erlaubten Slots",
	);
	// Order of the best stays stable.
	assert.equal(results[0]!.url, "https://example.com/page-1");
	assert.equal(results[1]!.url, "https://example.com/page-2");
	assert.equal(results[2]!.url, "https://beta.example/page-5");
	assert.equal(results[3]!.url, "https://gamma.example/page-6");
});

// ---------------------------------------------------------------------------
// Scroll constants + behavior (fake page, without browser)
// ---------------------------------------------------------------------------

test("Scroll-Konstanten (Q1): Runden-Cap 5, Fastpath-Schwelle 15", () => {
	assert.equal(SCROLL_MAX_ROUNDS, 5, "Q1: SCROLL_MAX_ROUNDS 3→5");
	assert.equal(SCROLL_FAST_PATH_MIN_HITS, 15, "Q1: SCROLL_FAST_PATH_MIN_HITS 10→15");
});

/**
 * Fake page for scrollUntilResultsStabilize: page.evaluate() delivers depending
 * on the function source either the next count from the script queue
 * (querySelectorAll counter) or is a no-op (scrollBy from humanScroll).
 */
function fakePage(counts: number[]): { page: Page; countCalls: () => number } {
	let i = 0;
	const page = {
		evaluate: (fn: (d?: number) => unknown) => {
			if (String(fn).includes("scrollBy")) return Promise.resolve(null);
			const count = counts[Math.min(i, counts.length - 1)]!;
			i++;
			return Promise.resolve(count);
		},
		waitForTimeout: () => Promise.resolve(),
	};
	return { page: page as unknown as Page, countCalls: () => i };
}

test("Scroll-Fastpath: ab 15 Treffern genügt EINE stabile Runde", async () => {
	// From SCROLL_FAST_PATH_MIN_HITS results requiredStable = 1: the first
	// (stable) round ends the loop.
	const { page, countCalls } = fakePage([16, 16, 16, 16]);
	await scrollUntilResultsStabilize(page, () => 10_000);
	// 1 initial count + 1 round count.
	assert.equal(countCalls(), 2, "16 Treffer → 1 stabile Runde genügt");
});

test("Scroll-Runden-Cap: nie stabil → genau SCROLL_MAX_ROUNDS Runden", async () => {
	// Count grows every round → stableRounds resets → cap 5 kicks in.
	const { page, countCalls } = fakePage([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
	await scrollUntilResultsStabilize(page, () => 10_000);
	assert.equal(
		countCalls(),
		1 + SCROLL_MAX_ROUNDS,
		"Initialzählung + genau 5 Runden (Q1-Cap)",
	);
});

test("Scroll-Deadline: remaining() ≤ 0 bricht vor der ersten Runde ab", async () => {
	const { page, countCalls } = fakePage([4, 4, 4]);
	await scrollUntilResultsStabilize(page, () => 0);
	// Only the initial count (serp.ts counts before the loop), no round.
	assert.equal(countCalls(), 1, "Deadline ≤ 0 → keine Scroll-Runde");
});