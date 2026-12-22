import { test, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type * as StatsMod from "../src/stats.js";
import type {
	EngineId, EngineSearchSection, PhaseTiming, SearchResult, SearchResponse, SearchStatsEntry,
} from "../src/types.js";

/**
 * Tests for the per-search stats writer (src/stats.ts).
 *
 * Strategy: STATS_DIR is derived from PACKAGE_ROOT (= GOOGLESEARCH_HOME
 * when set) at MODULE LOAD — so the temp home is set on process.env
 * BEFORE the (dynamic) first import of ../src/stats.js. Headless, no
 * browser: the input is a hand-built SearchResponse/RecordSearchInput
 * fixture; recordSearch() is the full path (build + append), the JSONL
 * is read back and asserted line by line.
 *
 * The write-failure test gets its OWN temp dir + module instance
 * (cache-buster query, pattern of test/config.test.ts) because it has
 * to clobber STATS_DIR with a regular file.
 */

// Temp home BEFORE the module load (STATS_DIR binds at import time).
const HOME = await fs.mkdtemp(path.join(os.tmpdir(), "pi-search-stats-"));
process.env.GOOGLESEARCH_HOME = HOME;
const stats = await import("../src/stats.js");
const { recordSearch, statsFileFor, STATS_DIR } = stats;

after(async () => {
	await fs.rm(HOME, { recursive: true, force: true });
	delete process.env.GOOGLESEARCH_HOME;
});

// ---------------------------------------------------------------------------
// Fixture builders
// ---------------------------------------------------------------------------

/** A positioned result (foundIn only in consensus mode). */
function res(position: number, url: string, foundIn?: EngineId[]): SearchResult {
	return {
		position, title: `t${position}`, url, snippet: "",
		...(foundIn !== undefined ? { foundIn } : {}),
	};
}

/** Result mit ride-along publishedAgo (Bing-News-Form; optionales Feld). */
function resAgo(position: number, url: string, ago?: string): SearchResult {
	const r = res(position, url);
	if (ago !== undefined) (r as SearchResult & { publishedAgo?: string }).publishedAgo = ago;
	return r;
}

/** Engine section with overridable outcome fields. */
function section(over: Partial<EngineSearchSection> & Pick<EngineSearchSection, "results">): EngineSearchSection {
	return {
		status: { level: "ok", notes: [] },
		phaseTimings: [],
		wallTimeMs: 1000,
		...over,
	};
}

/** Final response of a successful search (top-level = reference list). */
function response(over: Partial<SearchResponse> & { results: SearchResult[] }): SearchResponse {
	return {
		query: "q", aiSummary: null, searchedAt: "2026-11-15T10:00:00.000Z", source: "google",
		...over,
	};
}

/** Fixed search start for deterministic ts/monthly file names. */
const START_MS = Date.parse("2026-11-15T10:00:00.000Z");

/** RecordSearchInput with sane defaults; every test overrides what it cares about. */
function input(over: Partial<StatsMod.RecordSearchInput>): StatsMod.RecordSearchInput {
	return {
		query: "bundesliga tabelle",
		options: {},
		numResults: 5,
		source: "tool",
		startedAtMs: START_MS,
		engines: ["google"],
		...over,
	};
}

/** Read the monthly JSONL of a recorded run back as parsed entries. */
async function readEntries(): Promise<SearchStatsEntry[]> {
	const text = await fs.readFile(statsFileFor(new Date(START_MS).toISOString()), "utf8");
	return text.split("\n").filter((l) => l.trim() !== "").map((l) => JSON.parse(l) as SearchStatsEntry);
}

/** Monatsdatei leeren — jeder Entry-Test startet mit frischer Datei. */
async function resetFile(): Promise<void> {
	await fs.rm(statsFileFor(new Date(START_MS).toISOString()), { force: true });
}

// ---------------------------------------------------------------------------
// Entry building: success path
// ---------------------------------------------------------------------------

test("Erfolg: perEngine-Mapping (aiSummary yes/no/null, Status-Level, resultCount)", async () => {
	await resetFile();
	const resp = response({
		results: [res(1, "https://www.example.com/a")],
		engines: {
			google: section({
				results: [res(1, "https://www.example.com/a"), res(2, "https://b.org/b")],
				aiSummary: "Die Tabelle steht so: …",
				wallTimeMs: 6000,
			}),
			bing: section({
				results: [res(1, "https://c.example/x")],
				aiSummary: null, // Slot vorhanden, aber leer → "no"
				status: { level: "degraded", notes: ["parse error"] },
				wallTimeMs: 4000,
			}),
			duckduckgo: section({
				results: [], // 0 Treffer → ok false
				// aiSummary wird von DDG-Sektionen weggelassen → null
				wallTimeMs: 3000,
			}),
		},
		wallTimeMs: 7000,
	});
	await recordSearch(input({ response: resp, engines: ["google", "bing", "duckduckgo"] }));

	const [entry] = await readEntries();
	assert.ok(entry);
	assert.deepEqual(entry.perEngine.google, {
		ran: true, ok: true, resultCount: 2, aiSummary: "yes",
		status: "ok", wallTimeMs: 6000, captcha: false,
	});
	assert.equal(entry.perEngine.bing?.aiSummary, "no");
	assert.equal(entry.perEngine.bing?.status, "degraded");
	assert.equal(entry.perEngine.bing?.resultCount, 1);
	assert.equal(entry.perEngine.duckduckgo?.aiSummary, null, "ohne Slot → null");
	assert.equal(entry.perEngine.duckduckgo?.ok, false, "0 Treffer → ok false");
	assert.equal(entry.wallTimeMs, 7000, "wallTimeMs aus der Response");
	assert.equal(entry.failed, undefined, "Erfolgspfad trägt kein failed");
});

test("Erfolg: Grundfelder + params (Defaults, timeRange nur wenn gesetzt)", async () => {
	await resetFile();
	await recordSearch(input({ response: response({ results: [res(1, "https://e.de/")] }) }));
	const [plain] = await readEntries();
	assert.ok(plain);
	assert.equal(plain.ts, "2026-11-15T10:00:00.000Z", "ts = Search-Start als ISO");
	assert.match(plain.id, /^[0-9a-f]{8}$/, "id = 8 Hex-Stellen");
	assert.equal(plain.source, "tool");
	assert.equal(plain.query, "bundesliga tabelle");
	assert.deepEqual(plain.params, {
		numResults: 5, engines: ["google"], ranking: "reference", stealth: "balanced",
	}, "Defaults; timeRange weggelassen wenn unset");
	assert.equal(plain.cacheHit, false);

	// Zweiter Lauf mit gesetzten Optionen (gleicher Monat → zweite Zeile).
	await recordSearch(input({
		options: { ranking: "consensus", stealth: "human", timeRange: "month" },
		source: "command",
		numResults: 12,
		engines: ["google", "duckduckgo"],
		response: response({ results: [res(1, "https://e.de/")] }),
	}));
	const entries = await readEntries();
	assert.equal(entries.length, 2);
	assert.deepEqual(entries[1]?.params, {
		numResults: 12, engines: ["google", "duckduckgo"],
		ranking: "consensus", timeRange: "month", stealth: "human",
	});
	assert.equal(entries[1]?.source, "command");
	assert.notEqual(entries[0]?.id, entries[1]?.id, "ids sind random");
});

test("Erfolg: captcha aus Status-Notes (Turnstile/Sorry/Anomaly)", async () => {
	await resetFile();
	const resp = response({
		results: [res(1, "https://e.de/")],
		engines: {
			google: section({ results: [res(1, "https://e.de/")], status: { level: "ok", notes: ["Turnstile wall (bing drift note)"] } }),
			bing: section({ results: [res(1, "https://e.de/")], status: { level: "ok", notes: ["serp sauber"] } }),
		},
	});
	await recordSearch(input({ response: resp, engines: ["google", "bing"] }));
	const [entry] = await readEntries();
	assert.ok(entry);
	assert.equal(entry.perEngine.google?.captcha, true);
	assert.equal(entry.perEngine.bing?.captcha, false);
});

test("Erfolg: phaseMs = Top-5 nach Dauer", async () => {
	await resetFile();
	const timings: PhaseTiming[] = [
		{ name: "connect", ms: 100 },
		{ name: "navigate", ms: 5000 },
		{ name: "serp-wait", ms: 3000 },
		{ name: "extract", ms: 2000 },
		{ name: "snapshot", ms: 1500 },
		{ name: "scroll", ms: 800 }, // raus (Rang 6)
		{ name: "warmup", ms: 400 }, // raus (Rang 7)
	];
	const resp = response({
		results: [res(1, "https://e.de/")],
		engines: { google: section({ results: [res(1, "https://e.de/")], phaseTimings: timings }) },
	});
	await recordSearch(input({ response: resp }));
	const [entry] = await readEntries();
	const phaseMs = entry?.perEngine.google?.phaseMs;
	assert.ok(phaseMs);
	assert.equal(Object.keys(phaseMs).length, 5);
	assert.deepEqual(phaseMs, {
		navigate: 5000, "serp-wait": 3000, extract: 2000, snapshot: 1500, scroll: 800,
	});
	assert.equal(Object.hasOwn(phaseMs, "warmup"), false, "Rang 7 fällt raus");
});

test("topResults: Cap 10, URL-lose Filter, Domain-Ableitung, foundIn nur wenn vorhanden", async () => {
	await resetFile();
	const urls = [
		"https://www.example.com/1", "https://en.wikipedia.org/wiki/2", "https://www.example.com/3",
		"https://kicker.de/4", "https://sport1.de/5", "https://orf.at/6", "https://orf.at/7",
		"https://tagesschau.de/8", "https://spox.com/9", "https://transfermarkt.de/10",
		"https://elefteen.de/11", "https://zwölf.de/12",
	];
	const results = urls.map((u, i) => res(i + 1, u, i < 3 ? (["google", "bing"] as EngineId[]) : undefined));
	results[2] = { ...results[2]!, url: "" }; // URL-lose Rettung → wird gefiltert
	results[3] = { ...results[3]!, url: "not-a-url" }; // unparsebar → Domain ""
	const resp = response({ results, ranking: "consensus" });
	await recordSearch(input({ response: resp }));
	const [entry] = await readEntries();
	assert.ok(entry);
	assert.equal(entry.topResults.length, 10, "Cap: 12 − 1 gefiltert = 11 → 10");
	assert.deepEqual(
		entry.topResults.map((r) => r.position),
		[1, 2, 4, 5, 6, 7, 8, 9, 10, 11],
		'Position 3 (url: "") fällt raus',
	);
	assert.equal(entry.topResults[0]?.domain, "www.example.com");
	assert.equal(entry.topResults[2]?.domain, "", "unparsebare URL → leere Domain (nicht gefiltert)");
	assert.deepEqual(entry.topResults[0]?.foundIn, ["google", "bing"]);
	assert.equal(entry.topResults[3]?.foundIn, undefined, "ohne foundIn wird's nicht geschrieben");
});

// ---------------------------------------------------------------------------
// Quality-Telemetry (R12): topicPages pro Engine + freshnessParsed
// ---------------------------------------------------------------------------

test("Erfolg: quality — topicPages pro Engine, freshnessParsed nur bei timeRange", async () => {
	await resetFile();
	// Google: 4 Treffer, 2 davon Thema-Seiten. Bing: 3 Treffer, alles
	// Thema-Seiten (VW-Abend-Form). DDG: 0 Treffer → kein topicPages-Eintrag.
	const googleResults = [
		res(1, "https://www.spiegel.de/thema/vw"),
		res(2, "https://www.handelsblatt.com/themen/vw"),
		res(3, "https://www.welt.de/wirtschaft/artikel-12345.html"),
		res(4, ""), // URL-lose Rettung → zählt in results, nie als Topic.
	];
	const bingResults = [
		resAgo(1, "https://example.com/vw", "Vor 5 Stunden"),
		resAgo(2, "https://example.com/volkswagen"), // Feld absent → zählt nicht
		resAgo(3, "https://example.com/thema/vw", ""), // blank → zählt nicht
	];
	const resp = response({
		results: googleResults,
		engines: {
			google: section({ results: googleResults }),
			bing: section({ results: bingResults }),
			duckduckgo: section({ results: [] }),
		},
	});
	// Lauf OHNE timeRange → kein freshnessParsed.
	await recordSearch(input({
		response: resp, engines: ["google", "bing", "duckduckgo"],
	}));
	// Lauf MIT timeRange (timeRange: "day") → freshnessParsed über ALLE
	// Engine-Resultate: 1 geparst von 7 → 1/7.
	await recordSearch(input({
		options: { timeRange: "day" },
		response: resp, engines: ["google", "bing", "duckduckgo"],
	}));

	const entries = await readEntries();
	assert.equal(entries.length, 2);
	const plain = entries[0];
	const fresh = entries[1];
	assert.ok(plain);
	assert.ok(fresh);
	assert.deepEqual(plain.quality?.topicPages, {
		google: { topic: 2, results: 4 },
		bing: { topic: 3, results: 3 },
	}, "DDG mit 0 Treffern trägt keinen Eintrag");
	assert.equal(plain.quality?.freshnessParsed, undefined, "ohne timeRange kein freshnessParsed");
	assert.ok(fresh.quality);
	assert.equal(fresh.quality.freshnessParsed, 1 / 7, "1/7 Treffer mit publishedAgo über alle Engines");
});

test("Erfolg: quality weggelassen ohne Ergebnis (0 Treffer / Cache-Hit)", async () => {
	await resetFile();
	// 0 Treffer überall → kein quality-Objekt (exakte Optional-Property).
	await recordSearch(input({
		options: { timeRange: "week" },
		response: response({
			results: [],
			engines: { google: section({ results: [] }), bing: section({ results: [] }) },
		}),
	}));
	// Cache-Hit mit Results → perEngine leer → auch quality leer.
	const cached = response({
		results: [res(1, "https://www.spiegel.de/thema/vw")],
		engines: { google: section({ results: [res(1, "https://www.spiegel.de/thema/vw")] }) },
	});
	await recordSearch(input({ response: cached, cacheHit: true }));

	const entries = await readEntries();
	assert.equal(entries.length, 2);
	assert.equal(entries[0]?.quality, undefined, "0-Treffer-Lauf → kein quality-Feld");
	assert.equal(Object.hasOwn(entries[0] ?? {}, "quality"), false);
	assert.equal(entries[1]?.quality, undefined, "Cache-Hit: quality wie perEngine leer");
	assert.equal(entries[1]?.cacheHit, true);
});

// ---------------------------------------------------------------------------
// Cache-hit + error path
// ---------------------------------------------------------------------------

test("Cache-Hit: cacheHit true, perEngine leer, topResults trotzdem aus Cache", async () => {
	await resetFile();
	const resp = response({
		results: [res(1, "https://www.example.com/a"), res(2, "https://b.org/b")],
		engines: { google: section({ results: [res(1, "https://www.example.com/a")] }) },
		wallTimeMs: 12,
	});
	await recordSearch(input({ response: resp, cacheHit: true, source: "command" }));
	const [entry] = await readEntries();
	assert.ok(entry);
	assert.equal(entry.cacheHit, true);
	assert.deepEqual(entry.perEngine, {}, "Hotpath: keine perEngine-Detail");
	assert.equal(entry.topResults.length, 2, "topResults trotzdem aus der Cache-Response");
	assert.equal(entry.source, "command");
	assert.equal(entry.wallTimeMs, 12);
});

test("Fehlerpfad: failed + Status error + captcha aus dem Error-Text", async () => {
	await resetFile();
	// Google lieferte eine Sektion; DDG warf (Captcha-/Wall-Fehler), bevor
	// eine Sektion existierte → failedEngine-Eintrag aus dem Error gebaut.
	class CaptchaError extends Error {
		override name = "CaptchaError";
	}
	const resp: Partial<Record<EngineId, EngineSearchSection>> = {
		google: section({ results: [res(1, "https://e.de/")] }),
	};
	await recordSearch(input({
		failure: {
			error: new CaptchaError("anomaly challenge on /sorry"),
			sections: resp,
			failedEngine: "duckduckgo",
		},
	}));
	const [entry] = await readEntries();
	assert.ok(entry);
	assert.equal(entry.failed, true);
	assert.equal(entry.topResults.length, 0, "keine Response → keine topResults");
	assert.equal(entry.perEngine.google?.status, "ok", "bekannte Sektion bleibt erhalten");
	assert.deepEqual(entry.perEngine.duckduckgo, {
		ran: true, ok: false, resultCount: 0, aiSummary: null,
		status: "error", wallTimeMs: 0, captcha: true,
	}, "DDG ohne AI-Slot → aiSummary null; CaptchaError → captcha");
	assert.ok(entry.wallTimeMs >= 0, "wallTimeMs = jetzt − Start");

	// Failed reference engine OHNE Sektion (Google wirft vor Section-Bau).
	await recordSearch(input({
		failure: { error: new Error("navigation failed"), sections: {}, failedEngine: "google" },
	}));
	const entries = await readEntries();
	const second = entries[1];
	assert.ok(second);
	assert.equal(second.perEngine.google?.aiSummary, "no", "Google wirft → Slot existiert, aber leer");
	assert.equal(second.perEngine.google?.captcha, false);
	assert.equal(second.perEngine.google?.status, "error");
});

// ---------------------------------------------------------------------------
// JSONL write: Monatsdatei, Append, Fehler-Swallowing
// ---------------------------------------------------------------------------

test("JSONL: Monatsdatei stats-YYYY-MM.jsonl, Append zweizeilig", async () => {
	// (Der Fehlerpfad-Test hat die Datei geleert; hier appenden zwei Läufe.)
	await resetFile();
	await recordSearch(input({ response: response({ results: [res(1, "https://e.de/")] }) }));
	await recordSearch(input({ query: "zweite suche", response: response({ results: [res(1, "https://e.de/")] }) }));
	const file = statsFileFor("2026-11-15T10:00:00.000Z");
	assert.equal(path.basename(file), "stats-2026-11.jsonl");
	assert.equal(path.dirname(file), STATS_DIR);

	const text = await fs.readFile(file, "utf8");
	assert.equal(text.endsWith("\n"), true, "jede Zeile newline-terminiert");
	const lines = text.split("\n").filter((l) => l !== "");
	// Der vorherige Test hat die Datei geleert; hier appenden zwei Läufe.
	assert.equal(lines.length, 2, "jeder Aufruf appended genau EINE Zeile");
	for (const line of lines) {
		const parsed = JSON.parse(line) as SearchStatsEntry;
		assert.equal(typeof parsed.ts, "string");
	}

	// Monatsrotation: ein Dezember-Start landet in stats-2026-12.jsonl.
	const decFile = statsFileFor("2026-12-01T00:00:00.000Z");
	assert.equal(path.basename(decFile), "stats-2026-12.jsonl");
	await recordSearch(input({
		startedAtMs: Date.parse("2026-12-01T00:00:00.000Z"),
		response: response({ results: [res(1, "https://e.de/")] }),
	}));
	const dec = await fs.readFile(decFile, "utf8");
	assert.equal(dec.split("\n").filter((l) => l !== "").length, 1);
});

test("Schreibfehler: unbeschreibbares STATS_DIR + kaputte Sektion → kein Throw", async () => {
	// Eigene Modul-Instanz + eigenes Temp-Home (STATS_DIR bindet beim Load).
	const home2 = await fs.mkdtemp(path.join(os.tmpdir(), "pi-search-stats-fail-"));
	const savedHome = process.env.GOOGLESEARCH_HOME;
	process.env.GOOGLESEARCH_HOME = home2;
	try {
		// Query ⇒ frische Modulinstanz ⇒ STATS_DIR unter home2.
		const mod = (await import(`../src/stats.js?reload=${Date.now()}`)) as typeof stats;
		const dir = path.join(home2, ".cache", "stats");
		await fs.mkdir(path.dirname(dir), { recursive: true });
		await fs.writeFile(dir, "ich bin eine Datei, kein Verzeichnis");

		// 1) Append schlägt fehl (ENOTDIR/EEXIST) → searchLog, kein Throw.
		await mod.recordSearch(input({ response: response({ results: [res(1, "https://e.de/")] }) }));

		// 2) Entry-Build wirft (null-Sektion statt Section) → kein Throw.
		await mod.recordSearch(input({
			failure: {
				error: new Error("x"),
				sections: { google: null as unknown as EngineSearchSection },
			},
		}));

		// Telemetrie darf die Suche nicht drehen: kein File, aber auch kein Throw.
		const st = await fs.stat(dir);
		assert.equal(st.isFile(), true);
	} finally {
		process.env.GOOGLESEARCH_HOME = savedHome;
		await fs.rm(home2, { recursive: true, force: true });
	}
});