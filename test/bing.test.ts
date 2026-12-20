/**
 * Bing-Parser-Tests (Schritt A2, plan-bing-ddg-ai.md): der page.evaluate-
 * Kernel extractBingSerp gegen gespeicherte Bing-SERP-Fixtures — headless
 * Chromium + setContent, kein Bing-Besuch (Muster wie test/ddg.test.ts).
 *
 * Fixtures:
 *  - bing-serp.html:         ECHTE bing.com/search-SERP (Query „titanic cast",
 *                           mkt=de-DE, count=30, live gesichert via
 *                           tools/probe-bing.ts, 10× li.b_algo; fclid/p-Hash
 *                           anonymisiert, u=a1-Base64url-Payloads REAL).
 *  - bing-serp-ads.html:     synthetisch (nachgebaut nach dem verifizierten
 *                           Live-Markup): 2 organisch (Original aus dem
 *                           echten Fixture) + 2 Ad-Blöcke (data-isalc bzw.
 *                           nur Badge-Text).
 *  - drift-Canary:           leeres/zerstörtes HTML inline (Turnstile-Wall-
 *                           Variante: keine li.b_algo-Blöcke).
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

/** Headless-Browser + Page für Fixture-Extraktionen (file://-Navigation). */
async function evalFixture(
	t: { after(cb: () => void | Promise<void>): void },
	fixture: string,
): Promise<Awaited<ReturnType<typeof extractBingSerp>>> {
	const browser = await chromium.launch({ headless: true });
	const page = await browser.newPage();
	t.after(() => browser.close());
	// domcontentloaded statt load: das echte SERP-Fixture referenziert
	// externe Bing-Assets (Favicons/Bilder), die „load“ hochziehen können.
	await page.goto("file:///" + fixture.replace(/\\/g, "/"), {
		waitUntil: "domcontentloaded",
	});
	return page.evaluate(extractBingSerp);
}

test("Bing-Parser: echtes SERP-Fixture — 10 Treffer, ck/a-Redirects dekodiert", async (t) => {
	const { results, stats } = await evalFixture(t, FIXTURE);

	// Live-Fixture hat 10 organische Treffer (Query „titanic cast").
	assert.equal(results.length, 10, `Erwartet 10 Treffer, bekommen: ${results.length}`);
	assert.equal(stats.entries, 10, `stats.entries: ${stats.entries}`);
	assert.equal(stats.ads, 0, "Fixture ohne Ads → stats.ads muss 0 sein");
	assert.equal(stats.dropped, 0, `stats.dropped: ${stats.dropped}`);
	assert.equal(stats.canary, "ok", "Canary muss ok sein (li.b_algo-Anker vorhanden)");

	// Treffer 1: IMDb-Fullcredits — ck/a-Redirect muss zu Klartext werden.
	const first = results[0]!;
	assert.equal(first.title, "Titanic (1997) - Full cast & crew - IMDb");
	assert.equal(first.url, "https://www.imdb.com/title/tt0120338/fullcredits/");
	assert.match(first.snippet, /Cast and crew credits/);
	// <strong>-Markierung im Titel: nur Text, keine Tags.
	assert.ok(!first.title.includes("<strong>"), "Titel darf keine Markup-Tags enthalten");
	assert.ok(!first.snippet.includes("<p"), "Snippet darf keine Markup-Tags enthalten");

	// Alle URLs: dekodiert (kein ck/a-Rest), eindeutig, extern.
	for (const r of results) {
		assert.match(r.url, /^https?:\/\//, `URL muss Klartext sein: ${r.url}`);
		assert.ok(!r.url.includes("u=a1"), `u=a1-Rest in URL: ${r.url}`);
		assert.ok(!/bing\.com/i.test(r.url), `Bing-intern in URL: ${r.url}`);
		assert.ok(r.title.length >= 2, `Titel zu kurz: ${r.title}`);
	}
	const urls = results.map((r) => r.url);
	assert.equal(new Set(urls).size, urls.length, "URLs müssen eindeutig sein");

	// Spot-Check bekannter Fixture-Treffer.
	const titles = results.map((r) => r.title);
	assert.ok(titles.includes("Titanic (1997 film) - Wikipedia"), "Wikipedia-Treffer fehlt");
	assert.ok(titles.some((title) => title.includes("Movie Database")), "TMDB-Treffer fehlt");
	assert.ok(titles.some((title) => title.includes("Moviepilot")), "Moviepilot-Treffer fehlt");

	// Snippet aus .b_caption p: „Mehr lesen"-Anhängsel (a.b_algoReadMore)
	// hängt als Text mit, der eigentliche Caption-Text ist enthalten.
	const wiki = results.find((r) => r.url === "https://en.wikipedia.org/wiki/Titanic_(1997_film)");
	assert.ok(wiki, "en.wikipedia-Treffer fehlt");
	assert.match(wiki.snippet, /Leonardo DiCaprio/);
});

test("Bing-Parser: Ad-Blöcke werden aussortiert und gezählt (data-isalc + Badge)", async (t) => {
	const { results, stats } = await evalFixture(t, FIXTURE_ADS);

	// 4 Blöcke im DOM, 2 Ads (data-isalc-Attribut + Badge-Text), 2 organisch.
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
	// Kein Ad-Link darf durchrutschen.
	assert.ok(!results.some((r) => r.url.includes("hosting.example")), "Ad-URL muss aussortiert sein");
	assert.ok(!results.some((r) => r.url.includes("cruise.example")), "Ad-URL muss aussortiert sein");
	assert.ok(results.every((r) => r.snippet.length > 0), "Organische Treffer sollten Snippets haben");
});

test("Bing-Parser: Zero-Hit + drift-Canary bei leerem/Turnstile-Wall-SERP", async (t) => {
	const browser = await chromium.launch({ headless: true });
	const page = await browser.newPage();
	t.after(() => browser.close());

	// Variante 1: komplett leeres Dokument.
	await page.setContent("<!DOCTYPE html><html><head></head><body></body></html>");
	let parsed = await page.evaluate(extractBingSerp);
	assert.equal(parsed.results.length, 0, "Leeres Dokument → 0 Treffer");
	assert.equal(parsed.stats.entries, 0, "Leeres Dokument → entries 0");
	assert.equal(parsed.stats.canary, "drift", "Leeres Dokument → canary drift");

	// Variante 2: Turnstile-Wall-Hülle („Noch ein letzter Schritt" —
	// das liefert Bing statt des SERP; Anker: div.captcha-Cluster,
	// keine li.b_algo-Blöcke; A0-Befund probe-bing.md §5.2).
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