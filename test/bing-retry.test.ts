/**
 * qs=ns-Retry-Tests (s3, plan-bing-repair.md D): Second-Chance-Route bei
 * erkannten Filler-SERPs.
 *
 *  1. URL-Bau: buildBingUrl() qsNs-Variante haengt `qs=ns` an (Base-URL
 *     ohne qs-Param, Kombi mit filters/mkt).
 *  2. Retry-Entscheidung (pure): bingQsNsRetryDecision() — Mock-Titel
 *     filler/clean × Deadline drüber/drunter/ohne → none/attempted/skipped.
 *  3. Notes-Verdrahtung: bingDegradeNotes() mit qsNsRetry-Status —
 *     "attempted" + zweiter Wurf filler → Retry-Note + Filler-Note MIT
 *     Ratio des zweiten Wurfs; "attempted" + sauber → keine Note;
 *     "skipped" → Budget-Note + Filler-Note; "none" unverändert (s2).
 *  4. Failure-Semantik: beide Retry-Wortlaute tragen den Anker
 *     „Filler-SERP" von ZERO_HIT_DRIFT_RE → classifyFallback()-Trigger +
 *     outcomeFailureReason() (Spiegel test/provider.test.ts).
 *  5. Verdrahtung browserseitig: runBingSerp() gegen LOKALES Chromium mit
 *     route-Interception (Muster test/bing.test.ts, aber ohne Fixture-
 *     Dateien — fulfill mit Inline-SERP): Filler-Erstwurf → zweiter Wurf
 *     mit qs=ns in der URL → korrekte Treffer; Budget-Gate (Fake-
 *     Deadline < Floor) → kein zweiter Wurf, skipped; korrekter Erstwurf
 *     → ein Wurf, none; Filler bleibt → zwei Würfe, Retry-Note + Ratio.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { chromium, type Page } from "playwright";
import {
	buildBingUrl, runBingSerp, bingQsNsRetryDecision,
	BING_RETRY_MIN_REMAINING_MS, type BingSearchResponse,
} from "../src/bing.js";
import { bingDegradeNotes } from "../src/search.js";
import { classifyFallback, outcomeFailureReason } from "../src/provider.js";
import type { DeadlineController } from "../src/deadline.js";
import type { EngineRunOutcome } from "../src/engines.js";
import type { SearchResult } from "../src/types.js";

// ---------------------------------------------------------------------------
// Fixtures (Query-Terme: elon/musk/news — keine Stoppwörter)
// ---------------------------------------------------------------------------

const QUERY = "elon musk news";

/** Q1-Filler-Set (s1-Belege: Yahoo/Maps + Portionen) — 0/3 relevant. */
const FILLER_TITLES = ["Yahoo Mail", "Google Maps", "Porsche 911"];

/** Korrekt-Set (s1-Referenz: tagesschau/DIE ZEIT/Wikipedia) — 3/3 relevant. */
const CLEAN_TITLES = [
	"Elon Musk – Wikipedia",
	"tagesschau: Elon Musk",
	"DIE ZEIT: Elon Musk",
];

function serpHtml(titles: string[]): string {
	const items = titles
		.map(
			(title, i) =>
				`<li class="b_algo"><h2><a href="https://example.com/${i + 1}">${title}</a></h2>` +
				`<div class="b_caption"><p>Snippet ${i + 1}</p></div></li>`,
		)
		.join("");
	return `<!DOCTYPE html><html><head><title>Bing</title></head>` +
		`<body><ol id="b_results">${items}</ol></body></html>`;
}

function toResults(titles: string[]): SearchResult[] {
	return titles.map((title, i) => ({
		position: i + 1, title, url: `https://example.com/${i + 1}`, snippet: `Snippet ${i + 1}`,
	}));
}

// ---------------------------------------------------------------------------
// 1) URL-Bau
// ---------------------------------------------------------------------------

test("buildBingUrl: qs=ns-Variante haengt qs=ns an (Base ohne qs)", () => {
	const base = buildBingUrl(QUERY, { language: "de", timeRange: "week" });
	assert.ok(!/[?&]qs=/.test(base), `Base-URL darf keinen qs-Param tragen: ${base}`);
	const retry = buildBingUrl(QUERY, { language: "de", timeRange: "week", qsNs: true });
	const retryParams = new URL(retry).searchParams;
	assert.equal(retryParams.get("qs"), "ns");
	// Alle Base-Params bleiben erhalten (Turnstile-Bypass, mkt, filters):
	const baseParams = new URL(base).searchParams;
	for (const [key, value] of baseParams) {
		assert.equal(retryParams.get(key), value, `Param ${key} muss erhalten bleiben`);
	}
	assert.equal(retryParams.get("count"), "30");
	// qsNs: false / weggelassen → wie Base:
	assert.equal(buildBingUrl(QUERY, { language: "de", timeRange: "week", qsNs: false }), base);
});

// ---------------------------------------------------------------------------
// 2) Retry-Entscheidung (pure, Mock-Resultat filler/clean × Deadline)
// ---------------------------------------------------------------------------

test("bingQsNsRetryDecision: filler/clean × Deadline drüber/drunter/ohne", () => {
	// Korrekte SERPs (2/3 bzw. 3/3) → nie ein Retry:
	assert.equal(bingQsNsRetryDecision(QUERY, CLEAN_TITLES, undefined), "none");
	assert.equal(bingQsNsRetryDecision(QUERY, CLEAN_TITLES, 1_000), "none");
	// 2/3 ist über der Schwelle (hits × 3 > checked) → none:
	assert.equal(
		bingQsNsRetryDecision(QUERY, ["Elon Musk – Wikipedia", "tagesschau: Elon Musk", "eBay"], undefined),
		"none",
	);
	// Filler (0/3), ohne Deadline (Direct-Call) → festes Budget, Retry:
	assert.equal(bingQsNsRetryDecision(QUERY, FILLER_TITLES, undefined), "attempted");
	// Filler, Rest-Deadline über dem Floor → Retry:
	assert.equal(
		bingQsNsRetryDecision(QUERY, FILLER_TITLES, BING_RETRY_MIN_REMAINING_MS),
		"attempted",
	);
	// Filler, Rest-Deadline unter dem Floor → skipped:
	assert.equal(bingQsNsRetryDecision(QUERY, FILLER_TITLES, BING_RETRY_MIN_REMAINING_MS - 1), "skipped");
	assert.equal(bingQsNsRetryDecision(QUERY, FILLER_TITLES, 0), "skipped");
	// Nicht urteilbar (nur Stoppwörter / < 3 Titel) → none:
	assert.equal(bingQsNsRetryDecision("und der die", FILLER_TITLES, undefined), "none");
	assert.equal(bingQsNsRetryDecision(QUERY, ["Yahoo Mail", "Google Maps"], undefined), "none");
});

// ---------------------------------------------------------------------------
// 3) Notes-Verdrahtung: bingDegradeNotes() mit Retry-Status
// ---------------------------------------------------------------------------

test("bingDegradeNotes + qsNsRetry: attempted/skipped/none-Notizketten", () => {
	const res = (titles: string[], qsNsRetry: BingSearchResponse["qsNsRetry"]): [string[], BingSearchResponse["qsNsRetry"]] => {
		const fake = {
			canary: "ok" as const,
			results: toResults(titles),
			stats: { entries: titles.length, dropped: 0, ads: 0, canary: "ok" as const },
			qsNsRetry,
		};
		return [bingDegradeNotes(QUERY, fake, fake.qsNsRetry), fake.qsNsRetry];
	};

	// attempted + zweiter Wurf SAUBER → keine Note (gute Treffer):
	const [cleanNotes] = res(CLEAN_TITLES, "attempted");
	assert.deepEqual(cleanNotes, []);

	// attempted + zweiter Wurf weiterhin filler → Retry-Note VOR der
	// Filler-Note (Ratio des zweiten Wurfs, hier 3/3):
	const [retryNotes] = res(FILLER_TITLES, "attempted");
	assert.deepEqual(retryNotes, [
		"bing: Filler-SERP → Retry mit &qs=ns gefahren (max. 1 Wurf)",
		"bing: Filler-SERP erkannt (3/3 Top-Titel ohne Query-Bezug)",
	]);

	// skipped → Budget-Note + Filler-Note:
	const [skipNotes] = res(FILLER_TITLES, "skipped");
	assert.deepEqual(skipNotes, [
		`bing: Filler-SERP → qs=ns-Retry übersprungen (Restbudget < ${BING_RETRY_MIN_REMAINING_MS} ms)`,
		"bing: Filler-SERP erkannt (3/3 Top-Titel ohne Query-Bezug)",
	]);

	// Regression s2: "none" → Plain-Filler-Note (1/3-Fall meldet 2/3):
	const [plainNotes] = res(["Elon Musk – tagesschau.de", "Yahoo Mail", "Google Maps"], "none");
	assert.deepEqual(plainNotes, ["bing: Filler-SERP erkannt (2/3 Top-Titel ohne Query-Bezug)"]);
});

// ---------------------------------------------------------------------------
// 4) Failure-Semantik: beide Retry-Wortlaute tragen den Regex-Anker
// ---------------------------------------------------------------------------

test("Retry-Notes: classifyFallback-Trigger + outcomeFailureReason (ZERO_HIT_DRIFT_RE)", () => {
	const retryNote = "bing: Filler-SERP → Retry mit &qs=ns gefahren (max. 1 Wurf)";
	const skipNote = `bing: Filler-SERP → qs=ns-Retry übersprungen (Restbudget < ${BING_RETRY_MIN_REMAINING_MS} ms)`;
	const fillerNote = "bing: Filler-SERP erkannt (3/3 Top-Titel ohne Query-Bezug)";

	for (const note of [retryNote, skipNote]) {
		const section = {
			results: toResults(FILLER_TITLES),
			status: { level: "degraded" as const, notes: [note, fillerNote] },
			phaseTimings: [],
			wallTimeMs: 100,
		};
		// Degraded-Sektion mit Retry-Note → Fallback-Trigger (die erste
		// Notiz mit Anker — bei „attempted" die Retry-Note selbst):
		const trigger = classifyFallback({ section });
		assert.deepEqual(trigger, { trigger: true, reason: `degraded: ${note}` });
		// outcomeFailureReason: dieselbe Failure-Semantik wie die
		// Plain-Filler-Note (runProvider-Recording → Health-Store):
		const outcome: EngineRunOutcome = {
			results: toResults(FILLER_TITLES),
			notes: [note, fillerNote],
			phaseTimings: [],
			wallTimeMs: 100,
		};
		assert.equal(outcomeFailureReason(outcome), note);
	}
});

// ---------------------------------------------------------------------------
// 5) Verdrahtung browserseitig: runBingSerp() mit route-Interception
// ---------------------------------------------------------------------------

type Behavior = "filler-then-clean" | "all-filler" | "all-clean";

/** Lokales Chromium + Page, deren bing.com-Navigations per route()
 *  mit Inline-SERP beantwortet werden (qs=ns-URL → anderes Fixture). */
async function stubSerpPage(
	t: { after(cb: () => void | Promise<void>): void },
	behavior: Behavior,
): Promise<{ page: Page; navs: string[] }> {
	const browser = await chromium.launch({ headless: true });
	t.after(() => browser.close());
	const page = await browser.newPage();
	const navs: string[] = [];
	await page.route(/bing\.com\/search/, (route) => {
		const url = route.request().url();
		navs.push(url);
		let titles: string[];
		if (behavior === "all-clean") titles = CLEAN_TITLES;
		else if (behavior === "all-filler") titles = FILLER_TITLES;
		else titles = url.includes("qs=ns") ? CLEAN_TITLES : FILLER_TITLES;
		return route.fulfill({ contentType: "text/html; charset=utf-8", body: serpHtml(titles) });
	});
	return { page, navs };
}

/** Fake-Deadline mit festem Rest-Budget (Budget-Gate-Test). */
function fakeDeadline(remainingMs: number): DeadlineController {
	return {
		remainingMs: () => remainingMs,
		phaseCap: (ms: number) => Math.min(ms, remainingMs),
		notePhase: () => {},
		cutPhase: null,
	};
}

test("runBingSerp: Filler-Erstwurf → EIN qs=ns-Retry → korrekte Treffer, keine Note", async (t) => {
	const { page, navs } = await stubSerpPage(t, "filler-then-clean");
	const res = await runBingSerp(page, { query: QUERY });

	assert.equal(navs.length, 2, `Zwei Würfe erwartet, bekommen: ${navs.length}`);
	assert.ok(!navs[0]?.includes("qs=ns"), "Erster Wurf ist die Base-URL");
	assert.ok(navs[1]?.includes("qs=ns"), `Zweiter Wurf muss qs=ns tragen: ${navs[1]}`);
	assert.equal(res.qsNsRetry, "attempted");
	assert.equal(res.canary, "ok");
	assert.deepEqual(res.results.map((r) => r.title), CLEAN_TITLES);
	// Zweiter Wurf sauber → keine Degrade-Note:
	assert.deepEqual(bingDegradeNotes(QUERY, res, res.qsNsRetry), []);
});

test("runBingSerp: Budget-Gate — Rest-Deadline unter Floor → kein zweiter Wurf (skipped)", async (t) => {
	const { page, navs } = await stubSerpPage(t, "filler-then-clean");
	const res = await runBingSerp(page, { query: QUERY, deadline: fakeDeadline(BING_RETRY_MIN_REMAINING_MS - 1) });

	assert.equal(navs.length, 1, `Budget-Gate: genau ein Wurf, bekommen: ${navs.length}`);
	assert.equal(res.qsNsRetry, "skipped");
	assert.deepEqual(res.results.map((r) => r.title), FILLER_TITLES);
	const notes = bingDegradeNotes(QUERY, res, res.qsNsRetry);
	assert.equal(notes.length, 2);
	assert.match(notes[0] ?? "", /qs=ns-Retry übersprungen/);
	assert.match(notes[1] ?? "", /Filler-SERP erkannt \(3\/3/);
});

test("runBingSerp: korrekter Erstwurf → EIN Wurf, qsNsRetry none", async (t) => {
	const { page, navs } = await stubSerpPage(t, "all-clean");
	const res = await runBingSerp(page, { query: QUERY });

	assert.equal(navs.length, 1, `Kein Retry erwartet, bekommen: ${navs.length}`);
	assert.equal(res.qsNsRetry, "none");
	assert.deepEqual(res.results.map((r) => r.title), CLEAN_TITLES);
	assert.deepEqual(bingDegradeNotes(QUERY, res, res.qsNsRetry), []);
});

test("runBingSerp: Filler bleibt nach Retry → zwei Würfe, Retry-Note + Ratio des zweiten Wurfs", async (t) => {
	const { page, navs } = await stubSerpPage(t, "all-filler");
	const res = await runBingSerp(page, { query: QUERY });

	assert.equal(navs.length, 2, `Max. 1 Retry: zwei Würfe, bekommen: ${navs.length}`);
	assert.equal(res.qsNsRetry, "attempted");
	assert.deepEqual(res.results.map((r) => r.title), FILLER_TITLES);
	const notes = bingDegradeNotes(QUERY, res, res.qsNsRetry);
	assert.deepEqual(notes, [
		"bing: Filler-SERP → Retry mit &qs=ns gefahren (max. 1 Wurf)",
		"bing: Filler-SERP erkannt (3/3 Top-Titel ohne Query-Bezug)",
	]);
});