/**
 * DDG parser tests (step D1, plan-ddg-parallel.md): the page.evaluate
 * kernel extractDdgSerp against stored DDG SERP fixtures — headless
 * Chromium + setContent, no DDG visit (pattern like test/parser.test.ts).
 *
 * Fixtures:
 *  - ddg-serp.html:         REAL html.duckduckgo.com/html/ SERP (query
 *                           „titanic cast", saved live, 10 results).
 *  - ddg-serp-ads.html:     synthetic (rebuilt after the verified
 *                           live markup): 2 organic + 2 ad blocks
 *                           (result--ad class resp. badge text only).
 *  - drift-Canary:          empty/destroyed HTML inline (anomaly-
 *                           challenge variant: no .result blocks).
 *
 * Pure URL-builder cases (s3, no browser): ddgSearchUrl() with the
 * `&df=d|w|m|y` time filter from options.timeRange (probe finding:
 * weak SERP effect, correct semantics).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { extractDdgSerp } from "../src/ddgDom.js";
import { ddgSearchUrl } from "../src/duckduckgo.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = path.join(__dirname, "fixtures", "ddg-serp.html");
const FIXTURE_ADS = path.join(__dirname, "fixtures", "ddg-serp-ads.html");

/** Headless browser + page for fixture extractions (file:// navigation). */
async function evalFixture(
	t: { after(cb: () => void | Promise<void>): void },
	fixture: string,
): Promise<Awaited<ReturnType<typeof extractDdgSerp>>> {
	const browser = await chromium.launch({ headless: true });
	const page = await browser.newPage();
	t.after(() => browser.close());
	// domcontentloaded instead of load: the real SERP fixture references
	// external DDG assets (fonts/favicon) that can drag „load" up.
	await page.goto("file:///" + fixture.replace(/\\/g, "/"), {
		waitUntil: "domcontentloaded",
	});
	return page.evaluate(extractDdgSerp);
}

test("DDG-Parser: echtes SERP-Fixture — 10 Treffer, uddg-Redirects dekodiert", async (t) => {
	const { results, stats } = await evalFixture(t, FIXTURE);

	// Live fixture has 10 organic results (query „titanic cast").
	assert.equal(results.length, 10, `Erwartet 10 Treffer, bekommen: ${results.length}`);
	assert.equal(stats.entries, 10, `stats.entries: ${stats.entries}`);
	assert.equal(stats.ads, 0, "Fixture ohne Ads → stats.ads muss 0 sein");
	assert.equal(stats.dropped, 0, `stats.dropped: ${stats.dropped}`);
	assert.equal(stats.canary, "ok", "Canary muss ok sein (.result-Anker vorhanden)");

	// Result 1: IMDb fullcredits — uddg redirect must turn into plaintext.
	const first = results[0]!;
	assert.equal(first.title, "Titanic (1997) - Full cast & crew - IMDb");
	assert.equal(first.url, "https://www.imdb.com/title/tt0120338/fullcredits/");
	assert.match(first.snippet, /Leonardo DiCaprio plays Jack Dawson/);
	// <b> marking in the snippet: text only, no tags.
	assert.ok(!first.snippet.includes("<b>"), "Snippet darf keine Markup-Tags enthalten");

	// All URLs: decoded (no uddg remainder), unique, external.
	for (const r of results) {
		assert.match(r.url, /^https?:\/\//, `URL muss Klartext sein: ${r.url}`);
		assert.ok(!r.url.includes("uddg"), `uddg-Rest in URL: ${r.url}`);
		assert.ok(!/duckduckgo\.com/i.test(r.url), `DDG-intern in URL: ${r.url}`);
		assert.ok(r.title.length >= 2, `Titel zu kurz: ${r.title}`);
	}
	const urls = results.map((r) => r.url);
	assert.equal(new Set(urls).size, urls.length, "URLs müssen eindeutig sein");

	// Spot-check of known fixture results.
	const titles = results.map((r) => r.title);
	assert.ok(titles.includes("Titanic (1997 film) - Wikipedia"), "Wikipedia-Treffer fehlt");
	assert.ok(titles.some((title) => title.includes("Hollywood Reporter")), "THR-Treffer fehlt");
});

test("DDG-Parser: Ad-Blöcke werden aussortiert und gezählt (result--ad + Badge)", async (t) => {
	const { results, stats } = await evalFixture(t, FIXTURE_ADS);

	// 4 blocks in the DOM, 2 ads (result--ad class + badge text), 2 organic.
	assert.equal(stats.entries, 4, `stats.entries: ${stats.entries}`);
	assert.equal(stats.ads, 2, `stats.ads: ${stats.ads} (erwartet 2)`);
	assert.equal(stats.dropped, 0, `stats.dropped: ${stats.dropped}`);
	assert.equal(stats.canary, "ok", "Canary muss ok sein");
	assert.equal(results.length, 2, `Erwartet 2 organische Treffer, bekommen: ${results.length}`);

	const titles = results.map((r) => r.title);
	assert.deepEqual(titles, [
		"Titanic (1997) - Full cast & crew - IMDb",
		"Titanic (1997 film) - Wikipedia",
	]);
	// No ad link may slip through.
	assert.ok(!results.some((r) => r.url.includes("hosting.example")), "Ad-URL muss aussortiert sein");
	assert.ok(results.every((r) => r.snippet.length > 0), "Organische Treffer sollten Snippets haben");
});

test("DDG-Parser: drift-Canary bei leerem/zerstörtem SERP (Anomaly-Challenge)", async (t) => {
	const browser = await chromium.launch({ headless: true });
	const page = await browser.newPage();
	t.after(() => browser.close());

	// Variant 1: completely empty document.
	await page.setContent("<!DOCTYPE html><html><head></head><body></body></html>");
	let parsed = await page.evaluate(extractDdgSerp);
	assert.equal(parsed.results.length, 0, "Leeres Dokument → 0 Treffer");
	assert.equal(parsed.stats.entries, 0, "Leeres Dokument → entries 0");
	assert.equal(parsed.stats.canary, "drift", "Leeres Dokument → canary drift");

	// Variant 2: anomaly-challenge shell (text without .result blocks —
	// that is what the throttled endpoint serves instead of the SERP).
	await page.setContent(
		"<html><body><p>If this persists, please email us. " +
			"Our support email includes an anonymized error code.</p></body></html>",
	);
	parsed = await page.evaluate(extractDdgSerp);
	assert.equal(parsed.results.length, 0, "Challenge-Seite → 0 Treffer");
	assert.equal(parsed.stats.canary, "drift", "Challenge-Seite → canary drift");
});

// ---------------------------------------------------------------------------
// ddgSearchUrl() — pure URL builder (s3): time filter &df=d|w|m|y.
// ---------------------------------------------------------------------------

test("DDG-URL: kein timeRange → kein df-Param (query-only)", () => {
	assert.equal(
		ddgSearchUrl("titanic cast"),
		"https://html.duckduckgo.com/html/?q=titanic%20cast",
	);
	assert.equal(ddgSearchUrl("titanic cast", undefined),
		"https://html.duckduckgo.com/html/?q=titanic%20cast");
});

test("DDG-URL: timeRange day|week|month|year → df=d|w|m|y", () => {
	assert.equal(ddgSearchUrl("titanic", "day"),
		"https://html.duckduckgo.com/html/?q=titanic&df=d");
	assert.equal(ddgSearchUrl("titanic", "week"),
		"https://html.duckduckgo.com/html/?q=titanic&df=w");
	assert.equal(ddgSearchUrl("titanic", "month"),
		"https://html.duckduckgo.com/html/?q=titanic&df=m");
	assert.equal(ddgSearchUrl("titanic", "year"),
		"https://html.duckduckgo.com/html/?q=titanic&df=y");
});

test("DDG-URL: Query-Encoding bleibt erhalten (Sonderzeichen + df)", () => {
	const url = ddgSearchUrl("bär & büro café 100%?", "week");
	assert.ok(url.startsWith("https://html.duckduckgo.com/html/?q="), url);
	assert.ok(url.endsWith("&df=w"), url);
	// The encoded query round-trips through the URL parser untouched.
	const parsed = new URL(url);
	assert.equal(parsed.searchParams.get("q"), "bär & büro café 100%?");
	assert.equal(parsed.searchParams.get("df"), "w");
});

test("DDG-URL: unbekannter timeRange-Wert (defensiv, Laufzeit) → kein df-Param", () => {
	// TimeRange ist typing-geschlossen; der Switch-Default deckt
	// unbekannte Runtime-Werte ab (Spiegel von bingTimeRangeFilter()).
	const bogus = "decade" as unknown as "day";
	assert.equal(ddgSearchUrl("titanic", bogus),
		"https://html.duckduckgo.com/html/?q=titanic");
});
