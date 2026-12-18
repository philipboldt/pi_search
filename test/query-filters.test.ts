/**
 * Q3-Tests (plan-search-quality.md, Schritt "Query-Filter"):
 *  - timeRange → Google-tbs-Mapping (navigate.ts timeRangeToTbs):
 *    day→qdr:d, week→qdr:w, month→qdr:m, year→qdr:y; Unbekanntes → kein tbs.
 *  - gl-Default aus hl (glFromHl): de→DE, Regions-Suffix pt-BR→BR.
 *  - URL-Bau (buildSearchUrl): tbs/gl-Kombinationen, fehlendes/unbekanntes
 *    timeRange → KEIN tbs-Parameter, gl-Default aus hl, explizites gl
 *    überschreibt den Default.
 *  - Extension-Parameter (parseGsearchArgs aus .pi/extensions/schemas.ts):
 *    Engine-Flags (D3) bleiben erhalten, +day/+week/+month/+year → timeRange.
 *
 * Der Live-Teil (tbs/gl trägt den Human-Pfad nicht, SERP rendert mit
 * Filter) wird per Live-Smoke verifiziert (tools/smoke-q3-freshness.ts),
 * da er den echten Browser braucht.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
	buildSearchUrl, glFromHl, timeRangeToTbs,
} from "../src/navigate.js";
import { parseGsearchArgs } from "../.pi/extensions/lib/schemas.js";
import type { TimeRange } from "../src/types.js";

// ---------------------------------------------------------------------------
// timeRange → tbs (rein, ohne Browser)
// ---------------------------------------------------------------------------

test("Q3: timeRangeToTbs mappt alle vier Filter", () => {
	assert.equal(timeRangeToTbs("day"), "qdr:d");
	assert.equal(timeRangeToTbs("week"), "qdr:w");
	assert.equal(timeRangeToTbs("month"), "qdr:m");
	assert.equal(timeRangeToTbs("year"), "qdr:y");
	assert.equal(timeRangeToTbs(undefined), undefined, "fehlendes timeRange → kein tbs");
});

test("Q3: timeRangeToTbs — Laufzeit-Unbekanntes → kein tbs", () => {
	// Bewusster Cast: rohe Eingaben (Tool-Params/Flags) könnten jeden
	// string annehmen; das Mapping fällt dann kulant auf „kein tbs\" zurück.
	assert.equal(timeRangeToTbs("fortnight" as TimeRange), undefined);
	assert.equal(timeRangeToTbs("" as TimeRange), undefined);
});

// ---------------------------------------------------------------------------
// hl → gl-Default
// ---------------------------------------------------------------------------

test("Q3: glFromHl leitet den Regions-Default aus hl ab", () => {
	assert.equal(glFromHl("de"), "DE", "Plan-Mapping: de→DE");
	assert.equal(glFromHl("en"), "EN");
	// hl mit Regions-Suffix: der Suffix trägt die Region.
	assert.equal(glFromHl("pt-BR"), "BR");
	assert.equal(glFromHl("zh-TW"), "TW");
	// Degradierter Fall: leer → DE (Such-Default).
	assert.equal(glFromHl(""), "DE");
});

// ---------------------------------------------------------------------------
// URL-Bau (Direkt-URL-Pfad)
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
	// übrige Parameter bleiben unangetastet
	assert.equal(url.searchParams.get("gl"), "DE");
	assert.equal(url.searchParams.get("q"), "Bosch News");
});

test("Q3: buildSearchUrl — explizites gl überschreibt den hl-Default", () => {
	const url = new URL(buildSearchUrl("Bosch News", "de", { gl: "US" }));
	assert.equal(url.searchParams.get("gl"), "US");
	// tbs + explizites gl kombinieren sich unabhängig.
	const both = new URL(
		buildSearchUrl("Bosch News", "en", { timeRange: "week", gl: "AT" }),
	);
	assert.equal(both.searchParams.get("gl"), "AT");
	assert.equal(both.searchParams.get("tbs"), "qdr:w");
	assert.equal(both.searchParams.get("hl"), "en");
});

test("Q3: buildSearchUrl — Domains bleiben google.com (kein google.de-Umbau)", () => {
	// Q3-Region-Entscheidung: nur gl-Parameter, Domain-Umbau wäre
	// Consent-/Redirect-Risiko (Begründung an SearchOptions.gl).
	for (const gl of ["DE", "AT", "CH", "US"]) {
		const url = new URL(buildSearchUrl("Bosch", "de", { gl }));
		assert.equal(url.host, "www.google.com", `gl=${gl} darf die Domain nicht wechseln`);
	}
});

// ---------------------------------------------------------------------------
// Extension-Parameter: /gsearch-Args-Parsing (D3-Flags + Q3-Zeit-Flags)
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
	// Query-Wörter mit "+" in der Mitte (z. B. „C++\") bleiben Query.
	assert.deepEqual(parseGsearchArgs("C++ Tutorial"), { query: "C++ Tutorial" });
});