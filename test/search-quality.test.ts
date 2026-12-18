/**
 * Q1-Tests (plan-search-quality.md, Schritt "Treffer-Vielfalt"):
 *  - Domain-Dedupe (src/dedupe.ts): max. 2 Treffer pro Domain, Rest
 *    rutscht nach hinten (Reihenfolge der Besten bleibt stabil).
 *  - Result-Mapping (search.ts mapParsedResults): numResults-Cap,
 *    URL-lose Rettungen (url: "", resolvedVia: "title") behalten ihre
 *    Position, goto-Ziele werden eingezogen.
 *  - Cap-Konstante NUM_RESULTS_MAX (10→20).
 *  - Scroll-Konstanten (SCROLL_MAX_ROUNDS 3→5, SCROLL_FAST_PATH_MIN_HITS
 *    10→15) + Fastpath-/Runden-Cap-Verhalten mit Fake-Page.
 *
 * Parser-Fixture-Tests (URL-lose Rettung + Verwerfung) liegen in
 * test/parser.test.ts (serp3.html), da sie den Browser-Kernel brauchen.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mapParsedResults, NUM_RESULTS_MAX } from "../src/search.js";
import { applyDomainDedupe, domainOf, MAX_PER_DOMAIN } from "../src/dedupe.js";
import {
	scrollUntilResultsStabilize, SCROLL_MAX_ROUNDS, SCROLL_FAST_PATH_MIN_HITS,
} from "../src/serp.js";
import type { ParsedSerp, SearchResult } from "../src/types.js";
import type { Page } from "playwright";

// ---------------------------------------------------------------------------
// Domain-Dedupe (rein, ohne Browser)
// ---------------------------------------------------------------------------

test("Dedupe: domainOf extrahiert die registrable Domain", () => {
	assert.equal(domainOf("https://www.Example.com/a/b"), "example.com");
	assert.equal(domainOf("https://example.com"), "example.com");
	// URL-lose Rettungen und Schrott zählen nicht in den Domain-Counter.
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
	// example.com: ex1+ex2 bleiben vorn (Originalposition), ex3/ex4
	// (inkl. www-Variante → gleiche Domain) rutschen hinter die Primärliste.
	assert.deepEqual(
		deduped.map((r) => r.tag),
		["ex1", "beta1", "ex2", "ex3", "ex4"],
	);
	// URL-lose Rettungen bleiben immer in der Primärliste.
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
// Result-Mapping: Cap, Rettungen, goto-Ziele (rein, ohne Browser)
// ---------------------------------------------------------------------------

/** Roh-Treffer-Hilfe für die Mapping-Tests. */
function raw(i: number, domain = "example.com"): ParsedSerp["results"][number] {
	return {
		title: `Treffer ${i}`,
		url: `https://${domain}/page-${i}`,
		snippet: `Snippet ${i}.`,
		resolvedVia: "direct",
	};
}

test("Cap: numResults 15 → bis zu 15 Treffer durchgereicht (Cap-Konstante 20)", () => {
	// Konstante selbst (Clamp in googleSearch() ist hier nicht erreichbar).
	assert.equal(NUM_RESULTS_MAX, 20, "Q1: numResults-Cap 10→20");
	// 20 verschiedene Domains (kein Dedupe-Effekt) → Cap 15 schneidet.
	const parsed = Array.from({ length: 20 }, (_, i) => raw(i, `domain${i}.com`));
	const results = mapParsedResults(parsed, 15, new Map());
	assert.equal(results.length, 15, "numResults 15 → genau 15 Treffer");
	assert.deepEqual(results.map((r) => r.position), Array.from({ length: 15 }, (_, i) => i + 1));
	// Erstbeste bleiben vorn (Reihenfolge stabil).
	assert.equal(results[0]!.url, "https://domain0.com/page-0");
	// numResults über der Listenlänge → alles durch (Clamp klemmt oben).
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
	// Als SearchResult-Form typisiert (url ist String, darf "" sein).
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
	// 7 Treffer: 4× example.com vorn + beta/gamma/delta — ohne Dedupe
	// würden die ersten 4 Slots komplett example.com gehören; mit Dedupe
	// hält example.com nur seine 2 erlaubten Slots und beta/gamma rutschen
	// into die Liste (delta bleibt overflow).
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
	// 4 Slots, example.com maximal 2× → mindestens 3 verschiedene Domains
	// (ohne Dedupe wären es 1 sein: example.com ×4).
	assert.equal(new Set(domains).size, 3, "example.com maximal 2 Slots, Rest divers");
	assert.equal(
		domains.filter((d) => d === "example.com").length,
		MAX_PER_DOMAIN,
		"example.com hält genau seine 2 erlaubten Slots",
	);
	// Reihenfolge der Besten bleibt stabil.
	assert.equal(results[0]!.url, "https://example.com/page-1");
	assert.equal(results[1]!.url, "https://example.com/page-2");
	assert.equal(results[2]!.url, "https://beta.example/page-5");
	assert.equal(results[3]!.url, "https://gamma.example/page-6");
});

// ---------------------------------------------------------------------------
// Scroll-Konstanten + Verhalten (Fake-Page, ohne Browser)
// ---------------------------------------------------------------------------

test("Scroll-Konstanten (Q1): Runden-Cap 5, Fastpath-Schwelle 15", () => {
	assert.equal(SCROLL_MAX_ROUNDS, 5, "Q1: SCROLL_MAX_ROUNDS 3→5");
	assert.equal(SCROLL_FAST_PATH_MIN_HITS, 15, "Q1: SCROLL_FAST_PATH_MIN_HITS 10→15");
});

/**
 * Fake-Page für scrollUntilResultsStabilize: page.evaluate() liefert je
 * nach Funktionsquelle entweder den nächsten Count aus der Skript-Queue
 * (querySelectorAll-Zähler) oder ist ein No-Op (scrollBy aus humanScroll).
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
	// Ab SCROLL_FAST_PATH_MIN_HITS Treffern requiredStable = 1: die erste
	// (stabile) Runde beendet die Schleife.
	const { page, countCalls } = fakePage([16, 16, 16, 16]);
	await scrollUntilResultsStabilize(page, () => 10_000);
	// 1 Initialzählung + 1 Rundenzählung.
	assert.equal(countCalls(), 2, "16 Treffer → 1 stabile Runde genügt");
});

test("Scroll-Runden-Cap: nie stabil → genau SCROLL_MAX_ROUNDS Runden", async () => {
	// Count wächst jede Runde → stableRounds resettet → Cap 5 greift.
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
	// Nur die Initialzählung (serp.ts zählt vor der Schleife), keine Runde.
	assert.equal(countCalls(), 1, "Deadline ≤ 0 → keine Scroll-Runde");
});