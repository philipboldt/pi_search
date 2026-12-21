/**
 * A4-Tests (plan-bing-ddg-ai.md, Schritt A4): Flag-Matrix des /psearch-
 * Args-Parsers (parseGsearchArgs aus .pi/extensions/lib/schemas.ts).
 *
 * R8b-Erweiterung (plan-r6-r8.md): +page2/+page3 (→ pages), +consensus
 * (→ ranking), +nofallback/+no-fallback (→ fallback false) — inkl.
 * Kombination mit Engine-/Zeit-Flags + ValueCheck der Extension-Schemas
 * (SEARCH_RESPONSE_SCHEMA gegen eine Consensus-Response mit foundIn).
 *
 * Die D3-/Q3-Flag-Tests (+ddg/+both/+ddg-only/+google, +day…+year) leben
 * seit Q3 in test/query-filters.test.ts; hier steht die vollständige
 * Matrix inkl. der neuen Bing-/all-Flags (A4) plus die Regel „letztes
 * Engine-Flag gewinnt, engines nicht doppelt":
 *  - "+bing"            → engines ["google", "bing"] (parallel)
 *  - "+bing-only"       → engines ["bing"] (allein)
 *  - "+all"             → engines ["google", "duckduckgo", "bing"]
 *  - "+ddg"/"+both"/"+ddg-only" unverändert (Rückwärtskompatibilität)
 *  - Engine- UND Zeit-Flags kombinieren sich unabhängig
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { Check } from "typebox/value";
import {
	parseGsearchArgs, RESULT_ITEM_SCHEMA, SEARCH_RESPONSE_SCHEMA,
} from "../.pi/extensions/lib/schemas.js";

// ---------------------------------------------------------------------------
// Rückwärtskompatibilität: D3-Flags (+ddg/+both/+ddg-only/+google)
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
// Neue Flags (A4): +bing / +bing-only / +all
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
// Konflikte/Position: letztes Engine-Flag gewinnt, Flags überall im String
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
	// +google ist No-Op und überschreibt ein vorheriges Engine-Flag nicht.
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
	// Query-Wörter mit "+" in der Mitte (z. B. „C++\") bleiben Query.
	assert.deepEqual(parseGsearchArgs("C++ +bing Tutorial"), {
		query: "C++ Tutorial",
		engines: ["google", "bing"],
	});
});

// ---------------------------------------------------------------------------
// Engine- UND Zeit-Flags kombinieren (independence)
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
// R8b: pages/ranking/fallback-Flags (+page2/+page3/+consensus/+nofallback)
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
	// „C++“ bleibt Query, +consensus/+page2 werden als Flags erkannt.
	assert.deepEqual(parseGsearchArgs("C++ +consensus"), {
		query: "C++",
		ranking: "consensus",
	});
});

// ---------------------------------------------------------------------------
// R8b: Extension-Schema (SEARCH_RESPONSE_SCHEMA/RESULT_ITEM_SCHEMA) gegen
// eine Consensus-Response (foundIn + ranking, R8 Teil 1.4)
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
	// Alte Cache-Snapshots ohne foundIn/ranking bleiben gültig.
	const legacy = {
		query: "Titanic",
		results: [{ position: 1, title: "T", url: "https://t.com/1", snippet: "…" }],
		aiSummary: null,
		searchedAt: new Date().toISOString(),
		source: "google",
	};
	assert.equal(Check(SEARCH_RESPONSE_SCHEMA, legacy), true, "Legacy-Form ohne foundIn/ranking");
});