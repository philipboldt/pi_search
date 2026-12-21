/**
 * Bing NEWS vertical tests (s2): the runner runs bing.com/news/search
 * instead of bing.com/search when options.timeRange is set.
 *
 *  1. URL construction: buildBingUrl() — web vertical (timeRange
 *     unset/unknown: endpoint, param set, encoding, mkt variants) vs.
 *     news vertical (all four timeRange values: news endpoint, exactly
 *     q/count/mkt/setlang — NO filters=, NO qs=ns even with qsNs:true;
 *     the filler rule is web-vertical specific).
 *  2. Vertical decision: bingVertical() — known timeRange → "news",
 *     unset/unknown-at-runtime → "web".
 *  3. Kernel mapping (pure, mapBingNewsResults()): BingNewsResult →
 *     BingResult — snippet = freshness label as-is ("" if none),
 *     source/publishedAgo ride along as optional fields (null →
 *     absent), positions from 1, numResults cap.
 *  4. Degrade notes (bingDegradeNotes(), vertical="news"): marker note
 *     FIRST, news drift wording, filler guard skipped, 0-Treffer note;
 *     marker note is INFO (classifyStatus: level stays "ok",
 *     NEWS_VERTICAL_NOTE_RE); drift note keeps the ZERO_HIT_DRIFT_RE
 *     anchor (outcomeFailureReason failure semantics).
 *
 * No browser: the kernel itself is covered by test/bing.test.ts
 * conventions (headless Chromium vs. fixture) and the s1 fixture check.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
	buildBingUrl, bingVertical, mapBingNewsResults, type BingSearchResponse,
} from "../src/bing.js";
import { bingDegradeNotes } from "../src/search.js";
import {
	bingNewsVerticalNote, classifyStatus, NEWS_VERTICAL_NOTE_RE,
} from "../src/status.js";
import { outcomeFailureReason } from "../src/provider.js";
import type { BingNewsParseResult, SearchResult, TimeRange } from "../src/types.js";

// ---------------------------------------------------------------------------
// 1) URL construction
// ---------------------------------------------------------------------------

test("buildBingUrl: Web-Vertical (timeRange unset) — Endpoint, Params, Encoding, mkt", () => {
	const url = buildBingUrl("ig metall & co?", { language: "de" });
	const parsed = new URL(url);
	assert.equal(parsed.origin + parsed.pathname, "https://www.bing.com/search");
	assert.equal(parsed.searchParams.get("q"), "ig metall & co?", "Query-Kodierung");
	assert.equal(parsed.searchParams.get("count"), "30", "Turnstile-Bypass count=30");
	assert.equal(parsed.searchParams.get("mkt"), "de-DE");
	assert.equal(parsed.searchParams.get("setlang"), "de");
	// Web-URL-Shape: genau die vier Params (kein filters, kein qs):
	assert.deepEqual([...parsed.searchParams.keys()].sort(), ["count", "mkt", "q", "setlang"]);

	// mkt/setlang variants (mirror of the web-vertical derivation):
	assert.equal(new URL(buildBingUrl("x", { language: "en" })).searchParams.get("mkt"), "en-US");
	assert.equal(new URL(buildBingUrl("x", { language: "de-AT" })).searchParams.get("mkt"), "de-AT");
	// Default language (opts.language omitted) → de-DE:
	assert.equal(new URL(buildBingUrl("x")).searchParams.get("mkt"), "de-DE");
});

test("buildBingUrl: News-Vertical (timeRange gesetzt) — Endpoint, keine filters, kein qs", () => {
	const ranges: TimeRange[] = ["day", "week", "month", "year"];
	for (const range of ranges) {
		// qsNs:true bewusst mitgefahren: der Branch ignoriert es per Vertrag
		// (qs=ns ist Web-Vertical-spezifisch, News läuft ohne Retry).
		const url = buildBingUrl("ig metall & co?", { language: "de", timeRange: range, qsNs: true });
		const parsed = new URL(url);
		assert.equal(
			parsed.origin + parsed.pathname,
			"https://www.bing.com/news/search",
			`timeRange=${range}: News-Endpoint erwartet`,
		);
		// Genau vier Params: die News-Vertical IST die Frische-Ansicht —
		// kein filters= (qft sortbydate unnötig), kein qs=ns.
		assert.deepEqual(
			[...parsed.searchParams.keys()].sort(),
			["count", "mkt", "q", "setlang"],
			`timeRange=${range}: nur q/count/mkt/setlang erwartet`,
		);
		assert.equal(parsed.searchParams.get("q"), "ig metall & co?", "Query-Kodierung");
		assert.equal(parsed.searchParams.get("count"), "30", "Turnstile-Bypass count=30");
		assert.equal(parsed.searchParams.get("mkt"), "de-DE");
		assert.equal(parsed.searchParams.get("setlang"), "de");
	}
});

// ---------------------------------------------------------------------------
// 2) Vertical decision
// ---------------------------------------------------------------------------

test("bingVertical: bekannter timeRange → news, sonst web", () => {
	assert.equal(bingVertical(undefined), "web");
	// Unknown at runtime (raw tool input, e. g. "fortnight") → web,
	// wie der Web-Vertical ohne filters (Google default rule):
	assert.equal(bingVertical("fortnight" as TimeRange), "web");
	for (const range of ["day", "week", "month", "year"] as TimeRange[]) {
		assert.equal(bingVertical(range), "news", `timeRange=${range} → news`);
	}
});

// ---------------------------------------------------------------------------
// 3) Kernel mapping (pure)
// ---------------------------------------------------------------------------

/** Small inline fixture: kernel shape (BingNewsParseResult), 3 cards. */
const NEWS_PARSED: BingNewsParseResult = {
	results: [
		{
			title: "Volkswagen: IG Metall ruft zu Warnstreiks auf",
			url: "https://www.spiegel.de/wirtschaft/ig-metall-a1a2b3c4.html",
			source: "DER SPIEGEL",
			publishedAgo: "Vor 5 Stunden",
		},
		{
			title: "Tarifrunde: Mehr Geld für Metall-Beschäftigte",
			url: "https://www.bild.de/wirtschaft/tarifrunde-6f7e8d9c.html",
			source: null,
			publishedAgo: "Vor einem Tag",
		},
		{
			title: "IG Metall: Überblick zur Lohnrunde",
			url: "https://www.handelsblatt.com/unternehmen/ig-metall-ueberblick.html",
			source: "HANDLSBLATT",
			publishedAgo: null,
		},
	],
	stats: { entries: 3, canary: "ok" },
};

test("mapBingNewsResults: Snippet = Frische-Label, source/publishedAgo riding along", () => {
	const results: SearchResult[] = mapBingNewsResults(NEWS_PARSED, 10);
	assert.equal(results.length, 3);
	// Positions from 1:
	assert.deepEqual(results.map((r) => r.position), [1, 2, 3]);

	// Card 1: freshness → snippet, source rides along.
	const first = results[0]!;
	assert.equal(first.title, "Volkswagen: IG Metall ruft zu Warnstreiks auf");
	assert.equal(first.url, "https://www.spiegel.de/wirtschaft/ig-metall-a1a2b3c4.html");
	assert.equal(first.snippet, "Vor 5 Stunden", "Snippet = Frische-Label as-is");
	assert.equal((first as { source?: string }).source, "DER SPIEGEL");
	assert.equal((first as { publishedAgo?: string }).publishedAgo, "Vor 5 Stunden");

	// Card 2: source null → field ABSENT (exactOptionalPropertyTypes).
	const second = results[1]!;
	assert.equal(second.snippet, "Vor einem Tag");
	assert.ok(!("source" in second), "source=null → Feld fehlt");
	assert.equal((second as { publishedAgo?: string }).publishedAgo, "Vor einem Tag");

	// Card 3: publishedAgo null → snippet "" + field absent.
	const third = results[2]!;
	assert.equal(third.snippet, "", "publishedAgo=null → Snippet leer");
	assert.ok(!("publishedAgo" in third), "publishedAgo=null → Feld fehlt");
	assert.equal((third as { source?: string }).source, "HANDLSBLATT");
});

test("mapBingNewsResults: numResults-Cap (News-Kernel liefert bis 20)", () => {
	const capped = mapBingNewsResults(NEWS_PARSED, 2);
	assert.equal(capped.length, 2, "Cap auf numResults");
	assert.deepEqual(capped.map((r) => r.title), [
		"Volkswagen: IG Metall ruft zu Warnstreiks auf",
		"Tarifrunde: Mehr Geld für Metall-Beschäftigte",
	]);
});

// ---------------------------------------------------------------------------
// 4) Degrade notes (vertical="news")
// ---------------------------------------------------------------------------

/** News article titles that share NO query term with the query. */
const NEWS_TITLES = [
	"Volkswagen: IG Metall ruft zu Warnstreiks auf",
	"Tarifrunde: Mehr Geld für Metall-Beschäftigte",
	"Ilmosterben: Warnstreks bei VW",
];

function newsRes(
	canary: "ok" | "drift",
	count: number,
): Pick<BingSearchResponse, "canary" | "results" | "stats"> {
	return {
		canary,
		results: NEWS_TITLES.slice(0, count).map((title, i) => ({
			position: i + 1,
			title,
			url: `https://example.com/${i + 1}`,
			snippet: "Vor 5 Stunden",
		})),
		stats: { entries: count, dropped: 0, ads: 0, canary },
	};
}

test("bingDegradeNotes: News-Vertical — Marker-Note, kein Filler-Guard", () => {
	// Canary ok + 0-relevante Titel: nur die Marker-Note (der Filler-Guard
	// ist Web-Vertical-spezifisch — kein Filler-Note auf News-Karten):
	const notes = bingDegradeNotes(
		"ig metall", newsRes("ok", 3), "none", "news", "day",
	);
	assert.deepEqual(notes, ["bing: News-Vertical (timeRange=day)"]);
	// Marker-Note trägt das Regex-Anchor-Format (Round-Trip):
	assert.ok(NEWS_VERTICAL_NOTE_RE.test(notes[0] ?? ""));
	assert.equal(notes[0], bingNewsVerticalNote("day"));
	// INFO-Semantik: Level bleibt "ok" (wie deferred-only):
	assert.equal(classifyStatus(notes), "ok");
	// Defensive: vertical="news" ohne timeRange → keine Marker-Note:
	assert.deepEqual(bingDegradeNotes("ig metall", newsRes("ok", 3), "none", "news"), []);
});

test("bingDegradeNotes: News-Vertical — Drift-Notiz nennt news-card-Selektor", () => {
	const notes = bingDegradeNotes(
		"ig metall", newsRes("drift", 0), "none", "news", "week",
	);
	assert.deepEqual(notes, [
		"bing: News-Vertical (timeRange=week)",
		"bing: Selector-Drift oder Turnstile-Wall (keine news-card-Blöcke)",
	]);
	// Marker allein bleibt "ok", mit Drift-Note → "degraded":
	assert.equal(classifyStatus([notes[0]!]), "ok");
	assert.equal(classifyStatus(notes), "degraded");
	// Drift-Note behält den ZERO_HIT_DRIFT_RE-Anker „Selector-Drift"
	// (outcomeFailureReason → Health-Store failure semantics; Dummy-Result
	// damit nicht zuerst die 0-Treffer-Regel zieht):
	const failure = outcomeFailureReason({
		results: [{ position: 1, title: "Dummy", url: "https://example.com/1", snippet: "" }],
		notes,
		phaseTimings: [],
		wallTimeMs: 100,
	});
	assert.equal(failure, notes[1]);
});

test("bingDegradeNotes: News-Vertical — 0 Treffer-Note hinter der Marker-Note", () => {
	const notes = bingDegradeNotes(
		"ig metall", newsRes("ok", 0), "none", "news", "year",
	);
	assert.deepEqual(notes, [
		"bing: News-Vertical (timeRange=year)",
		"bing: 0 Treffer extrahiert",
	]);
	assert.equal(classifyStatus(notes), "degraded");
});

test("bingDegradeNotes: Regression — vertical-Default web (kein Marker)", () => {
	// Ohne 4. Argument (Default "web"): wie bisher — Filler-Guard läuft,
	// Drift-Notiz nennt li.b_algo:
	const filler = bingDegradeNotes("elon musk news", newsRes("ok", 3));
	assert.deepEqual(filler, ["bing: Filler-SERP erkannt (3/3 Top-Titel ohne Query-Bezug)"]);
	const drift = bingDegradeNotes("ig metall", newsRes("drift", 0), "none");
	assert.deepEqual(drift, ["bing: Selector-Drift oder Turnstile-Wall (keine li.b_algo-Blöcke)"]);
});
