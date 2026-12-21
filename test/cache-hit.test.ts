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
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { cacheHitResponse } from "../src/persist.js";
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