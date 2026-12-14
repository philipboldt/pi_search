/**
 * Engine-Orchestrierungs-Tests (Schritt D2, plan-ddg-parallel.md):
 *  - parseEngines(): engines-Option-Parsing (Default, Duplikate,
 *    Unbekanntes, leer nach Filter → Fallback + Note),
 *  - orchestrateEngines(): Sektions-Merging + Referenz-Zuordnung +
 *    Graceful Degrade — mit STUB-Runnern (kein Browser, kein Netz),
 *  - Cache-Roundtrip: die engines-Sektion überlebt saveSnapshot →
 *    loadCachedResponse; alte Snapshots ohne engines laden weiter
 *    (persist-Test-Stil: echte .cache/google- Ablage, Slug danach
 *    wieder weggeräumt).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
	parseEngines, orchestrateEngines, type EngineRunOutcome,
} from "../src/engines.js";
import { saveSnapshot, latestResponseJson, loadCachedResponse } from "../src/persist.js";
import type { EngineId, EngineSearchSection, SearchResponse, SearchResult } from "../src/types.js";

// ---------------------------------------------------------------------------
// Stub-Bausteine
// ---------------------------------------------------------------------------

function result(title: string, url: string): SearchResult {
	return { position: 1, title, url, snippet: `${title}-Snippet` };
}

/** Google-Stub-Outcome: Treffer + AI-Zusammenfassung + Google-Phasen. */
function googleOutcome(overrides: Partial<EngineRunOutcome> = {}): EngineRunOutcome {
	return {
		results: [result("Google-Treffer", "https://google.example/1")],
		aiSummary: "Die KI-Zusammenfassung.",
		notes: [],
		phaseTimings: [{ name: "navigate", ms: 10 }, { name: "extract", ms: 5 }],
		wallTimeMs: 100,
		...overrides,
	};
}

/** DDG-Stub-Outcome: Treffer, OHNE aiSummary-Feld, ddg-*-Phasen. */
function ddgOutcome(overrides: Partial<EngineRunOutcome> = {}): EngineRunOutcome {
	return {
		results: [result("DDG-Treffer", "https://ddg.example/1")],
		notes: [],
		phaseTimings: [{ name: "ddg-navigate", ms: 7 }, { name: "ddg-extract", ms: 3 }],
		wallTimeMs: 80,
		...overrides,
	};
}

// ---------------------------------------------------------------------------
// parseEngines
// ---------------------------------------------------------------------------

test("parseEngines: Default/fehlt/leer → [\"google\"] ohne Note", () => {
	for (const input of [undefined, []]) {
		const parsed = parseEngines(input);
		assert.deepEqual(parsed.engines, ["google"]);
		assert.equal(parsed.fallbackNote, undefined);
	}
});

test("parseEngines: Duplikate und unbekannte Werte werden gefiltert", () => {
	const parsed = parseEngines([
		"google", "google",
		"duckduckgo",
		"bing" as EngineId, // Unbekanntes → raus
		"duckduckgo", // Duplikat → raus
	]);
	assert.deepEqual(parsed.engines, ["google", "duckduckgo"]);
	assert.equal(parsed.fallbackNote, undefined, "Filter ohne Leerlauf → keine Note");

	// DDG allein bleibt DDG allein (Reihenfolge: erstes Vorkommen).
	assert.deepEqual(parseEngines(["duckduckgo"]).engines, ["duckduckgo"]);
	assert.deepEqual(parseEngines(["duckduckgo", "google"]).engines, ["duckduckgo", "google"]);
});

test("parseEngines: leer nach Filter → Fallback [\"google\"] + Note", () => {
	const parsed = parseEngines(["bing" as EngineId, "yahoo" as EngineId]);
	assert.deepEqual(parsed.engines, ["google"]);
	assert.ok(parsed.fallbackNote !== undefined, "Fallback muss notiert sein");
	assert.match(parsed.fallbackNote, /google/);
});

// ---------------------------------------------------------------------------
// orchestrateEngines — Sektions-Merging + Zuordnung
// ---------------------------------------------------------------------------

test("orchestrateEngines: beide Engines → top-level = Google, engines-Record vollständig", async () => {
	const { sections, reference } = await orchestrateEngines(
		["google", "duckduckgo"],
		{
			google: () => Promise.resolve(googleOutcome()),
			duckduckgo: () => Promise.resolve(ddgOutcome()),
		},
	);

	assert.equal(reference, "google");
	const google = sections.google;
	const ddg = sections.duckduckgo;
	assert.ok(google && ddg, "beide Sektionen müssen stehen");

	// Google-Sektion: aiSummary present (string), Google-Phasen, ok-Status.
	assert.equal(google.aiSummary, "Die KI-Zusammenfassung.");
	assert.deepEqual(google.results, [result("Google-Treffer", "https://google.example/1")]);
	assert.deepEqual(google.phaseTimings.map((t) => t.name), ["navigate", "extract"]);
	assert.equal(google.status.level, "ok");
	assert.deepEqual(google.status.notes, []);
	assert.equal(google.wallTimeMs, 100);

	// DDG-Sektion: aiSummary-Feld WEGBAR (nicht null-Platzhalter), ddg-*-Phasen.
	assert.ok(!("aiSummary" in ddg), "DDG-Sektion darf kein aiSummary-Feld haben");
	assert.deepEqual(ddg.results, [result("DDG-Treffer", "https://ddg.example/1")]);
	assert.deepEqual(ddg.phaseTimings.map((t) => t.name), ["ddg-navigate", "ddg-extract"]);
	assert.equal(ddg.status.level, "ok");
	assert.equal(ddg.wallTimeMs, 80);

	// Record-Umfang: genau die beiden konfigurierten Engines.
	assert.deepEqual(Object.keys(sections).sort(), ["duckduckgo", "google"]);
});

test("orchestrateEngines: google-only → engines.google-Sektion wird trotzdem gesetzt", async () => {
	const { sections, reference } = await orchestrateEngines(["google"], {
		google: () => Promise.resolve(googleOutcome()),
	});
	assert.equal(reference, "google");
	assert.ok(sections.google, "Konsistenz: google-only setzt die google-Sektion");
	assert.equal(sections.duckduckgo, undefined);
	assert.equal(sections.google?.aiSummary, "Die KI-Zusammenfassung.");
});

test("orchestrateEngines: ddg-only → Referenz duckduckgo, aiSummary fehlt in der Sektion", async () => {
	const { sections, reference } = await orchestrateEngines(["duckduckgo"], {
		duckduckgo: () => Promise.resolve(ddgOutcome()),
	});
	assert.equal(reference, "duckduckgo");
	assert.ok(sections.duckduckgo);
	assert.equal(sections.google, undefined, "nicht gefahrene Engine → keine Sektion");
	const ddgSection = sections.duckduckgo;
	assert.ok(ddgSection, "ddg-Sektion muss stehen");
	assert.ok(!("aiSummary" in ddgSection));
	// Top-Level-Zuordnung (wie in search.ts): DDG füllt results/aiSummary(null).
	const ref = ddgSection;
	assert.deepEqual(ref.results, [result("DDG-Treffer", "https://ddg.example/1")]);
	assert.equal(ref.aiSummary ?? null, null);
});

// ---------------------------------------------------------------------------
// orchestrateEngines — Degraded / Ausfall
// ---------------------------------------------------------------------------

test("orchestrateEngines: DDG-Ausfall → Google-Sektion steht allein + Status-Note", async () => {
	const { sections, reference } = await orchestrateEngines(
		["google", "duckduckgo"],
		{
			google: () => Promise.resolve(googleOutcome()),
			duckduckgo: () => Promise.reject(new Error("Anomaly-Challenge (HTTP 202)")),
		},
	);

	assert.equal(reference, "google");
	assert.equal(sections.duckduckgo, undefined, "gefallene Engine → keine Sektion");
	const google = sections.google!;
	// Google läuft weiter; Note an der Google-Sektion, Level degraded.
	assert.equal(google.status.level, "degraded");
	assert.ok(
		google.status.notes.some((n) => n.startsWith("duckduckgo:") && /Anomaly-Challenge/.test(n)),
		`Status-Note fehlt: ${JSON.stringify(google.status.notes)}`,
	);
	// Übrige Google-Daten unangetastet.
	assert.equal(google.aiSummary, "Die KI-Zusammenfassung.");
	assert.equal(google.results.length, 1);
});

test("orchestrateEngines: Google-Ausfall bei google+ddg wirft (Referenz-Engine)", async () => {
	let ddgRan = false;
	await assert.rejects(
		orchestrateEngines(["google", "duckduckgo"], {
			google: () =>
				Promise.reject(new Error("Keine Suchtreffer gefunden (DOM-Struktur geändert?).")),
			duckduckgo: () => {
				ddgRan = true;
				return Promise.resolve(ddgOutcome());
			},
		}),
		/DOM-Struktur geändert/,
	);
	assert.ok(ddgRan, "DDG-Lauf läuft parallel mit (allSettled) — wirft erst beim Mergen");
});

test("orchestrateEngines: DDG-Ausfall bei ddg-only wirft (DDG ist die Referenz)", async () => {
	await assert.rejects(
		orchestrateEngines(["duckduckgo"], {
			duckduckgo: () => Promise.reject(new Error("Abgebrochen (Signal).")),
		}),
		/Abgebrochen/,
	);
});

// ---------------------------------------------------------------------------
// Cache-Roundtrip mit engines-Sektion (persist-Test-Stil)
// ---------------------------------------------------------------------------

/** Test-Sektion für den Cache-Roundtrip. */
function testSection(overrides: Partial<EngineSearchSection> & { results: SearchResult[] }): EngineSearchSection {
	return {
		status: { level: "ok", notes: [] },
		phaseTimings: [{ name: "ddg-navigate", ms: 7 }],
		wallTimeMs: 80,
		...overrides,
	};
}

test("Cache-Roundtrip: engines-Sektion überlebt saveSnapshot → loadCachedResponse", async (t) => {
	const query = `__test engines roundtrip ${Date.now()}`;
	t.after(async () => {
		const jsonPath = await latestResponseJson(query);
		if (jsonPath) await fs.rm(path.dirname(jsonPath), { recursive: true, force: true });
	});

	const response: SearchResponse = {
		query,
		results: [result("Google-Treffer", "https://google.example/1")],
		aiSummary: "Die KI-Zusammenfassung.",
		searchedAt: new Date().toISOString(),
		source: "google",
		status: { level: "ok", notes: [] },
		engines: {
			google: testSection({
				results: [result("Google-Treffer", "https://google.example/1")],
				aiSummary: "Die KI-Zusammenfassung.",
				phaseTimings: [{ name: "navigate", ms: 10 }],
				wallTimeMs: 100,
			}),
			duckduckgo: testSection({
				results: [result("DDG-Treffer", "https://ddg.example/1")],
			}),
		},
	};

	const saved = await saveSnapshot(query, "<html>serp</html>", response);
	assert.ok(saved, "Snapshot muss speichern");

	const loaded = await loadCachedResponse(query, 60_000);
	assert.ok(loaded, "Cache-Treffer erwartet");
	assert.deepEqual(loaded.engines, response.engines);
	assert.equal(loaded.engines?.google?.aiSummary, "Die KI-Zusammenfassung.");
	// DDG-Sektion: aiSummary-Feld bleibt nach JSON-Roundtrip weg.
	assert.ok(loaded.engines && !("aiSummary" in loaded.engines.duckduckgo!));
});

test("Cache-Roundtrip: alter Snapshot ohne engines lädt weiter (additiv)", async (t) => {
	const query = `__test engines alt ${Date.now()}`;
	t.after(async () => {
		const jsonPath = await latestResponseJson(query);
		if (jsonPath) await fs.rm(path.dirname(jsonPath), { recursive: true, force: true });
	});

	const response: SearchResponse = {
		query,
		results: [result("Alt-Treffer", "https://alt.example/1")],
		aiSummary: null,
		searchedAt: new Date().toISOString(),
		source: "google",
		// Bewusst OHNE engines (D1-Schema).
	};
	const saved = await saveSnapshot(query, "<html>alt</html>", response);
	assert.ok(saved);

	const loaded = await loadCachedResponse(query, 60_000);
	assert.ok(loaded, "Alter Snapshot muss laden");
	assert.equal(loaded.engines, undefined, "Feld fehlt → Consumer wie bisher");
	assert.deepEqual(loaded.results, response.results);
});
