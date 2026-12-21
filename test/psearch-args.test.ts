/**
 * A4 tests (plan-bing-ddg-ai.md, step A4): flag matrix of the /psearch-
 * args parser (parseGsearchArgs from .pi/extensions/lib/schemas.ts).
 *
 * R8b extension (plan-r6-r8.md): +page2/+page3 (→ pages), +consensus
 * (→ ranking), +nofallback/+no-fallback (→ fallback false) — incl.
 * combination with engine/time flags + ValueCheck of the extension schemas
 * (SEARCH_RESPONSE_SCHEMA against a consensus response with foundIn).
 *
 * The D3-/Q3 flag tests (+ddg/+both/+ddg-only/+google, +day…+year) live
 * since Q3 in test/query-filters.test.ts; here stands the full
 * matrix incl. the new bing/all flags (A4) plus the rule „last
 * engine flag wins, engines not doubled":
 *  - "+bing"            → engines ["google", "bing"] (parallel)
 *  - "+bing-only"       → engines ["bing"] (alone)
 *  - "+all"             → engines ["google", "duckduckgo", "bing"]
 *  - "+ddg"/"+both"/"+ddg-only" unchanged (backwards compatibility)
 *  - engine AND time flags combine independently
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { Check } from "typebox/value";
import {
	parseGsearchArgs, RESULT_ITEM_SCHEMA, SEARCH_RESPONSE_SCHEMA,
} from "../.pi/extensions/lib/schemas.js";

// ---------------------------------------------------------------------------
// Backwards compatibility: D3 flags (+ddg/+both/+ddg-only/+google)
// ---------------------------------------------------------------------------

test("A4: parseGsearchArgs — ohne Flag → engines/timeRange fehlen", () => {
	assert.deepEqual(parseGsearchArgs("Titanic Cast"), { query: "Titanic Cast" });
	assert.deepEqual(parseGsearchArgs(""), { query: "" });
});

test("A4: parseGsearchArgs — D3-Flags bleiben unverändert", () => {
	assert.deepEqual(parseGsearchArgs("Titanic +ddg"), {
		query: "Titanic",
		engines: ["google", "duckduckgo"],
	});
	assert.deepEqual(parseGsearchArgs("+both Titanic"), {
		query: "Titanic",
		engines: ["google", "duckduckgo"],
	});
	assert.deepEqual(parseGsearchArgs("Titanic +DDG-ONLY"), {
		query: "Titanic",
		engines: ["duckduckgo"],
	}, "case-insensitive");
	assert.deepEqual(parseGsearchArgs("Titanic +ddgonly"), {
		query: "Titanic",
		engines: ["duckduckgo"],
	});
	assert.deepEqual(parseGsearchArgs("Titanic +google"), {
		query: "Titanic",
		engines: ["google"],
	});
});

// ---------------------------------------------------------------------------
// New flags (A4): +bing / +bing-only / +all
// ---------------------------------------------------------------------------

test("A4: parseGsearchArgs — +bing → google+bing parallel", () => {
	assert.deepEqual(parseGsearchArgs("Bosch News +bing"), {
		query: "Bosch News",
		engines: ["google", "bing"],
	});
	assert.deepEqual(parseGsearchArgs("+BING Bosch"), {
		query: "Bosch",
		engines: ["google", "bing"],
	}, "case-insensitive");
});

test("A4: parseGsearchArgs — +bing-only → nur bing", () => {
	assert.deepEqual(parseGsearchArgs("Bosch News +bing-only"), {
		query: "Bosch News",
		engines: ["bing"],
	});
	assert.deepEqual(parseGsearchArgs("+bingonly Bosch"), {
		query: "Bosch",
		engines: ["bing"],
	});
});

test("A4: parseGsearchArgs — +all → google+duckduckgo+bing", () => {
	assert.deepEqual(parseGsearchArgs("Titanic +all"), {
		query: "Titanic",
		engines: ["google", "duckduckgo", "bing"],
	});
	assert.deepEqual(parseGsearchArgs("+ALL Titanic"), {
		query: "Titanic",
		engines: ["google", "duckduckgo", "bing"],
	});
});

// ---------------------------------------------------------------------------
// Conflicts/position: last engine flag wins, flags anywhere in the string
// ---------------------------------------------------------------------------

test("A4: parseGsearchArgs — letztes Engine-Flag gewinnt", () => {
	assert.deepEqual(parseGsearchArgs("Titanic +ddg +bing"), {
		query: "Titanic",
		engines: ["google", "bing"],
	});
	assert.deepEqual(parseGsearchArgs("Titanic +all +ddg-only"), {
		query: "Titanic",
		engines: ["duckduckgo"],
	});
	// +google is a no-op and does not override a previous engine flag.
	assert.deepEqual(parseGsearchArgs("Titanic +bing +google"), {
		query: "Titanic",
		engines: ["google", "bing"],
	});
});

test("A4: parseGsearchArgs — Flags stehen beliebig in der Query", () => {
	assert.deepEqual(parseGsearchArgs("+all Bosch News 2026"), {
		query: "Bosch News 2026",
		engines: ["google", "duckduckgo", "bing"],
	});
	// Query words with "+" in the middle (e.g. „C++") stay query.
	assert.deepEqual(parseGsearchArgs("C++ +bing Tutorial"), {
		query: "C++ Tutorial",
		engines: ["google", "bing"],
	});
});

// ---------------------------------------------------------------------------
// Engine AND time flags combine (independence)
// ---------------------------------------------------------------------------

test("A4: parseGsearchArgs — Engine- UND Zeit-Flags kombinieren", () => {
	assert.deepEqual(parseGsearchArgs("Bosch News +bing +day"), {
		query: "Bosch News",
		engines: ["google", "bing"],
		timeRange: "day",
	});
	assert.deepEqual(parseGsearchArgs("Bosch +all +WEEK"), {
		query: "Bosch",
		engines: ["google", "duckduckgo", "bing"],
		timeRange: "week",
	});
	assert.deepEqual(parseGsearchArgs("+bing-only News +year"), {
		query: "News",
		engines: ["bing"],
		timeRange: "year",
	});
});

// ---------------------------------------------------------------------------
// R8b: pages/ranking/fallback flags (+page2/+page3/+consensus/+nofallback)
// ---------------------------------------------------------------------------

test("R8b: parseGsearchArgs — R6/R8-Flags ohne Kombination", () => {
	assert.deepEqual(parseGsearchArgs("Titanic +page2"), { query: "Titanic", pages: 2 });
	assert.deepEqual(parseGsearchArgs("+PAGE3 Titanic"), {
		query: "Titanic",
		pages: 3,
	}, "case-insensitive");
	assert.deepEqual(parseGsearchArgs("Titanic +consensus"), {
		query: "Titanic",
		ranking: "consensus",
	});
	assert.deepEqual(parseGsearchArgs("Titanic +nofallback"), {
		query: "Titanic",
		fallback: false,
	});
	assert.deepEqual(parseGsearchArgs("Titanic +no-fallback"), {
		query: "Titanic",
		fallback: false,
	});
});

test("R8b: parseGsearchArgs — R6/R8-Flags kombinieren sich unabhängig", () => {
	assert.deepEqual(parseGsearchArgs("Bosch +all +consensus +page2"), {
		query: "Bosch",
		engines: ["google", "duckduckgo", "bing"],
		ranking: "consensus",
		pages: 2,
	});
	assert.deepEqual(parseGsearchArgs("+bing-only News +day +nofallback +page3"), {
		query: "News",
		engines: ["bing"],
		timeRange: "day",
		pages: 3,
		fallback: false,
	});
	// „C++" stays query, +consensus/+page2 are recognized as flags.
	assert.deepEqual(parseGsearchArgs("C++ +consensus"), {
		query: "C++",
		ranking: "consensus",
	});
});

// ---------------------------------------------------------------------------
// R8b: extension schema (SEARCH_RESPONSE_SCHEMA/RESULT_ITEM_SCHEMA) against
// a consensus response (foundIn + ranking, R8 part 1.4)
// ---------------------------------------------------------------------------

test("R8b: SEARCH_RESPONSE_SCHEMA — Consensus-Response mit foundIn/ranking validiert", () => {
	const response = {
		query: "Titanic",
		results: [
			{
				position: 1,
				title: "Titanic — Wikipedia",
				url: "https://de.wikipedia.org/wiki/Titanic",
				snippet: "…",
				foundIn: ["google", "bing"],
			},
			{
				position: 2,
				title: "URL-los gerettet",
				url: "",
				snippet: "…",
				resolvedVia: "title",
			},
		],
		aiSummary: null,
		searchedAt: new Date().toISOString(),
		source: "google",
		ranking: "consensus",
		status: { level: "ok", notes: [] },
	};
	assert.equal(Check(SEARCH_RESPONSE_SCHEMA, response), true);
	assert.equal(Check(RESULT_ITEM_SCHEMA, response.results[0]), true);
	// Old cache snapshots without foundIn/ranking stay valid.
	const legacy = {
		query: "Titanic",
		results: [{ position: 1, title: "T", url: "https://t.com/1", snippet: "…" }],
		aiSummary: null,
		searchedAt: new Date().toISOString(),
		source: "google",
	};
	assert.equal(Check(SEARCH_RESPONSE_SCHEMA, legacy), true, "Legacy-Form ohne foundIn/ranking");
});