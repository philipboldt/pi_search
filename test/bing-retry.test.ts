/**
 * qs=ns retry tests (s3, plan-bing-repair.md D): second-chance route for
 * detected filler SERPs.
 *
 *  1. URL construction: buildBingUrl() qsNs variant appends `qs=ns` (base URL
 *     without qs param, combination with filters/mkt).
 *  2. Retry decision (pure): bingQsNsRetryDecision() — mock titles
 *     filler/clean × deadline above/below/none → none/attempted/skipped.
 *  3. Notes wiring: bingDegradeNotes() with qsNsRetry status —
 *     "attempted" + second run filler → retry note + filler note WITH
 *     ratio of the second run; "attempted" + clean → no note;
 *     "skipped" → budget note + filler note; "none" unchanged (s2).
 *  4. Failure semantics: both retry wordings carry the anchor
 *     „Filler-SERP" of ZERO_HIT_DRIFT_RE → classifyFallback() trigger +
 *     outcomeFailureReason() (mirror test/provider.test.ts).
 *  5. Browser-side wiring: runBingSerp() against LOCAL Chromium with
 *     route interception (pattern test/bing.test.ts, but without fixture
 *     files — fulfill with inline SERP): filler first run → second run
 *     with qs=ns in the URL → correct results; budget gate (fake
 *     deadline < floor) → no second run, skipped; correct first run
 *     → one run, none; filler remains → two runs, retry note + ratio.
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
// Fixtures (query terms: elon/musk/news — no stop words)
// ---------------------------------------------------------------------------

const QUERY = "elon musk news";

/** Q1 filler set (s1 evidence: Yahoo/Maps + portions) — 0/3 relevant. */
const FILLER_TITLES = ["Yahoo Mail", "Google Maps", "Porsche 911"];

/** Correct set (s1 reference: tagesschau/DIE ZEIT/Wikipedia) — 3/3 relevant. */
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
// 1) URL construction
// ---------------------------------------------------------------------------

test("buildBingUrl: qs=ns-Variante haengt qs=ns an (Base ohne qs)", () => {
	// WEB vertical (s2): qs=ns is a web-vertical-specific rule — the news
	// vertical (timeRange set) runs WITHOUT retry, so the base URL here
	// carries no timeRange (test/bing-news.test.ts covers the news shape):
	const base = buildBingUrl(QUERY, { language: "de" });
	assert.ok(!/[?&]qs=/.test(base), `Base-URL darf keinen qs-Param tragen: ${base}`);
	const retry = buildBingUrl(QUERY, { language: "de", qsNs: true });
	const retryParams = new URL(retry).searchParams;
	assert.equal(retryParams.get("qs"), "ns");
	// All base params stay preserved (Turnstile bypass, mkt):
	const baseParams = new URL(base).searchParams;
	for (const [key, value] of baseParams) {
		assert.equal(retryParams.get(key), value, `Param ${key} muss erhalten bleiben`);
	}
	assert.equal(retryParams.get("count"), "30");
	// qsNs: false / omitted → like base:
	assert.equal(buildBingUrl(QUERY, { language: "de", qsNs: false }), base);
});

// ---------------------------------------------------------------------------
// 2) Retry decision (pure, mock result filler/clean × deadline)
// ---------------------------------------------------------------------------

test("bingQsNsRetryDecision: filler/clean × Deadline drüber/drunter/ohne", () => {
	// Correct SERPs (2/3 resp. 3/3) → never a retry:
	assert.equal(bingQsNsRetryDecision(QUERY, CLEAN_TITLES, undefined), "none");
	assert.equal(bingQsNsRetryDecision(QUERY, CLEAN_TITLES, 1_000), "none");
	// 2/3 is above the threshold (hits × 3 > checked) → none:
	assert.equal(
		bingQsNsRetryDecision(QUERY, ["Elon Musk – Wikipedia", "tagesschau: Elon Musk", "eBay"], undefined),
		"none",
	);
	// Filler (0/3), without deadline (direct call) → fixed budget, retry:
	assert.equal(bingQsNsRetryDecision(QUERY, FILLER_TITLES, undefined), "attempted");
	// Filler, remaining deadline above the floor → retry:
	assert.equal(
		bingQsNsRetryDecision(QUERY, FILLER_TITLES, BING_RETRY_MIN_REMAINING_MS),
		"attempted",
	);
	// Filler, remaining deadline below the floor → skipped:
	assert.equal(bingQsNsRetryDecision(QUERY, FILLER_TITLES, BING_RETRY_MIN_REMAINING_MS - 1), "skipped");
	assert.equal(bingQsNsRetryDecision(QUERY, FILLER_TITLES, 0), "skipped");
	// Not judgeable (only stop words / < 3 titles) → none:
	assert.equal(bingQsNsRetryDecision("und der die", FILLER_TITLES, undefined), "none");
	assert.equal(bingQsNsRetryDecision(QUERY, ["Yahoo Mail", "Google Maps"], undefined), "none");
});

// ---------------------------------------------------------------------------
// 3) Notes wiring: bingDegradeNotes() with retry status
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

	// attempted + second run CLEAN → no note (good results):
	const [cleanNotes] = res(CLEAN_TITLES, "attempted");
	assert.deepEqual(cleanNotes, []);

	// attempted + second run still filler → retry note BEFORE the
	// filler note (ratio of the second run, here 3/3):
	const [retryNotes] = res(FILLER_TITLES, "attempted");
	assert.deepEqual(retryNotes, [
		"bing: Filler-SERP → Retry mit &qs=ns gefahren (max. 1 Wurf)",
		"bing: Filler-SERP erkannt (3/3 Top-Titel ohne Query-Bezug)",
	]);

	// skipped → budget note + filler note:
	const [skipNotes] = res(FILLER_TITLES, "skipped");
	assert.deepEqual(skipNotes, [
		`bing: Filler-SERP → qs=ns-Retry übersprungen (Restbudget < ${BING_RETRY_MIN_REMAINING_MS} ms)`,
		"bing: Filler-SERP erkannt (3/3 Top-Titel ohne Query-Bezug)",
	]);

	// Regression s2: "none" → plain filler note (1/3 case reports 2/3):
	const [plainNotes] = res(["Elon Musk – tagesschau.de", "Yahoo Mail", "Google Maps"], "none");
	assert.deepEqual(plainNotes, ["bing: Filler-SERP erkannt (2/3 Top-Titel ohne Query-Bezug)"]);
});

// ---------------------------------------------------------------------------
// 4) Failure semantics: both retry wordings carry the regex anchor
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
		// Degraded section with retry note → fallback trigger (the first
		// note with the anchor — for „attempted" the retry note itself):
		const trigger = classifyFallback({ section });
		assert.deepEqual(trigger, { trigger: true, reason: `degraded: ${note}` });
		// outcomeFailureReason: same failure semantics as the
		// plain filler note (runProvider recording → health store):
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
// 5) Browser-side wiring: runBingSerp() with route interception
// ---------------------------------------------------------------------------

type Behavior = "filler-then-clean" | "all-filler" | "all-clean";

/** Local Chromium + page whose bing.com navigations are answered via route()
 *  with inline SERP (qs=ns URL → different fixture). */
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

/** Fake deadline with fixed remaining budget (budget-gate test). */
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
	// Second run clean → no degrade note:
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