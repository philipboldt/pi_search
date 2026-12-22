import { test } from "node:test";
import assert from "node:assert/strict";
import {
	CANARY_QUERIES,
	CANARY_SELECTORS,
	FINGERPRINT_ALERT_RATIO,
	canaryRunPlan,
	diffSnapshots,
	isCanarySnapshot,
	renderCanaryReport,
	urlChangeRate,
} from "../src/canary.js";
import type { CanaryRunSnapshot, CanarySnapshot } from "../src/canary.js";

/**
 * Tests für den Drift-Canary (R13, src/canary.ts) — die Diff-/Alert-Logik
 * ist rein (kein Browser); der Live-Teil (tools/canary.ts) wird manuell
 * einmal gefahren. Snapshots werden hier synthetisiert: Run-Keys folgen
 * dem Plan-Format `${queryId}|${engine}`.
 */

/** Mini-Snapshot aus Run-Snapshots (Keys wie der Plan). */
function snap(runs: Record<string, CanaryRunSnapshot>, generatedAt = "2026-01-01T00:00:00.000Z"): CanarySnapshot {
	return { generatedAt, runs };
}

/** Ein Run-Snapshot mit Defaults (Fingerprints/URLs überschreibbar). */
function run(overrides: Partial<CanaryRunSnapshot> & { queryId: string; engine: CanaryRunSnapshot["engine"] }): CanaryRunSnapshot {
	return {
		url: "https://example.com",
		fingerprints: {},
		topUrls: [],
		resultCount: 0,
		...overrides,
	};
}

// ---------------------------------------------------------------------------
// Batterie + Run-Plan
// ---------------------------------------------------------------------------

test("canaryRunPlan: 3 Queries × Engine-Relevanz (google+ddg immer, bing je nach Query)", () => {
	assert.equal(CANARY_QUERIES.length, 3);
	const plan = canaryRunPlan();
	// google + duckduckgo für alle 3 Queries, Bing 3× (2× web, 1× news).
	assert.equal(plan.length, 9);
	const keys = plan.map((r) => r.key);
	assert.equal(new Set(keys).size, keys.length, "Keys eindeutig");
	for (const q of CANARY_QUERIES) {
		assert.ok(plan.some((r) => r.key === `${q.id}|google`));
		assert.ok(plan.some((r) => r.key === `${q.id}|duckduckgo`));
	}
	// DE-News → News-Vertical, EN-Docs/DE-Lokal → Web-Vertical.
	assert.ok(plan.some((r) => r.key === "de-news|bing-news"));
	assert.ok(plan.some((r) => r.key === "en-docs|bing"));
	assert.ok(plan.some((r) => r.key === "de-lokal|bing"));
	assert.ok(!plan.some((r) => r.key === "en-docs|bing-news"));
});

test("canaryRunPlan: Ziel-URLs + Selectoren je Engine", () => {
	const plan = canaryRunPlan();
	const google = plan.find((r) => r.engine === "google")!;
	assert.match(google.url, /^https:\/\/www\.google\.com\/search\?/);
	assert.match(google.url, /q=Volkswagen\+Nachrichten/);
	const ddg = plan.find((r) => r.engine === "duckduckgo")!;
	assert.match(ddg.url, /^https:\/\/html\.duckduckgo\.com\/html\/\?q=/);
	const bingWeb = plan.find((r) => r.key === "en-docs|bing")!;
	assert.match(bingWeb.url, /^https:\/\/www\.bing\.com\/search\?/);
	assert.match(bingWeb.url, /count=30/);
	assert.match(bingWeb.url, /mkt=en-US/, "hl=en → en-US");
	const bingNews = plan.find((r) => r.key === "de-news|bing-news")!;
	assert.match(bingNews.url, /^https:\/\/www\.bing\.com\/news\/search\?/);
	assert.match(bingNews.url, /mkt=de-DE/);
	// Selectoren je Engine konsistent zum Selector-Katalog.
	for (const r of plan) {
		assert.deepEqual([...r.selectors], [...CANARY_SELECTORS[r.engine]]);
	}
	// Die geforderten Kern-Selectoren sind abgedeckt.
	assert.ok(CANARY_SELECTORS.google.includes("div.yuRUbf"));
	assert.ok(CANARY_SELECTORS.google.includes("#rso"));
	assert.ok(CANARY_SELECTORS.duckduckgo.includes(".result__body"));
	assert.ok(CANARY_SELECTORS.bing.includes("li.b_algo"));
	assert.ok(CANARY_SELECTORS["bing-news"].includes("div.news-card"));
});

// ---------------------------------------------------------------------------
// urlChangeRate
// ---------------------------------------------------------------------------

test("urlChangeRate: identisch → 0, disjoint → 1, leer → null", () => {
	assert.equal(urlChangeRate(["a", "b"], ["a", "b"]), 0);
	assert.equal(urlChangeRate(["a", "b"], ["c", "d"]), 1);
	assert.equal(urlChangeRate(["a", "b"], ["b", "c"]), 2 / 3, "Jaccard: |{a,b,c}|-1 / 3");
	assert.equal(urlChangeRate([], []), null, "keine URLs → kein Signal");
	assert.equal(urlChangeRate(["a"], []), 1);
	// Duplikate zählen als Menge.
	assert.equal(urlChangeRate(["a", "a"], ["a"]), 0);
});

// ---------------------------------------------------------------------------
// diffSnapshots: Happy Path
// ---------------------------------------------------------------------------

const FP = { "li.b_algo": 10, "div.g": 12 };

test("diffSnapshots: identische Fingerprints → kein Drift", () => {
	const base = snap({ "de-lokal|bing": run({ queryId: "de-lokal", engine: "bing", fingerprints: { ...FP }, topUrls: ["https://x.de/1"] }) });
	const cur = snap({ "de-lokal|bing": run({ queryId: "de-lokal", engine: "bing", fingerprints: { ...FP }, topUrls: ["https://x.de/1"] }) }, "2026-01-02T00:00:00.000Z");
	const report = diffSnapshots(base, cur);
	assert.equal(report.drift, false);
	assert.equal(report.alertCount, 0);
	assert.equal(report.baselineGeneratedAt, "2026-01-01T00:00:00.000Z");
	const diff = report.runs[0]!;
	assert.equal(diff.urlChangeRate, 0);
	assert.equal(diff.fingerprints.length, 2);
	assert.ok(diff.fingerprints.every((f) => !f.alert && f.ratio === 1));
});

// ---------------------------------------------------------------------------
// diffSnapshots: Alert-Regeln
// ---------------------------------------------------------------------------

test("diffSnapshots: Fingerprint unter 50 % → Alert", () => {
	const base = snap({ "de-lokal|bing": run({ queryId: "de-lokal", engine: "bing", fingerprints: { ...FP } }) });
	// 10 → 4 = 40 % (< 50 % Schwelle) → Alert; div.g unverändert.
	const cur = snap({ "de-lokal|bing": run({ queryId: "de-lokal", engine: "bing", fingerprints: { "li.b_algo": 4, "div.g": 12 } }) });
	const report = diffSnapshots(base, cur);
	assert.equal(report.drift, true);
	assert.equal(report.alertCount, 1);
	const bAlgo = report.runs[0]!.fingerprints.find((f) => f.selector === "li.b_algo")!;
	assert.equal(bAlgo.alert, true);
	assert.equal(bAlgo.ratio, 0.4);
	assert.equal(report.runs[0]!.fingerprints.find((f) => f.selector === "div.g")!.alert, false);
	assert.match(report.runs[0]!.alerts.join(" "), /li\.b_algo: 10 → 4/);
});

test("diffSnapshots: Fingerprint auf 0 → Alert (Grenzfall der 50-%-Regel)", () => {
	const base = snap({ "de-lokal|bing": run({ queryId: "de-lokal", engine: "bing", fingerprints: { "li.b_algo": 8 } }) });
	const cur = snap({ "de-lokal|bing": run({ queryId: "de-lokal", engine: "bing", fingerprints: { "li.b_algo": 0 } }) });
	const report = diffSnapshots(base, cur);
	assert.equal(report.drift, true);
	assert.equal(report.runs[0]!.fingerprints[0]!.alert, true);
	assert.equal(report.runs[0]!.fingerprints[0]!.ratio, 0);
});

test("diffSnapshots: genau 50 % ist noch im Korridor (strenges <)", () => {
	assert.equal(FINGERPRINT_ALERT_RATIO, 0.5);
	const base = snap({ "de-lokal|bing": run({ queryId: "de-lokal", engine: "bing", fingerprints: { "li.b_algo": 10 } }) });
	const cur = snap({ "de-lokal|bing": run({ queryId: "de-lokal", engine: "bing", fingerprints: { "li.b_algo": 5 } }) });
	const report = diffSnapshots(base, cur);
	assert.equal(report.drift, false, "5/10 = 50 % → kein Alert (Alert erst < 50 %)");
	const cur2 = snap({ "de-lokal|bing": run({ queryId: "de-lokal", engine: "bing", fingerprints: { "li.b_algo": 4.99 } }) });
	assert.equal(diffSnapshots(base, cur2).drift, true, "4,99/10 → Alert");
});

test("diffSnapshots: Baseline 0 → kein Raten-Alert, nur Notiz bei Zustrom", () => {
	const base = snap({ "de-news|bing-news": run({ queryId: "de-news", engine: "bing-news", fingerprints: { "div.news-card": 0 } }) });
	const cur = snap({ "de-news|bing-news": run({ queryId: "de-news", engine: "bing-news", fingerprints: { "div.news-card": 7 } }) });
	const report = diffSnapshots(base, cur);
	assert.equal(report.drift, false);
	const diff = report.runs[0]!;
	assert.equal(diff.fingerprints[0]!.ratio, null, "Baseline 0 → ratio null");
	assert.equal(diff.fingerprints[0]!.alert, false);
	assert.match(diff.notes.join(" "), /strukturell neu/);
});

test("diffSnapshots: fehlgeschlagener Run → Alert", () => {
	const base = snap({ "de-lokal|google": run({ queryId: "de-lokal", engine: "google", fingerprints: { "div.g": 10 } }) });
	const cur = snap({ "de-lokal|google": run({ queryId: "de-lokal", engine: "google", error: "Timeout 30000ms exceeded" }) });
	const report = diffSnapshots(base, cur);
	assert.equal(report.drift, true);
	assert.equal(report.alertCount, 1);
	assert.match(report.runs[0]!.alerts[0]!, /fehlgeschlagen/);
	assert.equal(report.runs[0]!.urlChangeRate, null);
});

test("diffSnapshots: Top-URL-Change-Rate pro Run", () => {
	const base = snap({ "de-lokal|bing": run({ queryId: "de-lokal", engine: "bing", fingerprints: {}, topUrls: ["https://a.de", "https://b.de", "https://c.de"] }) });
	// 1 von 3 bleibt → Jaccard-Distanz: Union {a,b,c,x,y} (5), Schnitt 1 → 4/5.
	const cur = snap({ "de-lokal|bing": run({ queryId: "de-lokal", engine: "bing", fingerprints: {}, topUrls: ["https://a.de", "https://x.de", "https://y.de"] }) });
	const report = diffSnapshots(base, cur);
	assert.ok(report.runs[0]!.urlChangeRate !== null);
	assert.ok(Math.abs((report.runs[0]!.urlChangeRate ?? 0) - 4 / 5) < 1e-9);
});

// ---------------------------------------------------------------------------
// diffSnapshots: Baseline-Abweichungen
// ---------------------------------------------------------------------------

test("diffSnapshots: Run ohne Baseline-Pendant → Notiz, kein Alert", () => {
	const base = snap({});
	const cur = snap({ "de-lokal|google": run({ queryId: "de-lokal", engine: "google", fingerprints: { "div.g": 10 } }) });
	const report = diffSnapshots(base, cur);
	assert.equal(report.drift, false);
	assert.match(report.runs[0]!.notes.join(" "), /kein Baseline-Lauf/);
});

test("diffSnapshots: Baseline-Run ohne Live-Pendant → Notiz", () => {
	const base = snap({ "de-lokal|google": run({ queryId: "de-lokal", engine: "google", fingerprints: { "div.g": 10 } }) });
	const cur = snap({});
	const report = diffSnapshots(base, cur);
	assert.equal(report.runs.length, 1);
	assert.match(report.runs[0]!.notes.join(" "), /nur in der Baseline/);
	assert.equal(report.drift, false);
});

test("diffSnapshots: Runs in Plan-Reihenfolge (Zusatz-Keys hinten)", () => {
	const base = snap({}, "2026-01-01T00:00:00.000Z");
	const cur = snap({
		"zz|google": run({ queryId: "zz", engine: "google" }),
		"de-lokal|bing": run({ queryId: "de-lokal", engine: "bing" }),
		"de-news|google": run({ queryId: "de-news", engine: "google" }),
	}, "2026-01-02T00:00:00.000Z");
	const report = diffSnapshots(base, cur);
	const keys = report.runs.map((r) => r.key);
	assert.deepEqual(keys.slice(0, 3).sort(), ["de-lokal|bing", "de-news|google", "zz|google"].sort());
	// Die Plan-Keys (de-news|google, de-lokal|bing) stehen vor dem Zusatz-Key.
	assert.ok(keys.indexOf("zz|google") > keys.indexOf("de-news|google"));
	assert.ok(keys.indexOf("zz|google") > keys.indexOf("de-lokal|bing"));
});

// ---------------------------------------------------------------------------
// isCanarySnapshot + Rendering
// ---------------------------------------------------------------------------

test("isCanarySnapshot: Shape-Guard", () => {
	assert.equal(isCanarySnapshot({ generatedAt: "x", runs: {} }), true);
	assert.equal(isCanarySnapshot({ generatedAt: "x" }), false, "runs fehlt");
	assert.equal(isCanarySnapshot({ runs: {} }), false, "generatedAt fehlt");
	assert.equal(isCanarySnapshot(null), false);
	assert.equal(isCanarySnapshot("text"), false);
	assert.equal(isCanarySnapshot({ generatedAt: "x", runs: null }), false);
});

test("renderCanaryReport: Korridor vs. Drift", () => {
	const base = snap({ "de-lokal|bing": run({ queryId: "de-lokal", engine: "bing", fingerprints: { "li.b_algo": 10 }, topUrls: ["https://a.de"] }) }, "2026-01-01T00:00:00.000Z");
	const ok = diffSnapshots(base, snap({ "de-lokal|bing": run({ queryId: "de-lokal", engine: "bing", fingerprints: { "li.b_algo": 10 }, topUrls: ["https://a.de"] }) }, "2026-01-02T00:00:00.000Z"));
	const okText = renderCanaryReport(ok);
	assert.match(okText, /Drift-Canary \(R13\)/);
	assert.match(okText, /kein Drift/);
	assert.match(okText, /li\.b_algo 10\/10/);

	const bad = diffSnapshots(base, snap({ "de-lokal|bing": run({ queryId: "de-lokal", engine: "bing", fingerprints: { "li.b_algo": 2 }, topUrls: ["https://z.de"] }) }, "2026-01-02T00:00:00.000Z"));
	const badText = renderCanaryReport(bad);
	assert.match(badText, /DRIFT/);
	assert.match(badText, /⚠/);
	assert.match(badText, /li\.b_algo: 10 → 2/);
});