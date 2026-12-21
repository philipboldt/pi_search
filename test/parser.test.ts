import { test } from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
	extractSerpFromDom,
	extractResultsFromDom,
	extractAiOverviewFromDom,
} from "../src/parser.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = path.join(__dirname, "fixtures", "serp.html");
const FIXTURE_V2 = path.join(__dirname, "fixtures", "serp2.html");
const FIXTURE_V3 = path.join(__dirname, "fixtures", "serp3.html");

test("Parser (L5-Kombi): Treffer + AI-Overview aus SERP-Fixture in einem evaluate", async (t) => {
	const browser = await chromium.launch({ headless: true });
	const page = await browser.newPage();
	t.after(() => browser.close());

	await page.goto("file:///" + FIXTURE.replace(/\\/g, "/"));
	// One page.evaluate delivers both parts (identical to the live path).
	const parsed = await page.evaluate(extractSerpFromDom);

	assert.ok(parsed.results.length >= 6, `Erwartet >= 6 Treffer, bekommen: ${parsed.results.length}`);
	// Fixture with guaranteed order → index accesses covered.
	const first = parsed.results[0]!;
	assert.equal(first.title, "Example One Title");
	assert.equal(first.url, "https://example.com/one");
	assert.match(first.snippet, /first result/);

	// Google-internal links must be filtered out.
	assert.ok(
		parsed.results.every((r) => !r.url.includes("google.com")),
		"Google-interne Links sollten gefiltert sein",
	);

	// Duplicates removed.
	const urls = parsed.results.map((r) => r.url);
	assert.equal(new Set(urls).size, urls.length, "URLs müssen eindeutig sein");

	// AI-Overview comes along in the same round.
	assert.ok(parsed.aiSummary, "AI-Overview sollte gefunden werden");
	assert.match(parsed.aiSummary, /AI generated overview text/);
	// The label itself must no longer appear in the text.
	assert.ok(!parsed.aiSummary.includes("AI Overview"), "Label sollte entfernt sein");
});

test("Parser (L5-Kombi): aktuelles SERP-Layout (yuRUbf/VwiC3b, /goto-Blobs) + KI-Label", async (t) => {
	const browser = await chromium.launch({ headless: true });
	const page = await browser.newPage();
	t.after(() => browser.close());

	await page.goto("file:///" + FIXTURE_V2.replace(/\\/g, "/"));
	const { results, stats, aiSummary } = await page.evaluate(extractSerpFromDom);

	// Offline (file://) no goto is resolved (search.ts does that
	// node-side via resolveGoto.ts): Block 1 (direct href) and Block 2
	// (cite fallback) stay; Block 3 (goto only, no cite) since Q1
	// is NO LONGER dropped but passed through as a URL-less rescue
	// (url: "", resolvedVia: "title").
	assert.equal(results.length, 3, `Erwartet 3 Treffer, bekommen: ${results.length}`);
	// Fixture with guaranteed order (3 results) → index accesses covered.
	const r0 = results[0]!;
	const r1 = results[1]!;
	const r2 = results[2]!;

	// Diagnostic counters (graceful-degrade basis): Block 3 has title +
	// snippet → rescued, stats.dropped stays 0; 2 goto candidates
	// (gotoHref for node-side resolution).
	assert.equal(stats.dropped, 0, `stats.dropped: ${stats.dropped}`);
	assert.equal(stats.gotoPending, 2, `stats.gotoPending: ${stats.gotoPending}`);
	// Canary: structural anchors are present in both layouts.
	assert.equal(stats.canary, "ok", "Canary muss ok sein (yuRUbf/UWckNb vorhanden)");

	// Block 1: direct href -> full URL (not reduced to the cite fragmenting).
	assert.equal(r0.title, "Alpha Direct Title");
	assert.equal(r0.url, "https://example.com/alpha/page");
	assert.equal(r0.resolvedVia, "direct", "resolvedVia muss direct sein");
	assert.equal(r0.gotoHref, undefined, "direct braucht keinen gotoHref");
	// Snippet comes from the VwiC3b cell (clean, without translate link/site name).
	assert.match(r0.snippet, /erste Treffer mit direktem href/);
	assert.ok(!r0.snippet.includes("übersetzen"), "Übersetzungs-Link muss raus sein");

	// Block 2: goto-href travels back as gotoHref + cite breadcrumb as
	// fallback URL (search.ts resolves gotoHref then node-side).
	assert.equal(r1.title, "Beta Goto Title");
	assert.equal(r1.url, "https://beta.example/a/b");
	assert.equal(r1.resolvedVia, "cite", "resolvedVia muss cite sein (goto-Fallback)");
	assert.ok(
		/\/goto\?url=CAES/.test(r1.gotoHref ?? ""),
		`gotoHref muss der CAES-Blob sein, ist: ${r1.gotoHref}`,
	);

	// Block 3 (Q1 rescue): goto without cite URL, but with title + snippet →
	// url: "" + resolvedVia: "title"; gotoHref keeps traveling for the
	// node-side resolution.
	assert.equal(r2.title, "Gamma Reddit Style Title");
	assert.equal(r2.url, "", "URL-lose Rettung: url muss leer sein");
	assert.equal(r2.resolvedVia, "title", "resolvedVia muss title sein (Rettung)");
	assert.match(r2.snippet, /Foren-Stil/);
	assert.ok(
		/\/goto\?url=CAES/.test(r2.gotoHref ?? ""),
		`geretteter Treffer muss gotoHref mittragen, ist: ${r2.gotoHref}`,
	);

	// Sitelinks + old layout (without yuRUbf) must not be pulled along.
	const titles = results.map((r) => r.title);
	assert.ok(!titles.includes("Alpha Sitelink Subpage"), "Sitelink muss ignoriert sein");
	assert.ok(!titles.includes("Old Layout Result"), "Altes Layout muss im Pass 1 ignoriert sein");

	// KI-Overview (label 'Antwort des KI-Modus:') in the same round.
	assert.ok(aiSummary, "KI-Overview sollte gefunden werden");
	assert.match(aiSummary, /KI-generierte Übersichtstext/);
	// After label removal no ":" may stand at the start.
	assert.ok(!aiSummary.startsWith(":"), "Führende Interpunktion muss entfernt sein");
});

test("Parser: Einzel-Kernels bleiben eigenständig nutzbar (aiSearch-Pfad + Tests)", async (t) => {
	const browser = await chromium.launch({ headless: true });
	const page = await browser.newPage();
	t.after(() => browser.close());

	// extractResultsFromDom alone (results + stats).
	await page.goto("file:///" + FIXTURE.replace(/\\/g, "/"));
	const { results, stats } = await page.evaluate(extractResultsFromDom);
	assert.ok(results.length >= 6, `Einzel-Kernel Treffer: erwartet >= 6, bekommen: ${results.length}`);
	assert.ok(stats.entries >= 6, `Einzel-Kernel stats.entries: erwartet >= 6, bekommen: ${stats.entries}`);

	// extractAiOverviewFromDom alone (AI summary, aiSearch.ts path).
	await page.goto("file:///" + FIXTURE_V2.replace(/\\/g, "/"));
	const summary = await page.evaluate(extractAiOverviewFromDom);
	assert.ok(summary, "Einzel-Kernel AI-Overview sollte gefunden werden");
	assert.match(summary, /KI-generierte Übersichtstext/);
});

test("Parser Q1: URL-loser Treffer wird gerettet (resolvedVia 'title'), Titel+Snippet-leere Anker werden verworfen", async (t) => {
	const browser = await chromium.launch({ headless: true });
	const page = await browser.newPage();
	t.after(() => browser.close());

	await page.goto("file:///" + FIXTURE_V3.replace(/\\/g, "/"));
	const { results, stats } = await page.evaluate(extractResultsFromDom);

	// 3 collected entries: 1 direct, 1 goto without URL (→ rescue),
	// 1 goto without URL/title/snippet (→ drop).
	assert.equal(stats.entries, 3, `stats.entries: ${stats.entries}`);
	assert.equal(stats.dropped, 1, `stats.dropped: ${stats.dropped}`);
	assert.equal(stats.gotoPending, 2, `stats.gotoPending: ${stats.gotoPending}`);
	assert.equal(stats.canary, "ok", "Canary muss ok sein");
	assert.equal(results.length, 2, `Erwartet 2 Treffer, bekommen: ${results.length}`);

	// Block 1: unchanged direct.
	const r0 = results[0]!;
	assert.equal(r0.title, "Rescue Direct Title");
	assert.equal(r0.url, "https://example.com/one");
	assert.equal(r0.resolvedVia, "direct");

	// Block 2: Q1 rescue — goto + non-URL cite, but title + snippet present.
	const r1 = results[1]!;
	assert.equal(r1.title, "Gamma Reddit Rescue Title");
	assert.equal(r1.url, "", "URL-lose Rettung: url muss leer sein");
	assert.equal(r1.resolvedVia, "title", "resolvedVia muss title sein (Rettung)");
	assert.match(r1.snippet, /Foren-Stil/);
	assert.ok(
		/\/goto\?url=CAES/.test(r1.gotoHref ?? ""),
		`geretteter Treffer muss gotoHref mittragen, ist: ${r1.gotoHref}`,
	);

	// Block 3 (href present, but h3 + snippet empty) → drop only
	// when title AND snippet are empty: not in the results.
	const titles = results.map((r) => r.title);
	assert.ok(!titles.includes(""), "Leerer Anker darf nicht in den Ergebnissen landen");
});