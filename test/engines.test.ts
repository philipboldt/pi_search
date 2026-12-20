/**
 * Engine-Orchestrierungs-Tests (Schritt D2, plan-ddg-parallel.md; Bing
 * verdrahtet: plan-bing-ddg-ai.md, A1):
 *  - parseEngines(): engines-Option-Parsing (Default, Duplikate,
 *    Unbekanntes, bing gültig, leer nach Filter → Fallback + Note),
 *  - referenceEngine(): Referenz-Regel (google wenn konfiguriert, sonst
 *    erstes Element) — alle Kombinationen,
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
	parseEngines, orchestrateEngines, referenceEngine,
	type EngineRunOutcome,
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

/**
 * Bing-Stub-Outcome: Treffer, OHNE aiSummary-Feld (Bing liefert den
 * Slot vorerst nicht), bing-*-Phasen (Spiegel des ddgOutcome-Musters).
 */
function bingOutcome(overrides: Partial<EngineRunOutcome> = {}): EngineRunOutcome {
	return {
		results: [result("Bing-Treffer", "https://bing.example/1")],
		notes: [],
		phaseTimings: [{ name: "bing-navigate", ms: 9 }, { name: "bing-extract", ms: 4 }],
		wallTimeMs: 90,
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
		"yahoo" as EngineId, // Unbekanntes → raus
		"duckduckgo", // Duplikat → raus
	]);
	assert.deepEqual(parsed.engines, ["google", "duckduckgo"]);
	assert.equal(parsed.fallbackNote, undefined, "Filter ohne Leerlauf → keine Note");

	// DDG allein bleibt DDG allein (Reihenfolge: erstes Vorkommen).
	assert.deepEqual(parseEngines(["duckduckgo"]).engines, ["duckduckgo"]);
	assert.deepEqual(parseEngines(["duckduckgo", "google"]).engines, ["duckduckgo", "google"]);
});

test("parseEngines: bing ist gültig (A1) — allein, kombiniert, Reihenfolge erhalten", () => {
	assert.deepEqual(parseEngines(["bing"]).engines, ["bing"]);
	assert.deepEqual(parseEngines(["google", "bing"]).engines, ["google", "bing"]);
	assert.deepEqual(parseEngines(["bing", "google"]).engines, ["bing", "google"]);
	assert.deepEqual(parseEngines(["bing", "duckduckgo"]).engines, ["bing", "duckduckgo"]);
	// Gemischt mit Unbekanntem: nur bing + google bleiben, Reihenfolge.
	const parsed = parseEngines(["bing", "yahoo" as EngineId, "google"]);
	assert.deepEqual(parsed.engines, ["bing", "google"]);
	assert.equal(parsed.fallbackNote, undefined);
});

test("parseEngines: leer nach Filter → Fallback [\"google\"] + Note", () => {
	const parsed = parseEngines(["yahoo" as EngineId, "nope" as EngineId]);
	assert.deepEqual(parsed.engines, ["google"]);
	assert.ok(parsed.fallbackNote !== undefined, "Fallback muss notiert sein");
	assert.match(parsed.fallbackNote, /google/);
});

// ---------------------------------------------------------------------------
// referenceEngine — Referenz-Regel (generalisiert, A1)
// ---------------------------------------------------------------------------

test("referenceEngine: google gewinnt immer, sonst erstes Element der Liste", () => {
	// google konfiguriert → google (egal wo in der Liste).
	assert.equal(referenceEngine(["google"]), "google");
	assert.equal(referenceEngine(["google", "duckduckgo"]), "google");
	assert.equal(referenceEngine(["google", "bing"]), "google");
	assert.equal(referenceEngine(["duckduckgo", "google"]), "google");
	assert.equal(referenceEngine(["bing", "google"]), "google");
	// Ohne google → ERSTES Element: ddg-only bleibt duckduckgo.
	assert.equal(referenceEngine(["duckduckgo"]), "duckduckgo");
	// Ohne google → erstes Element: ["bing"] → bing; ["bing", ddg] → bing.
	assert.equal(referenceEngine(["bing"]), "bing");
	assert.equal(referenceEngine(["bing", "duckduckgo"]), "bing");
	assert.equal(referenceEngine(["duckduckgo", "bing"]), "duckduckgo");
	// Defensive: leer → google (parseEngines liefert nie leer).
	assert.equal(referenceEngine([]), "google");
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

test("orchestrateEngines: google+bing → Referenz google, Bing-Sektion ohne aiSummary-Feld", async () => {
	const { sections, reference } = await orchestrateEngines(
		["google", "bing"],
		{
			google: () => Promise.resolve(googleOutcome()),
			bing: () => Promise.resolve(bingOutcome()),
		},
	);
	assert.equal(reference, "google");
	const google = sections.google;
	const bing = sections.bing;
	assert.ok(google && bing, "beide Sektionen müssen stehen");
	assert.equal(google.aiSummary, "Die KI-Zusammenfassung.");
	assert.ok(!("aiSummary" in bing), "Bing-Sektion liefert den aiSummary-Slot vorerst nicht");
	assert.deepEqual(bing.results, [result("Bing-Treffer", "https://bing.example/1")]);
	assert.deepEqual(bing.phaseTimings.map((t) => t.name), ["bing-navigate", "bing-extract"]);
	assert.equal(bing.status.level, "ok");
	assert.deepEqual(Object.keys(sections).sort(), ["bing", "google"]);
});

test("orchestrateEngines: bing-only → Referenz bing", async () => {
	const { sections, reference } = await orchestrateEngines(["bing"], {
		bing: () => Promise.resolve(bingOutcome()),
	});
	assert.equal(reference, "bing");
	assert.equal(sections.google, undefined, "nicht gefahrene Engine → keine Sektion");
	assert.deepEqual(sections.bing?.results, [result("Bing-Treffer", "https://bing.example/1")]);
});

test("orchestrateEngines: bing+ddg → Referenz bing (erstes Element, google fehlt)", async () => {
	const { sections, reference } = await orchestrateEngines(
		["bing", "duckduckgo"],
		{
			bing: () => Promise.resolve(bingOutcome()),
			duckduckgo: () => Promise.resolve(ddgOutcome()),
		},
	);
	assert.equal(reference, "bing");
	assert.ok(sections.bing && sections.duckduckgo);
	assert.deepEqual(Object.keys(sections).sort(), ["bing", "duckduckgo"]);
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

test("orchestrateEngines: Bing-Ausfall bei google+bing → Google-Sektion steht allein + Status-Note", async () => {
	const { sections, reference } = await orchestrateEngines(
		["google", "bing"],
		{
			google: () => Promise.resolve(googleOutcome()),
			bing: () => Promise.reject(new Error("Turnstile-Challenge (count=30 hilft nicht).")),
		},
	);
	assert.equal(reference, "google");
	assert.equal(sections.bing, undefined, "gefallene Engine → keine Sektion");
	const google = sections.google!;
	assert.equal(google.status.level, "degraded");
	assert.ok(
		google.status.notes.some((n) => n.startsWith("bing:") && /Turnstile/.test(n)),
		`Status-Note fehlt: ${JSON.stringify(google.status.notes)}`,
	);
	assert.equal(google.aiSummary, "Die KI-Zusammenfassung.");
});

test("orchestrateEngines: DDG-Ausfall bei bing+ddg → Bing-Sektion bekommt die Note (Referenz bing)", async () => {
	const { sections, reference } = await orchestrateEngines(
		["bing", "duckduckgo"],
		{
			bing: () => Promise.resolve(bingOutcome()),
			duckduckgo: () => Promise.reject(new Error("Anomaly-Challenge (HTTP 202).")),
		},
	);
	assert.equal(reference, "bing");
	const bing = sections.bing!;
	assert.equal(bing.status.level, "degraded");
	assert.ok(
		bing.status.notes.some((n) => n.startsWith("duckduckgo:")),
		`Status-Note fehlt: ${JSON.stringify(bing.status.notes)}`,
	);
});

test("orchestrateEngines: bing-only, bing fällt → wirft (Bing ist die Referenz)", async () => {
	await assert.rejects(
		orchestrateEngines(["bing"], {
			bing: () => Promise.reject(new Error("Kein Runner für Engine \"bing\" registriert.")),
		}),
		/Kein Runner für Engine "bing"/,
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
