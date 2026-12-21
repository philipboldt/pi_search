/**
 * Offline fixture check for the Bing NEWS-vertical kernel (s1):
 *  1. Regex sanity on the raw fixture HTML: `div.news-card.newsitem`
 *     occurrence count + data-title/data-url/aria-label presence
 *     across ≥ 30 cards.
 *  2. Real kernel run: extractBingNewsSerp against the fixture via
 *     headless Chromium (file:// navigation, pattern like test/bing.test.ts).
 *
 * Throwaway-style check (the REAL kernel unit test comes with s4);
 * run: npx tsx tools/check-bing-news-fixture.ts
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { extractBingNewsSerp } from "../src/bingNewsDom.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = path.join(
	__dirname,
	"../test-artifacts/bing-news-probe-news-vertical.html",
);

const html = fs.readFileSync(FIXTURE, "utf8");

// 1) Regex sanity.
const cards = html.match(/class="news-card newsitem[^"]*"/g) || [];
console.log(`regex: news-card newsitem occurrences: ${cards.length}`);
const dataTitles = html.match(/data-title="[^"]+"/g) || [];
const dataUrls = html.match(/data-url="https?:[^"]+"/g) || [];
const timeLabels = html.match(/aria-label="(Vor [^"]+|\d{1,2}\.\d{1,2}\.\d{4})"/g) || [];
console.log(`regex: data-title: ${dataTitles.length}, data-url: ${dataUrls.length}, time aria-labels: ${timeLabels.length}`);
if (cards.length < 30 || dataTitles.length < 30 || dataUrls.length < 30) {
	throw new Error("Fixture sanity failed (< 30 cards/title/url)");
}
console.log(`sanity: first title: ${dataTitles[0]}`);
console.log(`sanity: first url:   ${dataUrls[0]}`);
console.log(`sanity: first label: ${timeLabels[0]}`);

// 2) Real kernel run against the fixture.
const browser = await chromium.launch({ headless: true });
try {
	const page = await browser.newPage();
	await page.goto("file:///" + FIXTURE.replace(/\\/g, "/"), {
		waitUntil: "domcontentloaded",
	});
	const { results, stats } = await page.evaluate(extractBingNewsSerp);
	console.log(`kernel: stats = ${JSON.stringify(stats)}`);
	console.log(`kernel: results = ${results.length}`);
	for (const r of results.slice(0, 8)) {
		console.log(
			`  [${r.publishedAgo ?? "-"}] ${r.source ?? "-"} :: ${r.title} :: ${r.url}`,
		);
	}
	const withAgo = results.filter((r) => r.publishedAgo !== null).length;
	const withSource = results.filter((r) => r.source !== null).length;
	console.log(
		`kernel: publishedAgo present: ${withAgo}/${results.length}, source present: ${withSource}/${results.length}`,
	);
	if (stats.canary !== "ok" || results.length < 15) {
		throw new Error(`Kernel fixture run failed: ${JSON.stringify(stats)}`);
	}
} finally {
	await browser.close();
}
console.log("OK");