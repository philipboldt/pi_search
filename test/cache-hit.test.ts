/**
 * S2/V2 tests for persist.cacheHitResponse() (plan-refactor-v2.md):
 * the cache-hit response path from googleSearch() — slice to numResults,
 * cache-hit honesty smoothing (top-level + engine sections),
 * wall time + single phase "cache".
 * The semantics themselves are covered by the q2-deferred-honesty tests
 * (smoothCacheHitStatus/smoothCacheHitEngines + upgradeSnapshot); here
 * additionally the DIRECT unit test of the extracted function (attack
 * surface created by the extraction: pure function, no browser/IO).
 * Pattern like test/status.test.ts (tsx --test, no browser).
 * Additionally (s4): the param-aware cache key (CacheParams/fingerprint
 * stamp suffix, loadCachedResponse hit honesty, legacy behaviour) —
 * filesystem tests like test/engines.test.ts (echter CACHE_DIR).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
	cacheHitResponse, saveSnapshot, loadCachedResponse, latestResponseJson,
	cacheFingerprint, DEFAULT_CACHE_FINGERPRINT, type CacheParams,
} from "../src/persist.js";
import { PhaseTracker } from "../src/phases.js";
import type { EngineSearchSection, SearchResponse, SearchResult } from "../src/types.js";

const DEFERRED_PLURAL = "4 /goto-Token deferred (Hintergrund-Job)";
const DRIFT_NOTE = "Selector-Drift: keine yuRUbf/UWckNb-Anker mehr (Pass-2-Fallback aktiv) – Parser-Selectoren prüfen!";

function result(position: number): SearchResult {
	return { position, title: `Treffer ${position}`, url: `https://x.example/${position}`, snippet: "…" };
}

function cachedResponse(overrides: Partial<SearchResponse> = {}): SearchResponse {
	return {
		query: "cache hit test",
		results: Array.from({ length: 10 }, (_, i) => result(i + 1)),
		aiSummary: null,
		searchedAt: new Date().toISOString(),
		source: "google",
		...overrides,
	};
}

function section(status: EngineSearchSection["status"]): EngineSearchSection {
	return {
		results: [result(1)],
		status,
		phaseTimings: [{ name: "navigate", ms: 1 }],
		wallTimeMs: 10,
	};
}

test("cacheHitResponse: Slice auf numResults (Positionen bleiben)", () => {
	const cached = cachedResponse();
	const out = cacheHitResponse(cached, 3, 42, new PhaseTracker());
	assert.equal(out.results.length, 3);
	assert.deepEqual(out.results.map((r) => r.position), [1, 2, 3]);
	assert.equal(out.results[2]!.url, "https://x.example/3", "Inhalte unverändert");
	// numResults ≥ number of results → everything passes through.
	assert.equal(cacheHitResponse(cached, 10, 1, new PhaseTracker()).results.length, 10);
	// Input stays untouched (slice is a copy).
	assert.equal(cached.results.length, 10);
});

test("cacheHitResponse: Glättung — deferred-only degraded → ok (Top-Level + Sektionen)", () => {
	const cached = cachedResponse({
		status: { level: "degraded", notes: [DEFERRED_PLURAL] },
		engines: {
			google: section({ level: "degraded", notes: [DEFERRED_PLURAL] }),
			duckduckgo: section({ level: "degraded", notes: [DRIFT_NOTE] }),
		},
	});
	const out = cacheHitResponse(cached, 10, 5, new PhaseTracker());
	assert.equal(out.status?.level, "ok", "deferred-only → ok");
	assert.deepEqual(out.status?.notes, [DEFERRED_PLURAL], "Info-Note bleibt sichtbar");
	assert.equal(out.engines?.google?.status.level, "ok", "Sektion mitgeglättet");
	assert.equal(out.engines?.duckduckgo?.status.level, "degraded", "echte Note bleibt");
	// Remaining fields travel along unchanged.
	assert.equal(out.query, cached.query);
	assert.equal(out.aiSummary, null);
	assert.equal(out.source, "google");
});

test("cacheHitResponse: alter Snapshot ohne status/engines → Felder bleiben weg", () => {
	// exactOptionalPropertyTypes parity: no smoothing, no extra field.
	const cached = cachedResponse();
	const out = cacheHitResponse(cached, 10, 7, new PhaseTracker());
	assert.equal("status" in out, false, "kein status-Feld erfunden");
	assert.equal("engines" in out, false, "keine engines-Sektion erfunden");
	// degraded WITH a real note → stays degraded.
	const degraded = cachedResponse({
		status: { level: "degraded", notes: [DEFERRED_PLURAL, DRIFT_NOTE] },
	});
	const out2 = cacheHitResponse(degraded, 10, 7, new PhaseTracker());
	assert.equal(out2.status?.level, "degraded");
	assert.equal(out2.status?.notes.length, 2);
});

test("cacheHitResponse: Wall-Time + Einzel-Phase \"cache\" im Tracker", () => {
	const tracker = new PhaseTracker();
	const out = cacheHitResponse(cachedResponse(), 10, 123, tracker);
	assert.equal(out.wallTimeMs, 123, "Wall-Time durchgereicht");
	assert.deepEqual(
		out.phaseTimings,
		tracker.timings,
		"phaseTimings ist das Live-Array des Trackers",
	);
	assert.equal(tracker.timings.length, 1, "genau eine Phase");
	assert.equal(tracker.timings[0]!.name, "cache");
	assert.equal(tracker.timings[0]!.capped, undefined);
});

// ---------------------------------------------------------------------------
// Param-aware cache key (s4): engines/timeRange/ranking/numResults fingerprint
// into the snapshot stamp suffix — a hit must match the REQUESTED params.
// Filesystem tests like test/engines.test.ts (echter CACHE_DIR, eindeutiger
// Query-Slug + t.after-Cleanup; tsx --test, kein Browser).
// ---------------------------------------------------------------------------

/** Slug-Directory des Query-Slugs wieder löschen (Test-Cleanup). */
async function removeSlugDir(query: string): Promise<void> {
	const jsonPath = await latestResponseJson(query);
	if (jsonPath) await fs.rm(path.dirname(jsonPath), { recursive: true, force: true });
}

/** Markierte Response (Marker = Ergebnis-URL → Zuordnung Eintrag↔Params). */
function markedResponse(query: string, marker: string): SearchResponse {
	return cachedResponse({
		query,
		results: [{ position: 1, title: marker, url: `https://${marker}.example/1`, snippet: "…" }],
	});
}

test("cacheFingerprint: Engines reihenfolge-irrelevant; Params unterscheiden sich", () => {
	const base: CacheParams = { engines: ["google", "bing"], numResults: 10 };
	assert.equal(
		cacheFingerprint(base),
		cacheFingerprint({ engines: ["bing", "google"], numResults: 10 }),
		"Engines-Sortierung normalisiert die Reihenfolge",
	);
	assert.notEqual(
		cacheFingerprint(base),
		cacheFingerprint({ engines: base.engines, numResults: 20 }),
		"numResults unterscheidet",
	);
	assert.notEqual(
		cacheFingerprint(base),
		cacheFingerprint({ ...base, timeRange: "week" }),
		"timeRange unterscheidet",
	);
	assert.notEqual(
		cacheFingerprint(base),
		cacheFingerprint({ ...base, ranking: "consensus" }),
		"ranking unterscheidet",
	);
	assert.equal(
		DEFAULT_CACHE_FINGERPRINT,
		cacheFingerprint({ engines: ["google", "duckduckgo", "bing"], numResults: 10 }),
		"Default-Fingerprint = DEFAULT_ENGINES + numResults 10 + reference/none",
	);
});

test("Cache-Key: gleiche Query, unterschiedliche Params → zwei Einträge, Hit nur passend", async (t) => {
	const query = `__test cache key params ${Date.now()}`;
	t.after(async () => { await removeSlugDir(query); });

	const paramsA: CacheParams = { engines: ["google"], numResults: 10 };
	const paramsB: CacheParams = {
		engines: ["google", "duckduckgo", "bing"], numResults: 10,
		ranking: "consensus", timeRange: "week",
	};
	const fpA = cacheFingerprint(paramsA);
	const fpB = cacheFingerprint(paramsB);

	const savedA = await saveSnapshot(query, "<html>a</html>", markedResponse(query, "eintrag-a"), fpA);
	assert.ok(savedA, "Snapshot A muss speichern");
	assert.ok(savedA.jsonPath.endsWith(`__${fpA}.json`), "Stamp-Suffix trägt Fingerprint A");

	// Fremder (neuer) Eintrag B daneben — gleicher Slug, eigener Suffix.
	const savedB = await saveSnapshot(query, "<html>b</html>", markedResponse(query, "eintrag-b"), fpB);
	assert.ok(savedB, "Snapshot B muss speichern");
	assert.ok(savedB.jsonPath.endsWith(`__${fpB}.json`), "Stamp-Suffix trägt Fingerprint B");
	assert.notEqual(savedA.jsonPath, savedB.jsonPath, "zwei Einträge, kein Überschreiben");

	// Hit nur mit passenden Params — B ist neuer, darf A trotzdem nicht verdecken.
	const hitB = await loadCachedResponse(query, 60_000, paramsB);
	assert.ok(hitB, "Params B muss den B-Eintrag treffen");
	assert.equal(hitB.results[0]!.title, "eintrag-b");
	const hitA = await loadCachedResponse(query, 60_000, paramsA);
	assert.ok(hitA, "Params A muss den (älteren) A-Eintrag treffen");
	assert.equal(hitA.results[0]!.title, "eintrag-a");

	// Mismatch → Miss: dritter Params-Satz ohne eigenen Eintrag.
	const paramsC: CacheParams = { ...paramsA, numResults: 5 };
	const missC = await loadCachedResponse(query, 60_000, paramsC);
	assert.equal(missC, null, "Params ohne passenden Eintrag → Miss (frischer Lauf)");
});

test("Cache-Key: Legacy-Eintrag (ohne Suffix) = Default-Params-Fingerprint", async (t) => {
	const query = `__test cache key legacy ${Date.now()}`;
	t.after(async () => { await removeSlugDir(query); });

	// saveSnapshot ohne cacheKey → Stamp ohne `__`-Suffix (Wie vor s4).
	const saved = await saveSnapshot(query, "<html>legacy</html>", markedResponse(query, "legacy-eintrag"));
	assert.ok(saved, "Legacy-Snapshot muss speichern");
	assert.ok(!saved.jsonPath.includes("__"), "Stamp ohne Fingerprint-Suffix");

	// Default-Params (alle drei Engines, n10, reference, kein timeRange) → Hit.
	const defaultParams: CacheParams = {
		engines: ["google", "duckduckgo", "bing"], numResults: 10,
	};
	const hitDefault = await loadCachedResponse(query, 60_000, defaultParams);
	assert.ok(hitDefault, "Legacy-Eintrag trifft bei Default-Params");
	assert.equal(hitDefault.results[0]!.title, "legacy-eintrag");

	// Nicht-Default (google-only, timeRange week) → Miss.
	const missNarrow = await loadCachedResponse(query, 60_000, {
		engines: ["google"], numResults: 10, timeRange: "week",
	});
	assert.equal(missNarrow, null, "Legacy-Eintrag verweigert nicht-Default-Params");

	// Ohne params (fingerprint-blind, wie vor s4) → Hit auf neuester Stamp.
	const blind = await loadCachedResponse(query, 60_000);
	assert.ok(blind, "params weglassen → Treffer wie bisher");
	assert.equal(blind.results[0]!.title, "legacy-eintrag");
});