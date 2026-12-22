import { test, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { EngineId, SearchStatsEntry } from "../src/types.js";

/**
 * Tests for the stats reader (tools/stats.ts) — headless, no browser.
 *
 * Strategy: the reader's pure parts are exported (aggregate, parseText,
 * isEntry, mean/median/percentile/topN) and fed with hand-built fixture
 * entries. The file layer (statsFiles + readAll) is tested at file level:
 * fixture JSONL files land in a temp dir that becomes GOOGLESEARCH_HOME
 * BEFORE the dynamic import of ../tools/stats.js (STATS_DIR binds at
 * module load). The isMain guard in tools/stats.ts keeps the import
 * quiet (no report on stdout).
 */

const HOME = await fs.mkdtemp(path.join(os.tmpdir(), "pi-search-stats-reader-"));
process.env.GOOGLESEARCH_HOME = HOME;
const tool = await import("../tools/stats.js");
const { statsFiles, readAll, parseText, isEntry, aggregate, mean, median, percentile, topN } = tool;

after(async () => {
	await fs.rm(HOME, { recursive: true, force: true });
	delete process.env.GOOGLESEARCH_HOME;
});

// ---------------------------------------------------------------------------
// Fixture entries
// ---------------------------------------------------------------------------

function eng(over: Partial<NonNullable<SearchStatsEntry["perEngine"][EngineId]>>): NonNullable<SearchStatsEntry["perEngine"][EngineId]> {
	return {
		ran: true, ok: true, resultCount: 5, aiSummary: null,
		status: "ok", wallTimeMs: 1000, captcha: false,
		...over,
	};
}

function entry(over: Partial<SearchStatsEntry> & Pick<SearchStatsEntry, "id">): SearchStatsEntry {
	return {
		ts: "2026-11-15T10:00:00.000Z",
		source: "tool",
		query: "bundesliga tabelle",
		params: { numResults: 5, engines: ["google"], ranking: "reference", stealth: "balanced" },
		cacheHit: false,
		perEngine: {},
		topResults: [],
		wallTimeMs: 1000,
		...over,
	};
}

// Three entries: success (google + bing), cache hit, failed/captcha.
const E_SUCCESS = entry({
	id: "aaaaaaaa",
	perEngine: {
		google: eng({ resultCount: 8, aiSummary: "yes", wallTimeMs: 6000 }),
		bing: eng({ aiSummary: "no", wallTimeMs: 4000 }),
	},
	topResults: [
		{ position: 1, url: "https://www.example.com/1", domain: "www.example.com" },
		{ position: 2, url: "https://www.example.com/2", domain: "www.example.com" },
		{ position: 3, url: "https://de.wikipedia.org/wiki/3", domain: "de.wikipedia.org" },
	],
});
const E_CACHE = entry({
	id: "bbbbbbbb",
	ts: "2026-12-02T09:00:00.000Z", // Dezember-Eintrag (Datei-Ebene: since-Filter)
	cacheHit: true,
	source: "command",
	perEngine: {}, // Cache-Hit: keine perEngine-Detail
	topResults: [{ position: 1, url: "https://www.example.com/1", domain: "www.example.com" }],
});
const E_FAILED = entry({
	id: "cccccccc",
	failed: true,
	perEngine: {
		google: eng({ ok: false, resultCount: 0, aiSummary: "no", status: "error", wallTimeMs: 0, captcha: true }),
	},
});

// Quality-Telemetry-Entries (R12): zwei timeRange-Läufe mit quality-Feld
// (google/bing-Topic-Pages + Freshness), einer ohne quality (Alt-Entry).
const E_QUALITY_A = entry({
	id: "dddddddd",
	ts: "2026-12-20T18:00:00.000Z",
	params: { numResults: 10, engines: ["google", "bing"], ranking: "reference", stealth: "balanced", timeRange: "day" },
	perEngine: {
		google: eng({ resultCount: 10 }),
		bing: eng({ resultCount: 10 }),
	},
	quality: {
		topicPages: { google: { topic: 1, results: 10 }, bing: { topic: 9, results: 10 } },
		freshnessParsed: 0.5,
	},
});
const E_QUALITY_B = entry({
	id: "eeeeeeee",
	ts: "2026-12-21T18:00:00.000Z",
	params: { numResults: 10, engines: ["google", "bing"], ranking: "reference", stealth: "balanced", timeRange: "day" },
	perEngine: {
		google: eng({ resultCount: 10 }),
		bing: eng({ resultCount: 10 }),
	},
	quality: {
		topicPages: { google: { topic: 3, results: 10 }, bing: { topic: 10, results: 10 } },
		freshnessParsed: 1,
	},
});

// ---------------------------------------------------------------------------
// Aggregation math
// ---------------------------------------------------------------------------

test("aggregate: Totale, Cache-Hit-Rate, failed, malformed-Pass-through", () => {
	const r = aggregate([E_SUCCESS, E_CACHE, E_FAILED], 2, ["stats-2026-11.jsonl"], undefined);
	assert.equal(r.total, 3);
	assert.equal(r.cacheHits, 1);
	assert.equal(r.failed, 1);
	assert.equal(r.malformedLines, 2);
	assert.deepEqual(r.files, ["stats-2026-11.jsonl"]);
	assert.equal(r.since, undefined);
	// Cache-Hit-Rate als Menschenwert: 1/3 → renderet „33,3 %" (pct ist privat,
	// hier zählt die Zählung).
	assert.ok(r.cacheHits / r.total > 0.33 && r.cacheHits / r.total < 0.34);
});

test("aggregate: perEngine-Zähler (runs, ok, resultCounts, AI, captcha, wallTimes)", () => {
	const r = aggregate([E_SUCCESS, E_CACHE, E_FAILED], 0, [], undefined);
	assert.deepEqual(r.engines.google, {
		runs: 2, ok: 1, resultCounts: [8, 0], aiYes: 1, aiNo: 1, captcha: 1,
		wallTimes: [6000], // wallTimeMs 0 (Error-Pfad) zählt nicht mit
	});
	assert.deepEqual(r.engines.bing ?? {}, {
		runs: 1, ok: 1, resultCounts: [5], aiYes: 0, aiNo: 1, captcha: 0,
		wallTimes: [4000],
	});
	assert.equal(r.engines.duckduckgo, undefined, "nur tatsächlich gelaufene Engines");
	// aiSummary null (kein Slot) zählt in neither yes noch no.
	assert.equal((r.engines.google?.aiYes ?? 0) + (r.engines.google?.aiNo ?? 0), 2);
});

test("aggregate: topDomains/topQueries sortiert (count desc, Key asc)", () => {
	const r = aggregate([
		E_SUCCESS, E_CACHE, E_FAILED,
		entry({ id: "dddddddd", query: "dfl supercup", topResults: [{ position: 1, url: "u", domain: "" }] }),
		entry({ id: "eeeeeeee", query: "dfl supercup", topResults: [] }),
	], 0, [], undefined);
	// "" (URL-los) wird nicht gezählt.
	assert.deepEqual(r.topDomains, [
		["www.example.com", 3],
		["de.wikipedia.org", 1],
	]);
	assert.deepEqual(r.topQueries, [
		["bundesliga tabelle", 3],
		["dfl supercup", 2],
	]);
});

// ---------------------------------------------------------------------------
// Quality-Sektion (R12): Topic-Page-Aggregation + Freshness-Ø
// ---------------------------------------------------------------------------

test("aggregate: quality-Sektion (Topic-Page-Ratio pro Engine, Freshness-Ø über Samples)", () => {
	const r = aggregate([E_SUCCESS, E_QUALITY_A, E_QUALITY_B, E_CACHE, E_FAILED], 0, [], undefined);
	// Topic-Pages werden über alle Entries PER ENGINE aufsummiert.
	assert.deepEqual(r.quality.topicPages, {
		google: { topic: 4, results: 20 },
		bing: { topic: 19, results: 20 },
	});
	// Freshness: Ø nur über die Samples, die den Wert tragen (0,5 + 1 → 0,75).
	assert.equal(r.quality.freshnessSamples, 2);
	assert.equal(r.quality.freshnessParsed, 0.75);
	// Entries ohne quality (Alt-Form, Cache-Hit, Error-Pfad) stören nichts.
	assert.equal(r.total, 5);
});

test("aggregate: quality leer, wenn kein Entry eines trägt (Alt-Bestand)", () => {
	const r = aggregate([E_SUCCESS, E_CACHE, E_FAILED], 0, [], undefined);
	assert.deepEqual(r.quality.topicPages, {});
	assert.equal(r.quality.freshnessSamples, 0);
	assert.equal(r.quality.freshnessParsed, undefined);
});

test("topN: Cap + Tie-break (key asc bei gleicher Zahl)", () => {
	const m = new Map([["z", 2], ["a", 2], ["m", 5], ["b", 1]]);
	assert.deepEqual(topN(m, 3), [["m", 5], ["a", 2], ["z", 2]]);
	assert.deepEqual(topN(m, 10), [["m", 5], ["a", 2], ["z", 2], ["b", 1]]);
});

// ---------------------------------------------------------------------------
// Stats helpers
// ---------------------------------------------------------------------------

test("mean/median/percentile: Randfälle + Nearest-Rank-Semantik", () => {
	assert.equal(mean([]), 0);
	assert.equal(mean([1, 2, 3]), 2);
	assert.equal(median([]), 0);
	assert.equal(median([3, 1, 2]), 2);
	assert.equal(median([4, 1, 3, 2]), 2.5, "gerade: Mittel der beiden mitten");
	assert.equal(percentile([], 0.5), 0);
	assert.equal(percentile([40, 10, 30, 20], 0.5), 20, "ungesortiert rein, nearest-rank");
	assert.equal(percentile([10, 20, 30, 40], 0.5), 20, "ceil(0.5·4)−1 = idx 1");
	assert.equal(percentile([10, 20, 30, 40], 0.95), 40, "ceil(0.95·4)−1 = idx 3");
	assert.equal(percentile([7], 0.95), 7, "Einzelwert");
});

// ---------------------------------------------------------------------------
// isEntry / parseText (malformed handling)
// ---------------------------------------------------------------------------

test("isEntry: Shape-Guard", () => {
	assert.equal(isEntry(E_SUCCESS), true);
	assert.equal(isEntry(null), false);
	assert.equal(isEntry("text"), false);
	assert.equal(isEntry({ ...E_SUCCESS, wallTimeMs: "6000" }), false, "Typ-Check je Feld");
	assert.equal(isEntry({ ...E_SUCCESS, perEngine: null }), false);
	assert.equal(isEntry({ ...E_SUCCESS, topResults: "x" }), false);
	assert.equal(isEntry({ ts: "2026-01-01T00:00:00.000Z" }), false, "zu wenige Felder");
});

test("parseText: gültige Zeilen durch, malformed + Leerzeilen übersprungen", () => {
	const text = [
		JSON.stringify(E_SUCCESS),
		"", // Leerzeile (Trailing newline etc.) — zählt NICHT als malformed
		"   ",
		"{defekt", // JSON-Müll
		JSON.stringify({ ts: "2026-11-15T10:00:00.000Z" }), // Shape-Müll
		JSON.stringify(E_CACHE),
	].join("\n");
	const r = parseText(text);
	assert.equal(r.entries.length, 2);
	assert.deepEqual(r.entries.map((e) => e.id), ["aaaaaaaa", "bbbbbbbb"]);
	assert.equal(r.malformed, 2);
	// Leerer Text → nichts, nichts.
	assert.deepEqual(parseText(""), { entries: [], malformed: 0 });
});

// ---------------------------------------------------------------------------
// File layer: statsFiles + readAll (temp dir via GOOGLESEARCH_HOME)
// ---------------------------------------------------------------------------

test("Datei-Ebene: statsFiles filtert/sortiert, readAll zählt malformed über Dateien", async () => {
	const statsDir = path.join(HOME, ".cache", "stats");
	await fs.mkdir(statsDir, { recursive: true });
	// Zwei Monatsdateien + Müll, der NICHT ins Matching passt. (stats-2026-13
	// passt LEIDER ins Regex — \d{2} kennt keine Monatsgrenzen; dokumentiert.)
	await fs.writeFile(
		path.join(statsDir, "stats-2026-11.jsonl"),
		`${JSON.stringify(E_SUCCESS)}\n{kaputt\n${JSON.stringify(E_FAILED)}\n`,
	);
	await fs.writeFile(
		path.join(statsDir, "stats-2026-12.jsonl"),
		`${JSON.stringify(E_CACHE)}\n`,
	);
	await fs.writeFile(path.join(statsDir, "notes.txt"), "ignored");
	await fs.writeFile(path.join(statsDir, "stats-2026-13.jsonl"), "Monat 13? Doch, Regex_matcht.");
	await fs.writeFile(path.join(statsDir, "stats-2026.jsonl"), "kein Monat");

	const files = await statsFiles();
	assert.deepEqual(files, ["stats-2026-11.jsonl", "stats-2026-12.jsonl", "stats-2026-13.jsonl"], "Strict-Matching + Sortierung");

	const { entries, malformed } = await readAll(files);
	assert.equal(entries.length, 3);
	assert.equal(malformed, 2, "„{kaputt“ + die Zeile aus stats-2026-13.jsonl");

	// since-Filter (wie im Main): ISO-String-Vergleich ts >= since.
	const since = new Date("2026-12-01").toISOString();
	const filtered = entries.filter((e) => e.ts >= since);
	assert.deepEqual(filtered.map((e) => e.id), ["bbbbbbbb"]);

	// Fehlendes Verzeichnis → keine Dateien, kein Crash.
	const r = aggregate(filtered, malformed, files, since);
	assert.equal(r.total, 1);
	assert.equal(r.cacheHits, 1);
});