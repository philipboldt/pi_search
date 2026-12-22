import { test } from "node:test";
import assert from "node:assert/strict";
import { freshnessParsed, isTopicPage } from "../src/quality.js";
import type { SearchResult } from "../src/types.js";

/**
 * Tests for the quality heuristics (src/quality.ts, R12) — pure
 * functions, no browser. The topic-page shapes come from the VW evening
 * observation 2026-12-21 (spiegel.de/thema/vw, handelsblatt.com/themen/…)
 * and cover the documented decision table: hub segments, single-segment
 * slugs, domain root, date segments, file extensions, multi-segment
 * articles, unparseable URLs.
 */

// ---------------------------------------------------------------------------
// isTopicPage: topic/hub pages → true
// ---------------------------------------------------------------------------

test("isTopicPage: Thema/Themen-Segmente (VW-Abend-Formen)", () => {
	assert.equal(isTopicPage("https://www.spiegel.de/thema/vw"), true);
	assert.equal(isTopicPage("https://www.handelsblatt.com/themen/vw"), true);
	assert.equal(isTopicPage("https://www.welt.de/themen/ukraine/"), true, "Trailing slash zählt nicht");
	// „thema" allein ist ein Single-Segment-Slug ohne Datei-Endung → auch true.
	assert.equal(isTopicPage("https://example.com/thema"), true);
	// Query/Hash werden ignoriert (nur pathname zählt).
	assert.equal(isTopicPage("https://www.spiegel.de/thema/vw?int-cmp=sharing"), true);
	// Genau „thema"/„themen" als ERSTES Segment — tiefere Vorkommen zählen nicht.
	assert.equal(isTopicPage("https://example.com/news/thema/vw"), false, "erstes Segment ist „news“");
	// „thema-des-monats“ ist ≠ exakt „thema“ — trifft aber als Single-Slug
	// ohne Datei-Endung die Slug-Regel (true über Regel 2, nicht die Hub-Regel).
	assert.equal(isTopicPage("https://example.com/thema-des-monats"), true);
});

test("isTopicPage: Single-Segment-Slugs ohne Datei-Endung", () => {
	assert.equal(isTopicPage("https://example.com/vw"), true, "Bare slug auf der Domain-Wurzel");
	assert.equal(isTopicPage("https://example.com/tesla"), true);
	assert.equal(isTopicPage("https://kicker.de/bundesliga"), true);
});

// ---------------------------------------------------------------------------
// isTopicPage: klare Artikel / Dateien / Wurzeln → false
// ---------------------------------------------------------------------------

test("isTopicPage: Date-URLs (Datei-Endung) → false", () => {
	assert.equal(isTopicPage("https://www.handelsblatt.com/unternehmen/industrie/vw-kuerzt-prodktion/12345678.html"), false);
	assert.equal(isTopicPage("https://example.com/file.pdf"), false);
	assert.equal(isTopicPage("https://example.com/index.html"), false);
	assert.equal(isTopicPage("https://example.com/vw.html"), false, "Single segment ABER Datei-Endung");
	assert.equal(isTopicPage("https://example.com/vw.PHP"), false, "Großschreibung zählt (Regex i? nein — [A-Za-z])");
});

test("isTopicPage: Datums-Segmente (/20xx/, /20xx-12/, /20xx-12-21) → false", () => {
	assert.equal(isTopicPage("https://example.com/nachrichten/2026/12/21/stueck"), false);
	assert.equal(isTopicPage("https://example.com/2026-12-21/artikel"), false, "Datum VOR Hub-Signal geprüft");
	// Jahr allein als Segment reicht (Archiv-Pfade).
	assert.equal(isTopicPage("https://example.com/2026/vw"), false);
	// Bare Jahr als Single-Segment: Datums-Regel schlägt die Slug-Regel
	// (Archiv-Jahresseiten sind keine Topic-Seiten).
	assert.equal(isTopicPage("https://example.com/2026"), false, "„2026“ matcht DATE_SEGMENT_RE");
	// Nicht-Datums-Slug mit Zahl bleibt Slug-Logik.
	assert.equal(isTopicPage("https://example.com/f1-2026"), true);
});

test("isTopicPage: mehrere Segmente ohne Signal → klarer Artikel", () => {
	assert.equal(isTopicPage("https://de.wikipedia.org/wiki/Volkswagen"), false, "Wiki-Artikel");
	assert.equal(isTopicPage("https://www.example.com/politik/tesla/überblick"), false);
	assert.equal(isTopicPage("https://www.bild.de/sport/fussball/bundesliga/tabelle-12345"), false);
});

test("isTopicPage: Domain-Wurzel + kaputte URLs → false (konservativ)", () => {
	assert.equal(isTopicPage("https://example.com"), false, "Homepage ist kein Hub");
	assert.equal(isTopicPage("https://example.com/"), false);
	assert.equal(isTopicPage("https://example.com/#ankker"), false);
	assert.equal(isTopicPage(""), false, "URL-lose Rettung (url = \"\")");
	assert.equal(isTopicPage("not-a-url"), false, "Unparsebar → nicht wertbar");
});

// ---------------------------------------------------------------------------
// freshnessParsed
// ---------------------------------------------------------------------------

/** Result mit optionalem publishedAgo (ride-along-Feld, wie Bing-News). */
function res(over?: { publishedAgo?: unknown }): SearchResult {
	return { position: 1, title: "t", url: "https://e.de/x", snippet: "", ...over };
}

function withAgo(value: unknown): SearchResult & { publishedAgo?: unknown } {
	return { ...res(), publishedAgo: value };
}

test("freshnessParsed: Anteil geparster publishedAgo (0–1)", () => {
	const results = [
		withAgo("Vor 5 Stunden"), // zählt
		withAgo("24.11.2026"), // zählt (String, auch wenn kein „Vor …")
		withAgo(null), // Bing-News: null = Karte ohne Zeitstempel → zählt NICHT
		withAgo(""), // leer → zählt nicht
		withAgo("   "), // blanks → zählen nicht
		res(), // Feld ganz absent → zählt nicht
	];
	assert.equal(freshnessParsed(results), 2 / 6);
});

test("freshnessParsed: Randfälle (leer → undefined, alle/keine → 1/0)", () => {
	assert.equal(freshnessParsed([]), undefined, "Kein Nenner → undefined");
	assert.equal(freshnessParsed([withAgo("Vor 1 h"), withAgo("Vor 2 h")]), 1);
	assert.equal(freshnessParsed([res(), withAgo(null)]), 0);
});