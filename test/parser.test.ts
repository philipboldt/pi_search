import { test } from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { extractResultsFromDom, extractAiOverviewFromDom } from "../src/parser.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = path.join(__dirname, "fixtures", "serp.html");
const FIXTURE_V2 = path.join(__dirname, "fixtures", "serp2.html");

test("Parser: extrahiert Treffer aus SERP-Fixture", async (t) => {
	const browser = await chromium.launch({ headless: true });
	const page = await browser.newPage();
	t.after(() => browser.close());

	await page.goto("file:///" + FIXTURE.replace(/\\/g, "/"));
	const { results } = await page.evaluate(extractResultsFromDom);

	assert.ok(results.length >= 6, `Erwartet >= 6 Treffer, bekommen: ${results.length}`);
	assert.equal(results[0].title, "Example One Title");
	assert.equal(results[0].url, "https://example.com/one");
	assert.match(results[0].snippet, /first result/);

	// Google-interne Links müssen gefiltert sein.
	assert.ok(
		results.every((r) => !r.url.includes("google.com")),
		"Google-interne Links sollten gefiltert sein",
	);

	// Duplikate entfernt.
	const urls = results.map((r) => r.url);
	assert.equal(new Set(urls).size, urls.length, "URLs müssen eindeutig sein");
});

test("Parser: extrahiert AI-Overview aus SERP-Fixture", async (t) => {
	const browser = await chromium.launch({ headless: true });
	const page = await browser.newPage();
	t.after(() => browser.close());

	await page.goto("file:///" + FIXTURE.replace(/\\/g, "/"));
	const summary = await page.evaluate(extractAiOverviewFromDom);

	assert.ok(summary, "AI-Overview sollte gefunden werden");
	assert.match(summary!, /AI generated overview text/);
	// Label selbst darf nicht mehr im Text vorkommen.
	assert.ok(!summary!.includes("AI Overview"), "Label sollte entfernt sein");
});

test("Parser: aktuelles SERP-Layout (yuRUbf/VwiC3b, /goto-Blobs)", async (t) => {
	const browser = await chromium.launch({ headless: true });
	const page = await browser.newPage();
	t.after(() => browser.close());

	await page.goto("file:///" + FIXTURE_V2.replace(/\\/g, "/"));
	const { results, stats } = await page.evaluate(extractResultsFromDom);

	// Offline (file://) wird kein goto aufgelöst (das übernimmt search.ts
	// node-seitig via resolveGoto.ts): Block 1 (direktes href) und Block 2
	// (cite-Fallback) bleiben, Block 3 (nur goto, kein cite) fällt raus.
	assert.equal(results.length, 2, `Erwartet 2 Treffer, bekommen: ${results.length}`);

	// Diagnose-Zähler (Graceful-Degrade-Grundlage): 1 Treffer ohne URL
	// verworfen, 2 goto-Kandidaten (gotoHref für node-seitige Auflösung).
	assert.equal(stats.dropped, 1, `stats.dropped: ${stats.dropped}`);
	assert.equal(stats.gotoPending, 2, `stats.gotoPending: ${stats.gotoPending}`);
	// Canary: strukturelle Anker sind in beiden Layouts vorhanden.
	assert.equal(stats.canary, "ok", "Canary muss ok sein (yuRUbf/UWckNb vorhanden)");

	// Block 1: direktes href -> volle URL (nicht auf die cite-Zerhackung reduziert).
	assert.equal(results[0].title, "Alpha Direct Title");
	assert.equal(results[0].url, "https://example.com/alpha/page");
	assert.equal(results[0].resolvedVia, "direct", "resolvedVia muss direct sein");
	assert.equal(results[0].gotoHref, undefined, "direct braucht keinen gotoHref");
	// Snippet kommt aus der VwiC3b-Zelle (sauber, ohne Übersetzungs-Link/Site-Name).
	assert.match(results[0].snippet, /erste Treffer mit direktem href/);
	assert.ok(!results[0].snippet.includes("übersetzen"), "Übersetzungs-Link muss raus sein");

	// Block 2: goto-Href travels als gotoHref zurück + cite-Brotkrume als
	// Fallback-URL (search.ts löst gotoHref dann node-seitig auf).
	assert.equal(results[1].title, "Beta Goto Title");
	assert.equal(results[1].url, "https://beta.example/a/b");
	assert.equal(results[1].resolvedVia, "cite", "resolvedVia muss cite sein (goto-Fallback)");
	assert.ok(
		/\/goto\?url=CAES/.test(results[1].gotoHref ?? ""),
		`gotoHref muss der CAES-Blob sein, ist: ${results[1].gotoHref}`,
	);

	// Sitelinks + altes Layout (ohne yuRUbf) dürfen nicht mitgerissen werden.
	const titles = results.map((r) => r.title);
	assert.ok(!titles.includes("Alpha Sitelink Subpage"), "Sitelink muss ignoriert sein");
	assert.ok(!titles.includes("Old Layout Result"), "Altes Layout muss im Pass 1 ignoriert sein");
});

test("Parser: KI-Overview mit 'Antwort des KI-Modus:'-Label (serp2)", async (t) => {
	const browser = await chromium.launch({ headless: true });
	const page = await browser.newPage();
	t.after(() => browser.close());

	await page.goto("file:///" + FIXTURE_V2.replace(/\\/g, "/"));
	const summary = await page.evaluate(extractAiOverviewFromDom);

	assert.ok(summary, "KI-Overview sollte gefunden werden");
	assert.match(summary!, /KI-generierte Übersichtstext/);
	// Nach Label-Entfernung darf kein ":" am Anfang stehen.
	assert.ok(!summary!.startsWith(":"), "Führende Interpunktion muss entfernt sein");
});
