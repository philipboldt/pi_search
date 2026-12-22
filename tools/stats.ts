/**
 * Stats reader CLI: aggregates the per-search statistics (JSONL) written by
 * the search pipeline (src/stats.ts) — one SearchStatsEntry per search.
 *
 *   npm run stats [--json] [--since YYYY-MM-DD]
 *
 * Options:
 *   (keine)        human-readable report: totals, cache-hit rate,
 *                  per-engine outcomes (ok rate, result counts, AI-summary
 *                  rate, captcha count, p50/p95 wall time), Qualität
 *                  (topic-page ratio per engine + freshness coverage,
 *                  R12), Alarme (Threshold-Auswertung über die letzten
 *                  20 Läufe pro Engine, R14: ok-Rate < 90 %, Captcha-
 *                  Rate > 1/10, Treffer-p50 < 8, Latenz-p95-Bound,
 *                  Topic-Page-Ratio > 50 % bei timeRange-Suchen),
 *                  top domains, top queries
 *   --json         the raw aggregated object (JSON, machine-readable)
 *   --since <date> only entries with ts >= date (e.g. 2026-12-01);
 *                  files are scanned regardless, entries filtered by ts
 *
 * Scans .cache/stats/stats-*.jsonl (monthly rotation, statsFileFor in
 * src/stats.ts). Robust against a missing directory (report: "no stats")
 * and against malformed lines (skipped + counted, never aborts).
 *
 * Testability (test/stats-reader.test.ts, test/stats-alarms.test.ts):
 * the pure parts — statsFiles, readAll/parseText, isEntry, aggregate,
 * mean/median/percentile/topN, buildAlarms/renderAlarmSection (R14) —
 * are exported; the CLI main runs only when invoked directly (isMain
 * guard), so the module can be imported without printing a report.
 */
import * as fs from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { STATS_DIR } from "../src/stats.js";
import type { EngineId, SearchStatsEntry } from "../src/types.js";
// ── CLI arguments ─────────────────────────────────────────────────────
let asJson = false;
let sinceIso: string | undefined;
for (let i = 2; i < process.argv.length; i++) {
	const arg = process.argv[i];
	// noUncheckedIndexedAccess: the loop guard does not secure the range.
	if (arg === undefined) continue;
	if (arg === "--json") {
		asJson = true;
	} else if (arg === "--since") {
		sinceIso = parseSince(process.argv[++i] ?? "");
	} else if (arg.startsWith("--since=")) {
		sinceIso = parseSince(arg.slice("--since=".length));
	} else if (!arg.startsWith("-")) {
		// Positional fallback: bare date.
		sinceIso = parseSince(arg);
	}
}

/** Date string → ISO ts (only the filter is kept); undefined + warning on garbage. */
function parseSince(raw: string): string | undefined {
	if (raw === "") {
		console.error("[stats] --since erwartet ein Datum (z. B. 2026-12-01).");
		process.exit(1);
	}
	if (Number.isNaN(Date.parse(raw))) {
		console.error(`[stats] --since: ungültiges Datum „${raw}".`);
		process.exit(1);
	}
	return new Date(raw).toISOString();
}

// ── Entry reading ─────────────────────────────────────────────────────

/** All stats files present in STATS_DIR (sorted by name = chronological). */
export async function statsFiles(): Promise<string[]> {
	try {
		const names = await fs.readdir(STATS_DIR);
		return names.filter((n) => /^stats-\d{4}-\d{2}\.jsonl$/.test(n)).sort();
	} catch {
		return []; // Missing directory (or unreadable) → no stats, no crash.
	}
}

/** Read result of all files: valid entries + skipped malformed lines. */
export interface ReadResult {
	entries: SearchStatsEntry[];
	/** Lines that failed JSON parsing or shape validation. */
	malformed: number;
}

/** Read + validate every line of every file (malformed lines skipped). */
export async function readAll(files: string[]): Promise<ReadResult> {
	const entries: SearchStatsEntry[] = [];
	let malformed = 0;
	for (const name of files) {
		let text: string;
		try {
			text = await fs.readFile(`${STATS_DIR}/${name}`, "utf8");
		} catch {
			continue; // Vanished mid-scan — treat like no data.
		}
		const part = parseText(text);
		entries.push(...part.entries);
		malformed += part.malformed;
	}
	return { entries, malformed };
}

/** File text → entries + malformed count (pure; blank lines ignored). */
export function parseText(text: string): ReadResult {
	const entries: SearchStatsEntry[] = [];
	let malformed = 0;
	for (const line of text.split("\n")) {
		if (line.trim() === "") continue; // Trailing newline etc.
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch {
			malformed++;
			continue;
		}
		if (isEntry(parsed)) entries.push(parsed);
		else malformed++;
	}
	return { entries, malformed };
}

/** Shape guard: good enough for hand-corrupted/hand-truncated lines. */
export function isEntry(value: unknown): value is SearchStatsEntry {
	if (typeof value !== "object" || value === null) return false;
	const e = value as Record<string, unknown>;
	return (
		typeof e["ts"] === "string" &&
		typeof e["id"] === "string" &&
		typeof e["query"] === "string" &&
		typeof e["cacheHit"] === "boolean" &&
		typeof e["wallTimeMs"] === "number" &&
		typeof e["perEngine"] === "object" &&
		e["perEngine"] !== null &&
		Array.isArray(e["topResults"])
	);
}

// ── Aggregation ───────────────────────────────────────────────────────

/** Per-engine accumulator of the report. */
export interface EngineAgg {
	runs: number;
	ok: number;
	resultCounts: number[];
	/** AI summary: "yes"/"no" runs; null (engine has no slot) stays out. */
	aiYes: number;
	aiNo: number;
	captcha: number;
	wallTimes: number[];
}

/**
 * Quality section of the report (R12, backlog C2-Quality): the L3
 * signal from the entry quality field (src/stats.ts qualityOf) —
 * topic-page ratios aggregated PER ENGINE over all entries + the mean
 * freshness coverage over the timeRange searches that carried one.
 */
export interface QualityAgg {
	/** Topic pages summed per engine (only engines that carried results). */
	topicPages: Record<string, { topic: number; results: number }>;
	/** Mean freshnessParsed (0–1) over the samples; undefined when none. */
	freshnessParsed: number | undefined;
	/** Number of entries that contributed to freshnessParsed. */
	freshnessSamples: number;
}

/** The whole aggregated report (--json prints exactly this). */
export interface StatsReport {
	/** Stats files scanned (basename) + the since filter in force. */
	files: string[];
	since: string | undefined;
	/** Entries counted (after the since filter). */
	total: number;
	cacheHits: number;
	/** Error-path entries (failed: true). */
	failed: number;
	malformedLines: number;
	engines: Record<string, EngineAgg>;
	/** Quality telemetry (R12): topic-page ratios + freshness coverage. */
	quality: QualityAgg;
	/** Alarm-Report (R14): threshold findings per engine (sorted by id). */
	alarms: EngineAlarm[];
	/** [domain, count] pairs, sorted by count desc. */
	topDomains: [string, number][];
	/** [query, count] pairs, sorted by count desc. */
	topQueries: [string, number][];
}

/** Entries + malformed count → the report object (since: the filter in force). */
export function aggregate(entries: SearchStatsEntry[], malformed: number, files: string[], since: string | undefined): StatsReport {
	const report: StatsReport = {
		files,
		since,
		total: entries.length,
		cacheHits: 0,
		failed: 0,
		malformedLines: malformed,
		engines: {},
		quality: { topicPages: {}, freshnessParsed: undefined, freshnessSamples: 0 },
		alarms: [],
		topDomains: [],
		topQueries: [],
	};

	// Domains/queries tallies.
	const domains = new Map<string, number>();
	const queries = new Map<string, number>();
	// Freshness coverage samples (timeRange searches that carried one).
	const freshnessValues: number[] = [];

	for (const entry of entries) {
		if (entry.cacheHit) report.cacheHits++;
		if (entry.failed === true) report.failed++;
		for (const r of entry.topResults) {
			if (r.domain !== "") domains.set(r.domain, (domains.get(r.domain) ?? 0) + 1);
		}
		queries.set(entry.query, (queries.get(entry.query) ?? 0) + 1);

		for (const [id, eng] of Object.entries(entry.perEngine) as [EngineId, NonNullable<(typeof entry.perEngine)[EngineId]>][]) {
			const agg = (report.engines[id] ??= {
				runs: 0, ok: 0, resultCounts: [], aiYes: 0, aiNo: 0, captcha: 0, wallTimes: [],
			});
			agg.runs++;
			if (eng.ok) agg.ok++;
			agg.resultCounts.push(eng.resultCount);
			if (eng.aiSummary === "yes") agg.aiYes++;
			else if (eng.aiSummary === "no") agg.aiNo++;
			if (eng.captcha) agg.captcha++;
			if (eng.wallTimeMs > 0) agg.wallTimes.push(eng.wallTimeMs);
		}

		// Quality telemetry (R12): topic pages summed per engine,
		// freshnessParsed collected as samples for the mean.
		const q = entry.quality;
		if (q !== undefined) {
			if (q.topicPages !== undefined) {
				for (const [id, t] of Object.entries(q.topicPages)) {
					if (t === undefined) continue;
					const acc = (report.quality.topicPages[id] ??= { topic: 0, results: 0 });
					acc.topic += t.topic;
					acc.results += t.results;
				}
			}
			if (q.freshnessParsed !== undefined) freshnessValues.push(q.freshnessParsed);
		}
	}

	report.quality.freshnessParsed = freshnessValues.length > 0 ? mean(freshnessValues) : undefined;
	report.quality.freshnessSamples = freshnessValues.length;

	// Alarm-Report (R14): threshold derivation over the (filtered) entries.
	report.alarms = buildAlarms(entries);

	report.topDomains = topN(domains, 10);
	report.topQueries = topN(queries, 5);
	return report;
}

/** Map → [key, count][] sorted by count desc, key asc as tie-break. */
export function topN(m: Map<string, number>, n: number): [string, number][] {
	return [...m.entries()]
		.sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
		.slice(0, n);
}

// ── Human-readable report ─────────────────────────────────────────────

/** Render the report for the console (German, style of tools/cache.ts). */
function render(r: StatsReport): string {
	const out: string[] = [];
	out.push("pi_search – Suchstatistiken");
	out.push(
		`  Dateien: ${r.files.length > 0 ? r.files.join(", ") : "keine"}  ·  ` +
			`${r.since !== undefined ? `seit ${r.since.slice(0, 10)}` : "ohne Filter"}`,
	);
	out.push(
		`  ${String(r.total).padStart(5)} Suchen  ·  ` +
			`Cache-Hits: ${r.cacheHits} (${pct(r.cacheHits, r.total)})  ·  ` +
			`fehlgeschlagen: ${r.failed}  ·  ` +
			`malformed Zeilen übersprungen: ${r.malformedLines}`,
	);

	if (r.total === 0) {
		out.push("", "Noch keine Einträge (Suchen ausführen, dann erneut aufrufen).");
		return out.join("\n");
	}

	// Per engine: only engines that actually ran.
	const engineIds = Object.keys(r.engines).sort();
	if (engineIds.length > 0) {
		out.push("", "Engine-Auswertungen:");
		out.push(
			`  ${"engine".padEnd(11)} ${"runs".padStart(5)}  ${"ok".padStart(6)}  ` +
				`${"Ø Treffer".padStart(9)}  ${"median".padStart(6)}  ${"p50".padStart(7)}  ${"p95".padStart(7)}  ` +
				`${"captcha".padStart(7)}  AI yes/no`,
		);
		for (const id of engineIds) {
			const a = r.engines[id]!; // id came from Object.keys.
			const avg = mean(a.resultCounts);
			const med = median(a.resultCounts);
			const p50 = percentile(a.wallTimes, 0.5);
			const p95 = percentile(a.wallTimes, 0.95);
			const ai =
				a.aiYes + a.aiNo > 0 ? `${pct(a.aiYes, a.aiYes + a.aiNo)} yes (${a.aiYes}/${a.aiNo})` : "–";
			out.push(
				`  ${id.padEnd(11)} ${String(a.runs).padStart(5)}  ${pct(a.ok, a.runs).padStart(6)}  ` +
					`${avg.toFixed(1).padStart(9)}  ${String(med).padStart(6)}  ` +
					`${fmt(p50).padStart(7)}  ${fmt(p95).padStart(7)}  ` +
					`${String(a.captcha).padStart(7)}  ${ai}`,
			);
		}
	}

	if (r.topDomains.length > 0) {
		out.push("", "Top 10 Domains (über alle topResults):");
		r.topDomains.forEach(([domain, count], i) => {
			out.push(`  ${String(i + 1).padStart(2)}. ${domain.padEnd(40)} ${String(count).padStart(4)}×`);
		});
	}

	// Quality section (R12): only when any entry carried quality data.
	const q = r.quality;
	const topicIds = Object.keys(q.topicPages).sort();
	if (topicIds.length > 0 || q.freshnessSamples > 0) {
		out.push("", "Qualität:");
		for (const id of topicIds) {
			const t = q.topicPages[id]!; // id came from Object.keys.
			out.push(
				`  Topic-Page-Ratio  ${id.padEnd(11)} ${pct(t.topic, t.results).padStart(6)}  ` +
					`(${t.topic}/${t.results} Treffer)`,
			);
		}
		if (q.freshnessSamples > 0) {
			const cover = q.freshnessParsed ?? 0;
			// pct() takes part/whole — the coverage IS a 0–1 share.
			out.push(
				`  Freshness-Coverage (timeRange-Suchen): ${pct(cover, 1)}  ` +
					`(Ø aus ${q.freshnessSamples} Suchen)`,
			);
		}
	}

	// Alarm-Sektion (R14): renderAlarmSection deckt den Leer-Fall selbst ab.
	out.push(...renderAlarmSection(r.alarms));

	if (r.topQueries.length > 0) {
		out.push("", "Top 5 Queries:");
		r.topQueries.forEach(([query, count], i) => {
			out.push(`  ${String(i + 1).padStart(2)}. ${query.padEnd(40)} ${String(count).padStart(4)}×`);
		});
	}

	return out.join("\n");
}

// ── Alarm-Report (R14, backlog C2-Quality) ───────────────────────────
// Threshold-Auswertung über die letzten ALARM_WINDOW Läufe pro Engine:
// L1 (ok/captcha/resultCount/wallTime) + L3 (Topic-Page-Ratio der
// timeRange-Suchen aus dem R12-quality-Feld — der VW-Fall: 10/10 „ok“
// Bing-Topic-Pages ohne Artikel). Reine Funktion (buildAlarms) über
// die Entries, Render (renderAlarmSection) in Zeilen — beides exportiert
// und in test/stats-alarms.test.ts gefahren.

/** Fenstergröße der Alarm-Auswertung: die letzten N Läufe pro Engine. */
export const ALARM_WINDOW = 20;

/** Alarm-Schwellen (strikte Vergleiche: < Alarm, > Alarm). */
export const ALARM_OK_RATE = 0.9; // ok-Rate unter 90 % → Alarm
export const ALARM_CAPTCHA_RATE = 0.1; // Captcha-Rate über 1/10 → Alarm
export const ALARM_P50_RESULTS = 8; // Treffer-p50 unter 8 → Alarm
export const ALARM_TOPIC_RATIO = 0.5; // Topic-Page-Ratio über 50 % (timeRange) → Alarm

/**
 * Latenz-Bounds für den p95-Hinweis (ms). Google fährt die teuerste
 * Route (Broker-Navigation + AI-Overview-Ladung) → 15 s; DDG die
 * schnellste → 5 s; Bing dazwischen → 8 s. Werte aus dem Bestand
 * (tools/bench-latency.ts) abgeleitet, bewusst als Hinweis (kein
 * Alarm): Latenz allein heißt nicht kaputt.
 */
export const LATENCY_BOUNDS_MS: Record<EngineId, number> = {
	google: 15_000,
	duckduckgo: 5_000,
	bing: 8_000,
};

/** Severity eines Alarm-Findings. */
export type AlarmLevel = "alarm" | "hinweis" | "ok";

/** Ein gefeuertes Threshold-Finding (Engine-Sektion). */
export interface AlarmFinding {
	/** Die Regel, die gefeuert hat. */
	rule: "ok-rate" | "captcha" | "p50-results" | "p95-latency" | "topic-pages";
	/** "alarm" = kaputt-Verdacht, "hinweis" = Latenz-Bound gerissen. */
	kind: "alarm" | "hinweis";
	/** Deutsche Beschreibung mit Zahlen (Reporterzeile). */
	detail: string;
}

/** Alarm-Auswertung einer Engine über das Fenster (buildAlarms). */
export interface EngineAlarm {
	engine: EngineId;
	/** Läufe im Fenster (≤ ALARM_WINDOW; Cache-Hits zählen nie mit). */
	runs: number;
	ok: number;
	captcha: number;
	/** ok/runs (0–1). */
	okRate: number;
	/** captcha/runs (0–1). */
	captchaRate: number;
	/** Nearest-rank p50 der resultCount-Werte. */
	p50Results: number;
	/** Nearest-rank p95 der Wall-Zeiten (> 0; Error-Pfade mit 0 zählen nicht). */
	p95WallMs: number;
	latencyBoundMs: number;
	/** Topic-Page-Zähler summiert über die timeRange-Läufe im Fenster. */
	topicPages: number;
	topicResults: number;
	/** timeRange-Läufe im Fenster mit R12-quality-Daten (0 = kein Input). */
	topicSamples: number;
	findings: AlarmFinding[];
	/** Schlechteste Stufe: mind. ein Alarm → "alarm", sonst Hinweis/ok. */
	level: AlarmLevel;
}

/**
 * Entries → Alarm-Auswertung pro Engine (rein). Pro Engine: die letzten
 * ALARM_WINDOW Entries, die die Engine in perEngine tragen (ts-aufsteigend;
 * Cache-Hits haben leeres perEngine und fallen raus). Thresholds:
 *  - ok-Rate < 90 % → Alarm,
 *  - Captcha-Rate > 1/10 → Alarm,
 *  - Treffer-p50 < 8 → Alarm,
 *  - Latenz-p95 über dem Engine-Bound → Hinweis,
 *  - Topic-Page-Ratio > 50 % über die timeRange-Läufe mit quality-Feld
 *    → Alarm (der VW-Fall; nur wenn samples > 0).
 */
export function buildAlarms(entries: SearchStatsEntry[]): EngineAlarm[] {
	// Läufe pro Engine, chronologisch (Files kommen sortiert, der
	// Sortierversicherung kostet bei dieser Größenordnung nichts).
	const runsByEngine = new Map<EngineId, SearchStatsEntry[]>();
	const sorted = [...entries].sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0));
	for (const entry of sorted) {
		for (const [id, eng] of Object.entries(entry.perEngine)) {
			if (eng === undefined) continue; // Slot nur setzen, wenn Engine lief.
			const engineId = id as EngineId;
			const list = runsByEngine.get(engineId) ?? [];
			list.push(entry);
			runsByEngine.set(engineId, list);
		}
	}

	const alarms: EngineAlarm[] = [];
	for (const [engineId, list] of runsByEngine) {
		const window = list.slice(-ALARM_WINDOW);
		let ok = 0;
		let captcha = 0;
		let topicPages = 0;
		let topicResults = 0;
		let topicSamples = 0;
		const resultCounts: number[] = [];
		const wallTimes: number[] = [];
		for (const entry of window) {
			const eng = entry.perEngine[engineId];
			if (eng === undefined) continue;
			if (eng.ok) ok++;
			if (eng.captcha) captcha++;
			resultCounts.push(eng.resultCount);
			if (eng.wallTimeMs > 0) wallTimes.push(eng.wallTimeMs);
			// R12-Topic-Input: nur timeRange-Läufe mit quality-Daten zählen
			// (ohne Zeitfilter sagt die Ratio nichts — News-Intent ist der Fall).
			if (entry.params.timeRange !== undefined) {
				const t = entry.quality?.topicPages?.[engineId];
				if (t !== undefined) {
					topicPages += t.topic;
					topicResults += t.results;
					topicSamples++;
				}
			}
		}

		const runs = window.length;
		const okRate = runs > 0 ? ok / runs : 0;
		const captchaRate = runs > 0 ? captcha / runs : 0;
		const p50Results = percentile(resultCounts, 0.5);
		const p95WallMs = percentile(wallTimes, 0.95);
		const latencyBoundMs = LATENCY_BOUNDS_MS[engineId] ?? 15_000;

		const findings: AlarmFinding[] = [];
		if (runs > 0 && okRate < ALARM_OK_RATE) {
			findings.push({
				rule: "ok-rate", kind: "alarm",
				detail: `ok-Rate ${pct(ok, runs)} unter ${pct(ALARM_OK_RATE, 1)} (${ok}/${runs})`,
			});
		}
		if (captchaRate > ALARM_CAPTCHA_RATE) {
			findings.push({
				rule: "captcha", kind: "alarm",
				detail: `Captcha-Rate ${pct(captcha, runs)} über ${pct(ALARM_CAPTCHA_RATE, 1)} (${captcha}/${runs})`,
			});
		}
		if (runs > 0 && p50Results < ALARM_P50_RESULTS) {
			findings.push({
				rule: "p50-results", kind: "alarm",
				detail: `Treffer-p50 ${String(p50Results)} unter ${ALARM_P50_RESULTS}`,
			});
		}
		if (p95WallMs > latencyBoundMs) {
			findings.push({
				rule: "p95-latency", kind: "hinweis",
				detail: `Latenz p95 ${fmt(p95WallMs)} über Bound ${fmt(latencyBoundMs)}`,
			});
		}
		if (topicSamples > 0 && topicResults > 0 && topicPages / topicResults > ALARM_TOPIC_RATIO) {
			findings.push({
				rule: "topic-pages", kind: "alarm",
				detail: `Topic-Page-Ratio ${pct(topicPages, topicResults)} über ${pct(ALARM_TOPIC_RATIO, 1)} ` +
					`(timeRange-Suchen, ${String(topicSamples)} Samples)`,
			});
		}

		const level: AlarmLevel =
			findings.some((f) => f.kind === "alarm") ? "alarm"
				: findings.length > 0 ? "hinweis"
					: "ok";

		alarms.push({
			engine: engineId, runs, ok, captcha, okRate, captchaRate,
			p50Results, p95WallMs, latencyBoundMs,
			topicPages, topicResults, topicSamples, findings, level,
		});
	}
	return alarms.sort((a, b) => (a.engine < b.engine ? -1 : a.engine > b.engine ? 1 : 0));
}

/** Level → Reporter-Label (Deutsch, Stil der übrigen Sektionen). */
function alarmLevelLabel(level: AlarmLevel): string {
	return level === "alarm" ? "ALARM" : level === "hinweis" ? "Hinweis" : "ok";
}

/** Alarm-Sektion als Reportzeilen (render() hängt sie zwischen Qualität und Top Queries). */
export function renderAlarmSection(alarms: EngineAlarm[]): string[] {
	const out: string[] = [];
	out.push("", `Alarme (Fenster: letzte ${String(ALARM_WINDOW)} Läufe pro Engine):`);
	if (alarms.length === 0) {
		out.push("  Keine Engine-Läufe im Stats-Bestand.");
		return out;
	}
	let flagged = 0;
	for (const a of alarms) {
		const topicPart =
			a.topicSamples > 0
				? `  ·  Topic-Page ${pct(a.topicPages, a.topicResults)} (${String(a.topicSamples)}× timeRange)`
				: "";
		out.push(
			`  ${a.engine.padEnd(11)} ${String(a.runs).padStart(2)} Läufe  ·  ` +
				`ok ${pct(a.ok, a.runs).padStart(6)}  ·  ` +
				`captcha ${pct(a.captcha, a.runs).padStart(6)}  ·  ` +
				`p50-Treffer ${String(a.p50Results).padStart(3)}  ·  ` +
				`p95 ${fmt(a.p95WallMs)} / Bound ${fmt(a.latencyBoundMs)}${topicPart}  →  ` +
				`${alarmLevelLabel(a.level)}`,
		);
		if (a.level !== "ok") {
			flagged++;
			for (const f of a.findings) {
				out.push(`      ${f.kind === "alarm" ? "⚠" : "ℹ"} ${f.detail}`);
			}
		}
	}
	if (flagged === 0) {
		out.push("  Keine Alarme — alle Engines innerhalb der Thresholds.");
	}
	return out;
}

// ── Stats helpers ─────────────────────────────────────────────────────

/** Arithmetic mean (0 on empty). */
export function mean(values: number[]): number {
	if (values.length === 0) return 0;
	return values.reduce((a, b) => a + b, 0) / values.length;
}

/** Median: middle value (odd) / mean of the two middles (even); 0 on empty. */
export function median(values: number[]): number {
	if (values.length === 0) return 0;
	const sorted = [...values].sort((a, b) => a - b);
	const mid = Math.floor(sorted.length / 2);
	return sorted.length % 2 === 0 ? (sorted[mid - 1]! + sorted[mid]!) / 2 : sorted[mid]!;
}

/** Nearest-rank percentile on a (unsorted) values array; 0 on empty. */
export function percentile(values: number[], q: number): number {
	if (values.length === 0) return 0;
	const sorted = [...values].sort((a, b) => a - b);
	const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
	// idx is always in range via the length guard + clamp.
	return sorted[idx]!;
}

/** ms → „6,2 s" (German, one decimal). */
function fmt(ms: number): string {
	return `${(ms / 1000).toFixed(1)} s`;
}

/** Percentage as German string („16,7 %"; "–" when no denominator). */
function pct(part: number, whole: number): string {
	if (whole === 0) return "–";
	return `${((part / whole) * 100).toFixed(1).replace(".", ",")} %`;
}

// ── Main (only when invoked directly — the import guard keeps the
// module quiet for test/stats-reader.test.ts) ─────────────────────────
const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
	const files = await statsFiles();
	const { entries, malformed } = await readAll(files);

	const filtered = sinceIso !== undefined ? entries.filter((e) => e.ts >= sinceIso) : entries;
	const report = aggregate(filtered, malformed, files, sinceIso);

	if (asJson) {
		console.log(JSON.stringify(report, null, 2));
	} else {
		console.log(render(report));
	}
}