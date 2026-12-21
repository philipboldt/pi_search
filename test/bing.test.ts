/**
 * Bing parser tests (step A2, plan-bing-ddg-ai.md): the page.evaluate
 * kernel extractBingSerp against stored Bing SERP fixtures — headless
 * Chromium + setContent, no Bing visit (pattern like test/ddg.test.ts).
 *
 * Fixtures:
 *  - bing-serp.html:         REAL bing.com/search SERP (query „titanic cast",
 *                           mkt=de-DE, count=30, saved live via
 *                           tools/probe-bing.ts, 10× li.b_algo; fclid/p-Hash
 *                           anonymized, u=a1-Base64url payloads REAL).
 *  - bing-serp-ads.html:     synthetic (rebuilt after the verified
 *                           live markup): 2 organic (original from the
 *                           real fixture) + 2 ad blocks (data-isalc resp.
 *                           badge text only).
 *  - drift-Canary:           empty/destroyed HTML inline (Turnstile-wall
 *                           variant: no li.b_algo blocks).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { extractBingSerp } from "../src/bingDom.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = path.join(__dirname, "fixtures", "bing-serp.html");
const FIXTURE_ADS = path.join(__dirname, "fixtures", "bing-serp-ads.html");

/** Headless browser + page for fixture extractions (file:// navigation). */
async function evalFixture(
	t: { after(cb: () => void | Promise<void>): void },
	fixture: string,
): Promise<Awaited<ReturnType<typeof extractBingSerp>>> {
	const browser = await chromium.launch({ headless: true });
	const page = await browser.newPage();
	t.after(() => browser.close());
	// domcontentloaded instead of load: the real SERP fixture references
	// external Bing assets (favicons/images) that can drag „load" up.
	await page.goto("file:///" + fixture.replace(/\\/g, "/"), {
		waitUntil: "domcontentloaded",
	});
	return page.evaluate(extractBingSerp);
}

test("Bing-Parser: echtes SERP-Fixture — 10 Treffer, ck/a-Redirects dekodiert", async (t) => {
	const { results, stats } = await evalFixture(t, FIXTURE);

	// Live fixture has 10 organic results (query „titanic cast").
	assert.equal(results.length, 10, `Erwartet 10 Treffer, bekommen: ${results.length}`);
	assert.equal(stats.entries, 10, `stats.entries: ${stats.entries}`);
	assert.equal(stats.ads, 0, "Fixture ohne Ads → stats.ads muss 0 sein");
	assert.equal(stats.dropped, 0, `stats.dropped: ${stats.dropped}`);
	assert.equal(stats.canary, "ok", "Canary muss ok sein (li.b_algo-Anker vorhanden)");

	// Result 1: IMDb fullcredits — ck/a redirect must turn into plaintext.
	const first = results[0]!;
	assert.equal(first.title, "Titanic (1997) - Full cast & crew - IMDb");
	assert.equal(first.url, "https://www.imdb.com/title/tt0120338/fullcredits/");
	assert.match(first.snippet, /Cast and crew credits/);
	// <strong> marking in the title: text only, no tags.
	assert.ok(!first.title.includes("<strong>"), "Titel darf keine Markup-Tags enthalten");
	assert.ok(!first.snippet.includes("<p"), "Snippet darf keine Markup-Tags enthalten");

	// All URLs: decoded (no ck/a remainder), unique, external.
	for (const r of results) {
		assert.match(r.url, /^https?:\/\//, `URL muss Klartext sein: ${r.url}`);
		assert.ok(!r.url.includes("u=a1"), `u=a1-Rest in URL: ${r.url}`);
		assert.ok(!/bing\.com/i.test(r.url), `Bing-intern in URL: ${r.url}`);
		assert.ok(r.title.length >= 2, `Titel zu kurz: ${r.title}`);
	}
	const urls = results.map((r) => r.url);
	assert.equal(new Set(urls).size, urls.length, "URLs müssen eindeutig sein");

	// Spot-check of known fixture results.
	const titles = results.map((r) => r.title);
	assert.ok(titles.includes("Titanic (1997 film) - Wikipedia"), "Wikipedia-Treffer fehlt");
	assert.ok(titles.some((title) => title.includes("Movie Database")), "TMDB-Treffer fehlt");
	assert.ok(titles.some((title) => title.includes("Moviepilot")), "Moviepilot-Treffer fehlt");

	// Snippet from .b_caption p: the „Mehr lesen" appendage (a.b_algoReadMore)
	// rides along as text; the actual caption text is included.
	const wiki = results.find((r) => r.url === "https://en.wikipedia.org/wiki/Titanic_(1997_film)");
	assert.ok(wiki, "en.wikipedia-Treffer fehlt");
	assert.match(wiki.snippet, /Leonardo DiCaprio/);
});

test("Bing-Parser: Ad-Blöcke werden aussortiert und gezählt (data-isalc + Badge)", async (t) => {
	const { results, stats } = await evalFixture(t, FIXTURE_ADS);

	// 4 blocks in the DOM, 2 ads (data-isalc attribute + badge text), 2 organic.
	assert.equal(stats.entries, 4, `stats.entries: ${stats.entries}`);
	assert.equal(stats.ads, 2, `stats.ads: ${stats.ads} (erwartet 2)`);
	assert.equal(stats.dropped, 0, `stats.dropped: ${stats.dropped}`);
	assert.equal(stats.canary, "ok", "Canary muss ok sein");
	assert.equal(results.length, 2, `Erwartet 2 organische Treffer, bekommen: ${results.length}`);

	const titles = results.map((r) => r.title);
	assert.deepEqual(titles, [
		"Titanic (1997) - Full cast & crew - IMDb",
		"Titanic (1997) - Cast & Crew — The Movie Database (TMDB)",
	]);
	// No ad link may slip through.
	assert.ok(!results.some((r) => r.url.includes("hosting.example")), "Ad-URL muss aussortiert sein");
	assert.ok(!results.some((r) => r.url.includes("cruise.example")), "Ad-URL muss aussortiert sein");
	assert.ok(results.every((r) => r.snippet.length > 0), "Organische Treffer sollten Snippets haben");
});

test("Bing-Parser: Zero-Hit + drift-Canary bei leerem/Turnstile-Wall-SERP", async (t) => {
	const browser = await chromium.launch({ headless: true });
	const page = await browser.newPage();
	t.after(() => browser.close());

	// Variant 1: completely empty document.
	await page.setContent("<!DOCTYPE html><html><head></head><body></body></html>");
	let parsed = await page.evaluate(extractBingSerp);
	assert.equal(parsed.results.length, 0, "Leeres Dokument → 0 Treffer");
	assert.equal(parsed.stats.entries, 0, "Leeres Dokument → entries 0");
	assert.equal(parsed.stats.canary, "drift", "Leeres Dokument → canary drift");

	// Variant 2: Turnstile-wall shell („Noch ein letzter Schritt" —
	// that is what Bing serves instead of the SERP; anchor: div.captcha-Cluster,
	// no li.b_algo blocks; A0 finding probe-bing.md §5.2).
	await page.setContent(
		"<html><body><div class=\"captcha\"><div class=\"captcha_header\">" +
			"Noch ein letzter Schritt</div><div class=\"captcha_text\">Überprüfe, " +
			"dass du ein Mensch bist.</div><div id=\"turnstile-widget\"></div></div></body></html>",
	);
	parsed = await page.evaluate(extractBingSerp);
	assert.equal(parsed.results.length, 0, "Turnstile-Wall → 0 Treffer");
	assert.equal(parsed.stats.entries, 0, "Turnstile-Wall → entries 0");
	assert.equal(parsed.stats.canary, "drift", "Turnstile-Wall → canary drift");
});