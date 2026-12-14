/**
 * DDG-Parser-Tests (Schritt D1, plan-ddg-parallel.md): der page.evaluate-
 * Kernel extractDdgSerp gegen gespeicherte DDG-SERP-Fixtures — headless
 * Chromium + setContent, kein DDG-Besuch (Muster wie test/parser.test.ts).
 *
 * Fixtures:
 *  - ddg-serp.html:         ECHTES html.duckduckgo.com/html/-SERP (Query
 *                           „titanic cast", live gesichert, 10 Treffer).
 *  - ddg-serp-ads.html:     synthetisch (nachgebaut nach dem verifizierten
 *                           Live-Markup): 2 organisch + 2 Ad-Blöcke
 *                           (result--ad-Klasse bzw. nur Badge-Text).
 *  - drift-Canary:          leeres/zerstörtes HTML inline (Anomaly-
 *                           Challenge-Variante: keine .result-Blöcke).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { extractDdgSerp } from "../src/ddgDom.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = path.join(__dirname, "fixtures", "ddg-serp.html");
const FIXTURE_ADS = path.join(__dirname, "fixtures", "ddg-serp-ads.html");

/** Headless-Browser + Page für Fixture-Extraktionen (file://-Navigation). */
async function evalFixture(
	t: { after(cb: () => void | Promise<void>): void },
	fixture: string,
): Promise<Awaited<ReturnType<typeof extractDdgSerp>>> {
	const browser = await chromium.launch({ headless: true });
	const page = await browser.newPage();
	t.after(() => browser.close());
	// domcontentloaded statt load: das echte SERP-Fixture referenziert
	// externe DDG-Assets (Fonts/favicon), die „load“ hochziehen können.
	await page.goto("file:///" + fixture.replace(/\\/g, "/"), {
		waitUntil: "domcontentloaded",
	});
	return page.evaluate(extractDdgSerp);
}

test("DDG-Parser: echtes SERP-Fixture — 10 Treffer, uddg-Redirects dekodiert", async (t) => {
	const { results, stats } = await evalFixture(t, FIXTURE);

	// Live-Fixture hat 10 organische Treffer (Query „titanic cast").
	assert.equal(results.length, 10, `Erwartet 10 Treffer, bekommen: ${results.length}`);
	assert.equal(stats.entries, 10, `stats.entries: ${stats.entries}`);
	assert.equal(stats.ads, 0, "Fixture ohne Ads → stats.ads muss 0 sein");
	assert.equal(stats.dropped, 0, `stats.dropped: ${stats.dropped}`);
	assert.equal(stats.canary, "ok", "Canary muss ok sein (.result-Anker vorhanden)");

	// Treffer 1: IMDb-Fullcredits — uddg-Redirect muss zu Klartext werden.
	const first = results[0]!;
	assert.equal(first.title, "Titanic (1997) - Full cast & crew - IMDb");
	assert.equal(first.url, "https://www.imdb.com/title/tt0120338/fullcredits/");
	assert.match(first.snippet, /Leonardo DiCaprio plays Jack Dawson/);
	// <b>-Markierung im Snippet: nur Text, keine Tags.
	assert.ok(!first.snippet.includes("<b>"), "Snippet darf keine Markup-Tags enthalten");

	// Alle URLs: dekodiert (kein uddg-Rest), eindeutig, extern.
	for (const r of results) {
		assert.match(r.url, /^https?:\/\//, `URL muss Klartext sein: ${r.url}`);
		assert.ok(!r.url.includes("uddg"), `uddg-Rest in URL: ${r.url}`);
		assert.ok(!/duckduckgo\.com/i.test(r.url), `DDG-intern in URL: ${r.url}`);
		assert.ok(r.title.length >= 2, `Titel zu kurz: ${r.title}`);
	}
	const urls = results.map((r) => r.url);
	assert.equal(new Set(urls).size, urls.length, "URLs müssen eindeutig sein");

	// Spot-Check bekannter Fixture-Treffer.
	const titles = results.map((r) => r.title);
	assert.ok(titles.includes("Titanic (1997 film) - Wikipedia"), "Wikipedia-Treffer fehlt");
	assert.ok(titles.some((title) => title.includes("Hollywood Reporter")), "THR-Treffer fehlt");
});

test("DDG-Parser: Ad-Blöcke werden aussortiert und gezählt (result--ad + Badge)", async (t) => {
	const { results, stats } = await evalFixture(t, FIXTURE_ADS);

	// 4 Blöcke im DOM, 2 Ads (result--ad-Klasse + Badge-Text), 2 organisch.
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
	// Kein Ad-Link darf durchrutschen.
	assert.ok(!results.some((r) => r.url.includes("hosting.example")), "Ad-URL muss aussortiert sein");
	assert.ok(results.every((r) => r.snippet.length > 0), "Organische Treffer sollten Snippets haben");
});

test("DDG-Parser: drift-Canary bei leerem/zerstörtem SERP (Anomaly-Challenge)", async (t) => {
	const browser = await chromium.launch({ headless: true });
	const page = await browser.newPage();
	t.after(() => browser.close());

	// Variante 1: komplett leeres Dokument.
	await page.setContent("<!DOCTYPE html><html><head></head><body></body></html>");
	let parsed = await page.evaluate(extractDdgSerp);
	assert.equal(parsed.results.length, 0, "Leeres Dokument → 0 Treffer");
	assert.equal(parsed.stats.entries, 0, "Leeres Dokument → entries 0");
	assert.equal(parsed.stats.canary, "drift", "Leeres Dokument → canary drift");

	// Variante 2: Anomaly-Challenge-Hülle (Text ohne .result-Blöcke —
	// das liefert der gedrosselte Endpoint statt des SERP).
	await page.setContent(
		"<html><body><p>If this persists, please email us. " +
			"Our support email includes an anonymized error code.</p></body></html>",
	);
	parsed = await page.evaluate(extractDdgSerp);
	assert.equal(parsed.results.length, 0, "Challenge-Seite → 0 Treffer");
	assert.equal(parsed.stats.canary, "drift", "Challenge-Seite → canary drift");
});