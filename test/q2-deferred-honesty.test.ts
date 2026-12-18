/**
 * Q2-Tests (plan-search-quality.md, Schritt „Deferred-Honesty +
 * Goto-Parität"):
 *  - Status-Semantik: reine Deferred-Notes („X /goto-Token(s) deferred
 *    (Hintergrund-Job)“) sind Info-Notes → Level bleibt/wird "ok";
 *    `degraded` nur bei mind. einer echten Teilausfall-Note (canary
 *    drift, 0 Treffer, Parse-Fehler, Engine-Ausfall, …). Unit (Regex/
 *    classifyStatus) + Integration über orchestrateEngines (Stub-
 *    Runner, kein Browser, kein Netz). Die Semantik lebt in src/status.ts
 *    (SSOT); engines.ts re-exportiert classifyStatus/GOTO_DEFERRED_NOTE_RE
 *    weiter, die Response-Form heißt classifyStatusResponse (status.ts).
 *  - Phase-1-Scope: phase1CandidateHrefs() = erste numResults unique
 *    Hrefs (Dedupe, Slice); Konstanten MAX_PARALLEL 6 /
 *    GOTO_PHASE1_CAP_MS 5_000; mapLimit-Verhalten (Reihenfolge +
 *    Parallelitäts-Cap).
 *  - Cache-Hit-Honesty: smoothStatus()/smoothEngines() (SSOT src/status.ts;
 *    im Test als smoothCacheHitStatus/smoothCacheHitEngines aliasiert)
 *    glätten deferred-only-„degraded" → "ok" (Notes bleiben), und
 *    upgradeSnapshot() setzt den Level nach erfolgreichem Upgrade auf
 *    "ok" (Temp-Datei, wie persist-upgrade.test.ts).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	GOTO_DEFERRED_NOTE_RE,
	classifyStatus as classifyStatusLevel,
	orchestrateEngines,
	type EngineRunOutcome,
} from "../src/engines.js";
import { upgradeSnapshot } from "../src/persist.js";
import {
	MAX_PARALLEL, mapLimit,
} from "../src/resolveGoto.js";
import {
	GOTO_PHASE1_CAP_MS,
	phase1CandidateHrefs,
} from "../src/goto.js";
import {
	classifyStatusResponse,
	smoothStatus as smoothCacheHitStatus,
	smoothEngines as smoothCacheHitEngines,
} from "../src/status.js";
import type {
	EngineSearchSection, SearchResponse, SearchResult,
} from "../src/types.js";

// ---------------------------------------------------------------------------
// Status-Semantik — Regex + Klassifikation (rein)
// ---------------------------------------------------------------------------

const DEFERRED_PLURAL = "4 /goto-Token deferred (Hintergrund-Job)";
const DEFERRED_SINGULAR = "1 /goto-Token deferred (Hintergrund-Job)";
const DRIFT_NOTE = "Selector-Drift: keine yuRUbf/UWckNb-Anker mehr (Pass-2-Fallback aktiv) – Parser-Selectoren prüfen!";
const UNRESOLVED_NOTE = "2 /goto-URL(s) nicht auflösbar (cite-Fallback)";
const ZERO_HITS_NOTE = "0 Treffer extrahiert trotz vorhandenem SERP (DOM-Struktur geändert?)";
const DEADLINE_NOTE = "Deadline erreicht: goto-phase1 abgeschnitten";
const DROPPED_NOTE = "1 Treffer ohne auflösbare URL verworfen";

test("Q2: Deferred-Info-Note-Muster matcht genau die deferred-Notes", () => {
	assert.ok(GOTO_DEFERRED_NOTE_RE.test(DEFERRED_PLURAL), "Plural-Mustermann");
	assert.ok(GOTO_DEFERRED_NOTE_RE.test(DEFERRED_SINGULAR), "Singular-Mustermann");
	// Echte Teilausfall-Notes dürfen NICHT ins deferred-Muster rutschen.
	assert.ok(!GOTO_DEFERRED_NOTE_RE.test(UNRESOLVED_NOTE));
	assert.ok(!GOTO_DEFERRED_NOTE_RE.test(DRIFT_NOTE));
	assert.ok(!GOTO_DEFERRED_NOTE_RE.test(ZERO_HITS_NOTE));
	assert.ok(!GOTO_DEFERRED_NOTE_RE.test(DEADLINE_NOTE));
	assert.ok(!GOTO_DEFERRED_NOTE_RE.test(DROPPED_NOTE));
	// Präfix-Suffix-Trickserei zählt nicht (verankerte Regex).
	assert.ok(!GOTO_DEFERRED_NOTE_RE.test(`Hinweis: ${DEFERRED_PLURAL}`));
	assert.ok(!GOTO_DEFERRED_NOTE_RE.test(`${DEFERRED_PLURAL} (ungefähr)`));
});

test("Q2-Status-Semantik: deferred-only → ok; + echter Ausfall → degraded", () => {
	// Vorher: notes.length > 0 → degraded. Nachher: nur echte Notes.
	assert.equal(classifyStatusLevel([]), "ok", "leere Notes → ok");
	assert.equal(classifyStatusLevel([DEFERRED_PLURAL]), "ok", "deferred-only → ok");
	assert.equal(classifyStatusLevel([DEFERRED_SINGULAR]), "ok", "Singular → ok");
	assert.equal(
		classifyStatusLevel([DEFERRED_PLURAL, DEFERRED_SINGULAR]),
		"ok",
		"mehrere deferred-Notes → ok",
	);
	// Zugleich echte Teilausfall-Note → degraded.
	assert.equal(
		classifyStatusLevel([DEFERRED_PLURAL, DRIFT_NOTE]),
		"degraded",
		"deferred + drift → degraded",
	);
	assert.equal(
		classifyStatusLevel([DRIFT_NOTE, DEFERRED_PLURAL]),
		"degraded",
		"Reihenfolge egal",
	);
	assert.equal(classifyStatusLevel([UNRESOLVED_NOTE]), "degraded");
	assert.equal(classifyStatusLevel([ZERO_HITS_NOTE]), "degraded");
	assert.equal(classifyStatusLevel([DEADLINE_NOTE]), "degraded");
	assert.equal(classifyStatusLevel([DROPPED_NOTE]), "degraded");
});

test("Q2: classifyStatusResponse liefert Response-Form {level, notes} (Kopie)", () => {
	const notes = [DEFERRED_PLURAL];
	const out = classifyStatusResponse(notes);
	assert.deepEqual(out, { level: "ok", notes: [DEFERRED_PLURAL] });
	assert.notEqual(out.notes, notes, "Notes-Array wird kopiert");
	assert.equal(classifyStatusResponse([DEFERRED_PLURAL, DRIFT_NOTE]).level, "degraded");
	assert.equal(classifyStatusResponse([]).level, "ok");
});

// ---------------------------------------------------------------------------
// Status-Semantik — Integration über orchestrateEngines (Stub-Runner)
// ---------------------------------------------------------------------------

function result(title: string, url: string): SearchResult {
	return { position: 1, title, url, snippet: `${title}-Snippet` };
}

function googleOutcome(overrides: Partial<EngineRunOutcome> = {}): EngineRunOutcome {
	return {
		results: [result("Google-Treffer", "https://google.example/1")],
		aiSummary: "Die KI-Zusammenfassung.",
		notes: [],
		phaseTimings: [{ name: "navigate", ms: 10 }],
		wallTimeMs: 100,
		...overrides,
	};
}

function ddgOutcome(overrides: Partial<EngineRunOutcome> = {}): EngineRunOutcome {
	return {
		results: [result("DDG-Treffer", "https://ddg.example/1")],
		notes: [],
		phaseTimings: [{ name: "ddg-navigate", ms: 7 }],
		wallTimeMs: 80,
		...overrides,
	};
}

test("orchestrateEngines: deferred-only-Notes → Level \"ok\", Notes bleiben", async () => {
	const { sections } = await orchestrateEngines(["google", "duckduckgo"], {
		google: () => Promise.resolve(googleOutcome({ notes: [DEFERRED_PLURAL] })),
		duckduckgo: () => Promise.resolve(ddgOutcome({ notes: [DEFERRED_SINGULAR] })),
	});
	const google = sections.google!;
	assert.equal(google.status.level, "ok", "deferred-only degradiert nicht mehr");
	assert.deepEqual(google.status.notes, [DEFERRED_PLURAL], "Info-Note bleibt sichtbar");
	assert.equal(sections.duckduckgo?.status.level, "ok");
});

test("orchestrateEngines: drift + deferred → degraded (echter Teilausfall)", async () => {
	const { sections } = await orchestrateEngines(["google"], {
		google: () => Promise.resolve(
			googleOutcome({ notes: [DEFERRED_PLURAL, DRIFT_NOTE] }),
		),
	});
	const google = sections.google!;
	assert.equal(google.status.level, "degraded");
	assert.equal(google.status.notes.length, 2, "beide Notes bleiben");
	assert.ok(google.status.notes.includes(DEFERRED_PLURAL));
	assert.ok(google.status.notes.includes(DRIFT_NOTE));
});

test("orchestrateEngines: Engine-Ausfall + deferred-only-Notes → degraded", async () => {
	// Google hat nur deferred-Notes; DDG fällt aus → die Ausfall-Note
	// an der Referenz-Sektion macht den Level zurück auf degraded.
	const { sections, reference } = await orchestrateEngines(["google", "duckduckgo"], {
		google: () => Promise.resolve(googleOutcome({ notes: [DEFERRED_PLURAL] })),
		duckduckgo: () => Promise.reject(new Error("Anomaly-Challenge (HTTP 202)")),
	});
	assert.equal(reference, "google");
	const google = sections.google!;
	assert.equal(google.status.level, "degraded", "Ausfall-Note + deferred → degraded");
	assert.ok(google.status.notes.includes(DEFERRED_PLURAL), "deferred-Note bleibt");
	assert.ok(google.status.notes.some((n) => n.startsWith("duckduckgo:")));
});

// ---------------------------------------------------------------------------
// Phase-1-Scope + Konstanten
// ---------------------------------------------------------------------------

test("phase1CandidateHrefs: erste numResults unique Hrefs, Dedupe + Slice", () => {
	const hrefs = ["/goto/a", "/goto/b", "/goto/a", "/goto/c", "/goto/d"];
	// SERP-Reihenfolge erhalten, Duplikate raus, Slice auf numResults.
	assert.deepEqual(phase1CandidateHrefs(hrefs, 2), ["/goto/a", "/goto/b"]);
	assert.deepEqual(phase1CandidateHrefs(hrefs, 4), ["/goto/a", "/goto/b", "/goto/c", "/goto/d"]);
	// numResults ≥ unique-Anzahl → alles.
	assert.deepEqual(phase1CandidateHrefs(hrefs, 10), ["/goto/a", "/goto/b", "/goto/c", "/goto/d"]);
	// Randfälle.
	assert.deepEqual(phase1CandidateHrefs(hrefs, 0), []);
	assert.deepEqual(phase1CandidateHrefs([], 5), []);
	// Eingabe bleibt unangetastet (Kopie).
	assert.equal(hrefs.length, 5);
});

test("Q2-Konstanten: MAX_PARALLEL 6, GOTO_PHASE1_CAP_MS 5_000", () => {
	assert.equal(MAX_PARALLEL, 6, "Q2: Phase-1/Deferred-Parallelität 4→6");
	assert.equal(GOTO_PHASE1_CAP_MS, 5_000, "Q2: Phase-1-Cap 3_000→5_000");
});

test("mapLimit: Ergebnis-Reihenfolge wie Eingabe, Parallelität ≤ Limit", async () => {
	const items = Array.from({ length: 10 }, (_, i) => i);
	let running = 0;
	let maxRunning = 0;
	const out = await mapLimit(items, 3, async (item) => {
		running++;
		maxRunning = Math.max(maxRunning, running);
		await new Promise((resolve) => setTimeout(resolve, 5));
		running--;
		return item * 2;
	});
	assert.deepEqual(out, items.map((i) => i * 2), "Reihenfolge = Eingabereihenfolge");
	assert.ok(maxRunning <= 3, `Parallelität respected: max ${maxRunning} ≤ 3`);
	assert.ok(maxRunning > 1, "echte Parallelität (nicht versehentlich sequentiell)");
	// Limit > Items → nichts kippt.
	assert.deepEqual(
		await mapLimit([1, 2], 6, async (x) => {
			await Promise.resolve();
			return x + 1;
		}),
		[2, 3],
	);
	// Leer → leer.
	assert.deepEqual(
		await mapLimit<number, number>([], 4, async (x) => {
			await Promise.resolve();
			return x;
		}),
		[],
	);
});

// ---------------------------------------------------------------------------
// Cache-Hit-Honesty (Glättung im Response-Mapping)
// ---------------------------------------------------------------------------

test("smoothCacheHitStatus: deferred-only degraded → ok; echte Notes bleiben", () => {
	// Alter Snapshot ohne status → undefined (Consumer wie bisher).
	assert.equal(smoothCacheHitStatus(undefined), undefined);
	// ok bleibt ok.
	assert.deepEqual(
		smoothCacheHitStatus({ level: "ok", notes: [] }),
		{ level: "ok", notes: [] },
	);
	// degraded + deferred-only → geglättet, Notes bleiben als Info.
	assert.deepEqual(
		smoothCacheHitStatus({ level: "degraded", notes: [DEFERRED_PLURAL] }),
		{ level: "ok", notes: [DEFERRED_PLURAL] },
	);
	// degraded + echter Teilausfall → bleibt degraded.
	const smoothed = smoothCacheHitStatus({
		level: "degraded",
		notes: [DEFERRED_PLURAL, UNRESOLVED_NOTE],
	});
	assert.equal(smoothed?.level, "degraded");
	assert.equal(smoothed?.notes.length, 2);
	// Notes-Array wird kopiert.
	const src = { level: "degraded" as const, notes: [DEFERRED_PLURAL] };
	const out = smoothCacheHitStatus(src);
	assert.notEqual(out?.notes, src.notes);
});

test("smoothCacheHitEngines: Sektions-Status werden mitgeglättet", () => {
	assert.equal(smoothCacheHitEngines(undefined), undefined);

	const section = (status: EngineSearchSection["status"]): EngineSearchSection => ({
		status,
		results: [result("X", "https://x.example/1")],
		phaseTimings: [{ name: "navigate", ms: 1 }],
		wallTimeMs: 10,
	});
	const engines = smoothCacheHitEngines({
		google: section({ level: "degraded", notes: [DEFERRED_PLURAL] }),
		duckduckgo: section({ level: "degraded", notes: [DRIFT_NOTE] }),
	});
	assert.equal(engines?.google?.status.level, "ok", "deferred-only-Sektion geglättet");
	assert.deepEqual(engines?.google?.status.notes, [DEFERRED_PLURAL], "Info-Note bleibt");
	assert.equal(engines?.duckduckgo?.status.level, "degraded", "echte Note bleibt");
	// Übrige Felder unangetastet.
	assert.equal(engines?.google?.results.length, 1);
	assert.equal(engines?.google?.wallTimeMs, 10);
});

test("upgradeSnapshot: deferred-only-Snapshot → Level \"ok\" (Cache-Hit-Honesty)", async () => {
	// Snapshot mit reiner deferred-Note, alle Tokens im Hintergrund
	// aufgelöst → nach Upgrade: Note raus (deferred-Note matcht
	// GOTO_NOTE_RE), Level "ok" — der nächste Cache-Hit liefert ok.
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "q2-honesty-"));
	const jsonPath = path.join(dir, "snapshot.json");
	const response: SearchResponse = {
		query: "q2 deferred honesty",
		results: [
			{
				position: 1,
				title: "A",
				url: "https://x.example/a",
				snippet: "…",
				resolvedVia: "goto",
				gotoHref: "/goto/1",
			},
		],
		aiSummary: null,
		searchedAt: new Date().toISOString(),
		source: "google",
		status: { level: "degraded", notes: [DEFERRED_PLURAL] },
	};
	await fs.writeFile(jsonPath, JSON.stringify(response, null, 2), "utf8");

	const out = await upgradeSnapshot(jsonPath, { "/goto/1": "https://ziel.example/1" });
	assert.equal(out?.upgraded, 1);
	const upgraded = JSON.parse(await fs.readFile(jsonPath, "utf8")) as SearchResponse;
	assert.equal(upgraded.status?.level, "ok", "deferred-only → ok");
	assert.deepEqual(upgraded.status?.notes, []);

	// Gegenprobe: echte Note bleibt übrig → bleibt degraded.
	const dir2 = await fs.mkdtemp(path.join(os.tmpdir(), "q2-honesty2-"));
	const jsonPath2 = path.join(dir2, "snapshot.json");
	const response2: SearchResponse = {
		...response,
		status: { level: "degraded", notes: [DEFERRED_PLURAL, DROPPED_NOTE] },
	};
	await fs.writeFile(jsonPath2, JSON.stringify(response2, null, 2), "utf8");
	await upgradeSnapshot(jsonPath2, { "/goto/1": "https://ziel.example/1" });
	const upgraded2 = JSON.parse(await fs.readFile(jsonPath2, "utf8")) as SearchResponse;
	assert.equal(upgraded2.status?.level, "degraded", "echte Note → bleibt degraded");
	assert.deepEqual(upgraded2.status?.notes, [DROPPED_NOTE]);

	await fs.rm(dir, { recursive: true, force: true });
	await fs.rm(dir2, { recursive: true, force: true });
});