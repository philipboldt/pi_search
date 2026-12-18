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
	// Ein page.evaluate liefert beide Teile (deckungsgleich zum Live-Pfad).
	const parsed = await page.evaluate(extractSerpFromDom);

	assert.ok(parsed.results.length >= 6, `Erwartet >= 6 Treffer, bekommen: ${parsed.results.length}`);
	// Fixture mit gesicherter Reihenfolge → Index-Zugriffe belegt.
	const first = parsed.results[0]!;
	assert.equal(first.title, "Example One Title");
	assert.equal(first.url, "https://example.com/one");
	assert.match(first.snippet, /first result/);

	// Google-interne Links müssen gefiltert sein.
	assert.ok(
		parsed.results.every((r) => !r.url.includes("google.com")),
		"Google-interne Links sollten gefiltert sein",
	);

	// Duplikate entfernt.
	const urls = parsed.results.map((r) => r.url);
	assert.equal(new Set(urls).size, urls.length, "URLs müssen eindeutig sein");

	// AI-Overview kommt im selben Rundlauf mit.
	assert.ok(parsed.aiSummary, "AI-Overview sollte gefunden werden");
	assert.match(parsed.aiSummary, /AI generated overview text/);
	// Label selbst darf nicht mehr im Text vorkommen.
	assert.ok(!parsed.aiSummary.includes("AI Overview"), "Label sollte entfernt sein");
});

test("Parser (L5-Kombi): aktuelles SERP-Layout (yuRUbf/VwiC3b, /goto-Blobs) + KI-Label", async (t) => {
	const browser = await chromium.launch({ headless: true });
	const page = await browser.newPage();
	t.after(() => browser.close());

	await page.goto("file:///" + FIXTURE_V2.replace(/\\/g, "/"));
	const { results, stats, aiSummary } = await page.evaluate(extractSerpFromDom);

	// Offline (file://) wird kein goto aufgelöst (das übernimmt search.ts
	// node-seitig via resolveGoto.ts): Block 1 (direktes href) und Block 2
	// (cite-Fallback) bleiben; Block 3 (nur goto, kein cite) wird seit Q1
	// NICHT mehr verworfen, sondern als URL-lose Rettung (url: "",
	// resolvedVia: "title") durchgereicht.
	assert.equal(results.length, 3, `Erwartet 3 Treffer, bekommen: ${results.length}`);
	// Fixture mit gesicherter Reihenfolge (3 Treffer) → Index-Zugriffe belegt.
	const r0 = results[0]!;
	const r1 = results[1]!;
	const r2 = results[2]!;

	// Diagnose-Zähler (Graceful-Degrade-Grundlage): Block 3 hat Titel +
	// Snippet → gerettet, stats.dropped bleibt 0; 2 goto-Kandidaten
	// (gotoHref für node-seitige Auflösung).
	assert.equal(stats.dropped, 0, `stats.dropped: ${stats.dropped}`);
	assert.equal(stats.gotoPending, 2, `stats.gotoPending: ${stats.gotoPending}`);
	// Canary: strukturelle Anker sind in beiden Layouts vorhanden.
	assert.equal(stats.canary, "ok", "Canary muss ok sein (yuRUbf/UWckNb vorhanden)");

	// Block 1: direktes href -> volle URL (nicht auf die cite-Zerhackung reduziert).
	assert.equal(r0.title, "Alpha Direct Title");
	assert.equal(r0.url, "https://example.com/alpha/page");
	assert.equal(r0.resolvedVia, "direct", "resolvedVia muss direct sein");
	assert.equal(r0.gotoHref, undefined, "direct braucht keinen gotoHref");
	// Snippet kommt aus der VwiC3b-Zelle (sauber, ohne Übersetzungs-Link/Site-Name).
	assert.match(r0.snippet, /erste Treffer mit direktem href/);
	assert.ok(!r0.snippet.includes("übersetzen"), "Übersetzungs-Link muss raus sein");

	// Block 2: goto-Href travels als gotoHref zurück + cite-Brotkrume als
	// Fallback-URL (search.ts löst gotoHref dann node-seitig auf).
	assert.equal(r1.title, "Beta Goto Title");
	assert.equal(r1.url, "https://beta.example/a/b");
	assert.equal(r1.resolvedVia, "cite", "resolvedVia muss cite sein (goto-Fallback)");
	assert.ok(
		/\/goto\?url=CAES/.test(r1.gotoHref ?? ""),
		`gotoHref muss der CAES-Blob sein, ist: ${r1.gotoHref}`,
	);

	// Block 3 (Q1-Rettung): goto ohne cite-URL, aber mit Titel + Snippet →
	// url: "" + resolvedVia: "title"; gotoHref travels für die node-seitige
	// Auflösung weiter mit.
	assert.equal(r2.title, "Gamma Reddit Style Title");
	assert.equal(r2.url, "", "URL-lose Rettung: url muss leer sein");
	assert.equal(r2.resolvedVia, "title", "resolvedVia muss title sein (Rettung)");
	assert.match(r2.snippet, /Foren-Stil/);
	assert.ok(
		/\/goto\?url=CAES/.test(r2.gotoHref ?? ""),
		`geretteter Treffer muss gotoHref mittragen, ist: ${r2.gotoHref}`,
	);

	// Sitelinks + altes Layout (ohne yuRUbf) dürfen nicht mitgerissen werden.
	const titles = results.map((r) => r.title);
	assert.ok(!titles.includes("Alpha Sitelink Subpage"), "Sitelink muss ignoriert sein");
	assert.ok(!titles.includes("Old Layout Result"), "Altes Layout muss im Pass 1 ignoriert sein");

	// KI-Overview (Label 'Antwort des KI-Modus:') im selben Rundlauf.
	assert.ok(aiSummary, "KI-Overview sollte gefunden werden");
	assert.match(aiSummary, /KI-generierte Übersichtstext/);
	// Nach Label-Entfernung darf kein ":" am Anfang stehen.
	assert.ok(!aiSummary.startsWith(":"), "Führende Interpunktion muss entfernt sein");
});

test("Parser: Einzel-Kernels bleiben eigenständig nutzbar (aiSearch-Pfad + Tests)", async (t) => {
	const browser = await chromium.launch({ headless: true });
	const page = await browser.newPage();
	t.after(() => browser.close());

	// extractResultsFromDom allein (Treffer + stats).
	await page.goto("file:///" + FIXTURE.replace(/\\/g, "/"));
	const { results, stats } = await page.evaluate(extractResultsFromDom);
	assert.ok(results.length >= 6, `Einzel-Kernel Treffer: erwartet >= 6, bekommen: ${results.length}`);
	assert.ok(stats.entries >= 6, `Einzel-Kernel stats.entries: erwartet >= 6, bekommen: ${stats.entries}`);

	// extractAiOverviewFromDom allein (KI-Zusammenfassung, aiSearch.ts-Pfad).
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

	// 3 gesammelte Einträge: 1 direkt, 1 goto ohne URL (→ Rettung),
	// 1 goto ohne URL/Titel/Snippet (→ Verwerfung).
	assert.equal(stats.entries, 3, `stats.entries: ${stats.entries}`);
	assert.equal(stats.dropped, 1, `stats.dropped: ${stats.dropped}`);
	assert.equal(stats.gotoPending, 2, `stats.gotoPending: ${stats.gotoPending}`);
	assert.equal(stats.canary, "ok", "Canary muss ok sein");
	assert.equal(results.length, 2, `Erwartet 2 Treffer, bekommen: ${results.length}`);

	// Block 1: unverändert direkt.
	const r0 = results[0]!;
	assert.equal(r0.title, "Rescue Direct Title");
	assert.equal(r0.url, "https://example.com/one");
	assert.equal(r0.resolvedVia, "direct");

	// Block 2: Q1-Rettung — goto + Nicht-URL-Cite, aber Titel + Snippet da.
	const r1 = results[1]!;
	assert.equal(r1.title, "Gamma Reddit Rescue Title");
	assert.equal(r1.url, "", "URL-lose Rettung: url muss leer sein");
	assert.equal(r1.resolvedVia, "title", "resolvedVia muss title sein (Rettung)");
	assert.match(r1.snippet, /Foren-Stil/);
	assert.ok(
		/\/goto\?url=CAES/.test(r1.gotoHref ?? ""),
		`geretteter Treffer muss gotoHref mittragen, ist: ${r1.gotoHref}`,
	);

	// Block 3 (href da, aber h3 + Snippet leer) → nur noch Verwerfung,
	// wenn Titel UND Snippet leer sind: nicht in den Ergebnissen.
	const titles = results.map((r) => r.title);
	assert.ok(!titles.includes(""), "Leerer Anker darf nicht in den Ergebnissen landen");
});