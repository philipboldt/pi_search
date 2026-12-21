/**
 * Q3 tests (plan-search-quality.md, step "Query filters"):
 *  - timeRange → Google tbs mapping (navigate.ts timeRangeToTbs):
 *    day→qdr:d, week→qdr:w, month→qdr:m, year→qdr:y; unknown → no tbs.
 *  - gl default from hl (glFromHl): de→DE, region suffix pt-BR→BR.
 *  - URL building (buildSearchUrl): tbs/gl combinations, missing/unknown
 *    timeRange → NO tbs parameter, gl default from hl, explicit gl
 *    overrides the default.
 *  - Extension parameters (parseGsearchArgs from .pi/extensions/schemas.ts):
 *    engine flags (D3) are preserved, +day/+week/+month/+year → timeRange.
 *
 * The live part (tbs/gl carries through the human path, SERP renders with
 * the filter) is verified via a live smoke (tools/smoke-q3-freshness.ts),
 * since it needs the real browser.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
	buildSearchUrl, glFromHl, timeRangeToTbs,
} from "../src/navigate.js";
import { parseGsearchArgs } from "../.pi/extensions/lib/schemas.js";
import type { TimeRange } from "../src/types.js";

// ---------------------------------------------------------------------------
// timeRange → tbs (pure, without browser)
// ---------------------------------------------------------------------------

test("Q3: timeRangeToTbs mappt alle vier Filter", () => {
	assert.equal(timeRangeToTbs("day"), "qdr:d");
	assert.equal(timeRangeToTbs("week"), "qdr:w");
	assert.equal(timeRangeToTbs("month"), "qdr:m");
	assert.equal(timeRangeToTbs("year"), "qdr:y");
	assert.equal(timeRangeToTbs(undefined), undefined, "fehlendes timeRange → kein tbs");
});

test("Q3: timeRangeToTbs — Laufzeit-Unbekanntes → kein tbs", () => {
	// Deliberate cast: raw inputs (tool params/flags) could accept any
	// string; the mapping then falls back leniently to „no tbs".
	assert.equal(timeRangeToTbs("fortnight" as TimeRange), undefined);
	assert.equal(timeRangeToTbs("" as TimeRange), undefined);
});

// ---------------------------------------------------------------------------
// hl → gl default
// ---------------------------------------------------------------------------

test("Q3: glFromHl leitet den Regions-Default aus hl ab", () => {
	assert.equal(glFromHl("de"), "DE", "Plan-Mapping: de→DE");
	assert.equal(glFromHl("en"), "EN");
	// hl with region suffix: the suffix carries the region.
	assert.equal(glFromHl("pt-BR"), "BR");
	assert.equal(glFromHl("zh-TW"), "TW");
	// Degraded case: empty → DE (search default).
	assert.equal(glFromHl(""), "DE");
});

// ---------------------------------------------------------------------------
// URL building (direct-URL path)
// ---------------------------------------------------------------------------

test("Q3: buildSearchUrl — Basis trägt q/hl/num/gl (gl-Default aus hl)", () => {
	const url = new URL(buildSearchUrl("Bosch News", "de"));
	assert.equal(url.origin + url.pathname, "https://www.google.com/search");
	assert.equal(url.searchParams.get("q"), "Bosch News");
	assert.equal(url.searchParams.get("hl"), "de");
	assert.equal(url.searchParams.get("num"), "20");
	assert.equal(url.searchParams.get("gl"), "DE", "gl-Default: hl de → DE");
	assert.equal(url.searchParams.get("tbs"), null, "ohne timeRange → kein tbs");
});

test("Q3: buildSearchUrl — jede timeRange trägt das passende tbs", () => {
	const cases: Array<[TimeRange, string]> = [
		["day", "qdr:d"],
		["week", "qdr:w"],
		["month", "qdr:m"],
		["year", "qdr:y"],
	];
	for (const [timeRange, tbs] of cases) {
		const url = new URL(buildSearchUrl("Bosch News", "de", { timeRange }));
		assert.equal(url.searchParams.get("tbs"), tbs, `timeRange ${timeRange} → ${tbs}`);
		assert.equal(url.searchParams.get("gl"), "DE");
	}
});

test("Q3: buildSearchUrl — unbekanntes timeRange → kein tbs-Parameter", () => {
	const url = new URL(
		buildSearchUrl("Bosch News", "de", { timeRange: "fortnight" as TimeRange }),
	);
	assert.equal(url.searchParams.has("tbs"), false);
	// remaining parameters stay untouched
	assert.equal(url.searchParams.get("gl"), "DE");
	assert.equal(url.searchParams.get("q"), "Bosch News");
});

test("Q3: buildSearchUrl — explizites gl überschreibt den hl-Default", () => {
	const url = new URL(buildSearchUrl("Bosch News", "de", { gl: "US" }));
	assert.equal(url.searchParams.get("gl"), "US");
	// tbs + explicit gl combine independently.
	const both = new URL(
		buildSearchUrl("Bosch News", "en", { timeRange: "week", gl: "AT" }),
	);
	assert.equal(both.searchParams.get("gl"), "AT");
	assert.equal(both.searchParams.get("tbs"), "qdr:w");
	assert.equal(both.searchParams.get("hl"), "en");
});

test("Q3: buildSearchUrl — Domains bleiben google.com (kein google.de-Umbau)", () => {
	// Q3 region decision: gl parameter only, a domain switch would be
	// a consent/redirect risk (rationale at SearchOptions.gl).
	for (const gl of ["DE", "AT", "CH", "US"]) {
		const url = new URL(buildSearchUrl("Bosch", "de", { gl }));
		assert.equal(url.host, "www.google.com", `gl=${gl} darf die Domain nicht wechseln`);
	}
});

// ---------------------------------------------------------------------------
// Extension parameters: /psearch-args parsing (D3 flags + Q3 time flags)
// ---------------------------------------------------------------------------

test("Q3: parseGsearchArgs — Engine-Flags bleiben D3-kompatibel", () => {
	assert.deepEqual(parseGsearchArgs("Titanic Cast"), { query: "Titanic Cast" });
	assert.deepEqual(parseGsearchArgs("Titanic +ddg"), {
		query: "Titanic",
		engines: ["google", "duckduckgo"],
	});
	assert.deepEqual(parseGsearchArgs("+both Titanic"), {
		query: "Titanic",
		engines: ["google", "duckduckgo"],
	});
	assert.deepEqual(parseGsearchArgs("Titanic +DDG-only"), {
		query: "Titanic",
		engines: ["duckduckgo"],
	});
	assert.deepEqual(parseGsearchArgs("Titanic +google"), {
		query: "Titanic",
		engines: ["google"],
	});
});

test("Q3: parseGsearchArgs — Zeit-Flags +day/+week/+month/+year → timeRange", () => {
	assert.deepEqual(parseGsearchArgs("Bosch News +day"), {
		query: "Bosch News",
		timeRange: "day",
	});
	assert.equal(parseGsearchArgs("Bosch +WEEK").timeRange, "week", "case-insensitive");
	assert.equal(parseGsearchArgs("+month Bosch +year").timeRange, "year", "letztes Flag gewinnt");
	assert.deepEqual(parseGsearchArgs("Bosch News"), { query: "Bosch News" }, "ohne Zeit-Flag: Feld fehlt");
});

test("Q3: parseGsearchArgs — Engine- UND Zeit-Flags kombinieren", () => {
	assert.deepEqual(parseGsearchArgs("Bosch News +day +ddg"), {
		query: "Bosch News",
		engines: ["google", "duckduckgo"],
		timeRange: "day",
	});
	// Query words with "+" in the middle (e.g. „C++\") stay query.
	assert.deepEqual(parseGsearchArgs("C++ Tutorial"), { query: "C++ Tutorial" });
});