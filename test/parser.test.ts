import { test } from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { extractResultsFromDom, extractAiOverviewFromDom } from "../src/parser.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = path.join(__dirname, "fixtures", "serp.html");

test("Parser: extrahiert Treffer aus SERP-Fixture", async (t) => {
	const browser = await chromium.launch({ headless: true });
	const page = await browser.newPage();
	t.after(() => browser.close());

	await page.goto("file:///" + FIXTURE.replace(/\\/g, "/"));
	const results = await page.evaluate(extractResultsFromDom);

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
