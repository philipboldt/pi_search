import { test, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { EngineId, SearchStatsEntry, TimeRange } from "../src/types.js";

/**
 * Tests for the alarm report (R14, backlog C2-Quality) in tools/stats.ts
 * — headless, no browser.
 *
 * Strategy: buildAlarms/renderAlarmSection are pure functions over
 * hand-built fixture entries (Alarm-Fall + Ruhe-Fall + Boundary-Fall).
 * The file layer needs no extra coverage here (test/stats-reader.test.ts
 * owns it) — but STATS_DIR binds at module load, so the dynamic import
 * runs under a GOOGLESEARCH_HOME temp dir like the reader tests.
 */

const HOME = await fs.mkdtemp(path.join(os.tmpdir(), "pi-search-stats-alarms-"));
process.env.GOOGLESEARCH_HOME = HOME;
const tool = await import("../tools/stats.js");
const { aggregate, buildAlarms, renderAlarmSection, ALARM_WINDOW } = tool;

after(async () => {
	await fs.rm(HOME, { recursive: true, force: true });
	delete process.env.GOOGLESEARCH_HOME;
});

// ---------------------------------------------------------------------------
// Fixture builder
// ---------------------------------------------------------------------------

interface RunOpts {
	engine?: EngineId;
	ok?: boolean;
	rc?: number;
	wall?: number;
	captcha?: boolean;
	/** timeRange of the run — gates the R12 topic-page input. */
	timeRange?: TimeRange;
	/** topic pages of the run (only meaningful with timeRange set). */
	topic?: number;
}

/** One fixture entry: i drives the ts (60 s apart, chronological). */
function run(i: number, over: RunOpts = {}): SearchStatsEntry {
	const engineId: EngineId = over.engine ?? "bing";
	const ok = over.ok ?? true;
	const perEngine: SearchStatsEntry["perEngine"] = {
		[engineId]: {
			ran: true, ok, resultCount: over.rc ?? 9, aiSummary: null,
			status: ok ? "ok" : "degraded",
			wallTimeMs: over.wall ?? 6000,
			captcha: over.captcha ?? false,
		},
	};
	const entry: SearchStatsEntry = {
		ts: new Date(Date.parse("2026-12-01T00:00:00.000Z") + i * 60_000).toISOString(),
		id: String(i).padStart(8, "0"),
		source: "tool",
		query: "volkswagen aktie news",
		params: {
			numResults: 10,
			engines: [engineId],
			ranking: "reference",
			stealth: "balanced",
			// exactOptionalPropertyTypes: timeRange nur schreiben, wenn gesetzt.
			...(over.timeRange !== undefined ? { timeRange: over.timeRange } : {}),
		},
		cacheHit: false,
		perEngine,
		topResults: [],
		wallTimeMs: over.wall ?? 6000,
		...(over.topic !== undefined
			? { quality: { topicPages: { [engineId]: { topic: over.topic, results: 10 } } } }
			: {}),
	};
	return entry;
}

/** Ein Cache-Hit-Entry (leeres perEngine — zählt in keinem Fenster mit). */
function cacheHit(i: number): SearchStatsEntry {
	return {
		...run(i),
		id: `c${String(i).padStart(7, "0")}`,
		cacheHit: true,
		perEngine: {},
	};
}

/**
 * Alarm-Fall (bing, 20 Läufe): ok 17/20 (85 % < 90 %), captcha 4/20
 * (20 % > 10 %), Treffer abwechselnd 5/8 → p50 = 5 (< 8), zwei 9,5-s-
 * Ausreißer (nearest-rank p95 bei n=20 = idx 18 → 9,5 s; Bound bing
 * 8 s), 3× timeRange mit 7/10 Topic-Pages → Ratio 70 % (> 50 %).
 * Alle fünf Regeln feuern.
 */
function alarmEntries(engine: EngineId = "bing"): SearchStatsEntry[] {
	const entries: SearchStatsEntry[] = [];
	for (let i = 0; i < ALARM_WINDOW; i++) {
		entries.push(run(i, {
			engine,
			ok: i >= 3, // 3 Fehlschläge → 17/20 ok
			rc: i % 2 === 0 ? 5 : 8, // p50 (nearest-rank, 20 Werte) = 5
			captcha: i < 4, // 4/20 = 20 %
			wall: i < 2 ? 9500 : 6000, // p95 = 9,5 s (idx 18/19)
			...(i % 7 === 0 ? { timeRange: "day" as const, topic: 7 } : {}), // i = 0, 7, 14
		}));
	}
	return entries;
}

/**
 * Ruhe-Fall (google, 20 Läufe): alles ok, 0 Captcha, Treffer 9–11,
 * Latenzen 5–12,5 s (p95 < 15-s-Bound), 4× timeRange mit 2/10 Topic-
 * Pages → Ratio 20 %. Keine Regel feuert.
 */
function quietEntries(engine: EngineId = "google"): SearchStatsEntry[] {
	const entries: SearchStatsEntry[] = [];
	for (let i = 0; i < ALARM_WINDOW; i++) {
		entries.push(run(i, {
			engine,
			rc: 9 + (i % 3), // 9, 10, 11 im Wechsel → p50 ≥ 9
			wall: 5000 + (i % 6) * 1500, // 5,0–12,5 s
			...(i % 5 === 0 ? { timeRange: "day" as const, topic: 2 } : {}), // i = 0, 5, 10, 15
		}));
	}
	return entries;
}

// ---------------------------------------------------------------------------
// buildAlarms — Ruhe-Fall
// ---------------------------------------------------------------------------

test("buildAlarms: Ruhe-Fall — Level ok, keine Findings, Kennzahlen stimmen", () => {
	const alarms = buildAlarms(quietEntries());
	assert.equal(alarms.length, 1);
	const a = alarms[0]!;
	assert.equal(a.engine, "google");
	assert.equal(a.runs, 20);
	assert.equal(a.ok, 20);
	assert.equal(a.captcha, 0);
	assert.equal(a.okRate, 1);
	assert.equal(a.captchaRate, 0);
	assert.ok(a.p50Results >= 8, `p50 ${a.p50Results} ≥ 8`);
	assert.ok(a.p95WallMs <= 15_000, `p95 ${a.p95WallMs} ≤ Bound`);
	assert.equal(a.latencyBoundMs, 15_000);
	// Topic-Input: 4 Samples × 2/10 → 8/40 = 20 % (kein Alarm).
	assert.equal(a.topicSamples, 4);
	assert.equal(a.topicPages, 8);
	assert.equal(a.topicResults, 40);
	assert.deepEqual(a.findings, []);
	assert.equal(a.level, "ok");
});

// ---------------------------------------------------------------------------
// buildAlarms — Alarm-Fall (alle fünf Regeln)
// ---------------------------------------------------------------------------

test("buildAlarms: Alarm-Fall — alle fünf Regeln feuern, Level alarm", () => {
	const alarms = buildAlarms(alarmEntries());
	assert.equal(alarms.length, 1);
	const a = alarms[0]!;
	assert.equal(a.engine, "bing");
	assert.equal(a.runs, 20);
	assert.equal(a.okRate, 17 / 20);
	assert.equal(a.captchaRate, 4 / 20);
	assert.equal(a.p50Results, 5);
	assert.equal(a.p95WallMs, 9500);
	assert.equal(a.latencyBoundMs, 8_000);
	assert.equal(a.topicSamples, 3);
	assert.equal(a.topicPages, 21);
	assert.equal(a.topicResults, 30);

	assert.deepEqual(
		a.findings.map((f) => [f.rule, f.kind]),
		[
			["ok-rate", "alarm"],
			["captcha", "alarm"],
			["p50-results", "alarm"],
			["p95-latency", "hinweis"],
			["topic-pages", "alarm"],
		],
	);
	assert.equal(a.level, "alarm");
});

test("buildAlarms: Latenz allein → Level hinweis (kein Alarm)", () => {
	// Ruhe-Fall, aber zwei google-Läufe mit 16 s (p95 = idx 18 → 16 s):
	// nur der Bound reißt.
	const entries = quietEntries().map((e, i) =>
		i < 2 ? { ...e, perEngine: { google: { ...e.perEngine.google!, wallTimeMs: 16_000 } } } : e,
	);
	const a = buildAlarms(entries)[0]!;
	assert.equal(a.p95WallMs, 16_000);
	assert.deepEqual(a.findings.map((f) => f.rule), ["p95-latency"]);
	assert.equal(a.level, "hinweis");
});

// ---------------------------------------------------------------------------
// buildAlarms — Fenster-Semantik
// ---------------------------------------------------------------------------

test("buildAlarms: Fenster = die letzten 20 Läufe (ältere Müll-Runs fallen raus)", () => {
	// 22 google-Läufe: die ersten 2 sind der Worst Case, die letzten 20
	// der Ruhe-Fall → Fenster = letzte 20 → Level ok.
	const bad = [0, 1].map((i) =>
		run(i, { engine: "google", ok: false, rc: 1, captcha: true, wall: 30_000 }),
	);
	const good = quietEntries().map((e, i) => run(i + 2, {
		engine: "google",
		rc: 9 + (i % 3),
		wall: 5000 + (i % 6) * 1500,
		...(i % 5 === 0 ? { timeRange: "day" as const, topic: 2 } : {}),
	}));
	const a = buildAlarms([...bad, ...good])[0]!;
	assert.equal(a.runs, 20, "Fenster cappt auf ALARM_WINDOW");
	assert.equal(a.level, "ok");
});

test("buildAlarms: Cache-Hits (leeres perEngine) zählen in keinem Fenster mit", () => {
	const entries = [
		...quietEntries(),
		...[0, 1, 2, 3, 4].map((i) => cacheHit(i + 100)),
	];
	const a = buildAlarms(entries)[0]!;
	assert.equal(a.runs, 20);
	assert.equal(a.level, "ok");
});

test("buildAlarms: mehrere Engines — Fenster pro Engine, Sortierung nach Engine", () => {
	// google ruhig + bing im Alarm-Fall → beide Sektionen, google zuerst.
	const alarms = buildAlarms([...quietEntries("google"), ...alarmEntries("bing")]);
	assert.deepEqual(alarms.map((a) => a.engine), ["bing", "google"].sort());
	assert.equal(alarms.find((a) => a.engine === "google")?.level, "ok");
	assert.equal(alarms.find((a) => a.engine === "bing")?.level, "alarm");
});

// ---------------------------------------------------------------------------
// buildAlarms — Boundaries (strikte Vergleiche)
// ---------------------------------------------------------------------------

test("buildAlarms: exakt auf den Thresholds → kein Alarm (strikte < / >)", () => {
	// 20 bing-Läufe: ok 18/20 = exakt 90 %, captcha 2/20 = exakt 10 %,
	// Treffer alle 8 (p50 = 8), Latenzen alle 8000 (p95 = Bound 8 s).
	const entries: SearchStatsEntry[] = [];
	for (let i = 0; i < ALARM_WINDOW; i++) {
		entries.push(run(i, {
			engine: "bing",
			ok: i >= 2, // 18/20
			rc: 8, // p50 exakt 8
			captcha: i < 2, // exakt 1/10
			wall: 8000, // p95 exakt Bound
		}));
	}
	const a = buildAlarms(entries)[0]!;
	assert.equal(a.okRate, 0.9);
	assert.equal(a.captchaRate, 0.1);
	assert.equal(a.p50Results, 8);
	assert.equal(a.p95WallMs, 8000);
	assert.deepEqual(a.findings, [], "Thresholds sind strikt — Exakt-Treffer feuern nicht");
	assert.equal(a.level, "ok");
});

test("buildAlarms: Topic-Alarm nur bei timeRange-Entries mit quality-Feld", () => {
	// Basis: ruhiger Bing-Bestand OHNE Topic-Daten; 3 timeRange-Runs mit
	// 6/10 Topic-Pages (60 %) + ein NICHT-timeRange-Run mit quality (10/10)
	// — der zählt nicht mit.
	const entries: SearchStatsEntry[] = [];
	for (let i = 0; i < ALARM_WINDOW; i++) {
		// Latenzen 3,0–6,5 s: unter dem 8-s-Bound (bing) — nur der Topic
		// soll feuern.
		entries.push(run(i, { engine: "bing", rc: 9 + (i % 3), wall: 3000 + (i % 6) * 700 }));
	}
	for (const i of [1, 7, 14]) {
		entries[i] = run(i, { engine: "bing", timeRange: "day", topic: 6 });
	}
	// Der Run-99-Entry schiebt den ältesten (i = 0) aus dem Fenster —
	// die Topic-Runs liegen bei 1/7/14 und bleiben alle drei drin.
	entries.push(run(99, { engine: "bing", topic: 10 })); // quality OHNE timeRange.
	const a = buildAlarms(entries)[0]!;
	assert.equal(a.topicSamples, 3, `samples ${a.topicSamples} — Nicht-timeRange-Run excluded`);
	assert.equal(a.topicPages, 18);
	assert.equal(a.topicResults, 30);
	assert.deepEqual(a.findings.map((f) => f.rule), ["topic-pages"]);
	assert.equal(a.level, "alarm");
});

test("buildAlarms: leere Entries → keine Engines", () => {
	assert.deepEqual(buildAlarms([]), []);
});

// ---------------------------------------------------------------------------
// aggregate — alarms-Feld im Report
// ---------------------------------------------------------------------------

test("aggregate: Report trägt alarms (R14), Sortierung nach Engine", () => {
	const entries = [...quietEntries("google"), ...alarmEntries("bing")];
	const r = aggregate(entries, 0, [], undefined);
	assert.equal(r.alarms.length, 2);
	assert.deepEqual(r.alarms.map((a) => a.engine), ["bing", "google"]);
	assert.equal(r.alarms[0]?.level, "alarm");
	assert.equal(r.alarms[1]?.level, "ok");
});

// ---------------------------------------------------------------------------
// renderAlarmSection — Reporter-Ausgabe
// ---------------------------------------------------------------------------

test("renderAlarmSection: Ruhe-Fall — Engine-Zeile + „Keine Alarme“", () => {
	const lines = renderAlarmSection(buildAlarms(quietEntries()));
	const text = lines.join("\n");
	assert.match(lines[0]!, /^$/);
	assert.match(lines[1]!, /^Alarme \(Fenster: letzte 20 Läufe pro Engine\):$/);
	// Engine-Zeile: Kennzahlen + Bound + Topic-Part + Label ok.
	const engineLine = lines[2]!;
	assert.match(engineLine, /^ {2}google {6}20 Läufe {2}· {2}ok 100,0 %/);
	assert.match(engineLine, /p95 12\.5 s \/ Bound 15\.0 s/);
	assert.match(engineLine, /Topic-Page 20,0 % \(4× timeRange\)/);
	assert.match(engineLine, /→ {2}ok$/);
	assert.match(text, /Keine Alarme — alle Engines innerhalb der Thresholds\./);
});

test("renderAlarmSection: Alarm-Fall — ALARM-Label + ⚠/ℹ-Finding-Zeilen", () => {
	const lines = renderAlarmSection(buildAlarms(alarmEntries()));
	const text = lines.join("\n");
	assert.match(lines[2]!, /→ {2}ALARM$/);
	assert.ok(text.includes("⚠ ok-Rate 85,0 % unter 90,0 % (17/20)"));
	assert.ok(text.includes("⚠ Captcha-Rate 20,0 % über 10,0 % (4/20)"));
	assert.ok(text.includes("⚠ Treffer-p50 5 unter 8"));
	assert.ok(text.includes("ℹ Latenz p95 9.5 s über Bound 8.0 s"));
	assert.ok(text.includes("⚠ Topic-Page-Ratio 70,0 % über 50,0 % (timeRange-Suchen, 3 Samples)"));
	assert.match(lines[2]!, /Topic-Page 70,0 % \(3× timeRange\)/);
	// Keine Ruhe-Zeile, wenn mindestens eine Engine geflaggt ist.
	assert.ok(!text.includes("Keine Alarme"));
});

test("renderAlarmSection: keine Engines → Hinweis-Zeile", () => {
	const lines = renderAlarmSection([]);
	assert.deepEqual(lines, ["", "Alarme (Fenster: letzte 20 Läufe pro Engine):", "  Keine Engine-Läufe im Stats-Bestand."]);
});