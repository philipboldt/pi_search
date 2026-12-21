/**
 * Consensus-Ranking-Tests (R8, plan-r6-r8.md Teil 1.4; offline, reine
 * Sektions-Objekte — browserfrei wie provider.test.ts):
 *  - canonicalUrl-Varianten (www / Trailing-Slash / Query / leer),
 *  - Score-Formel: weightSum + (n−1)×2 (google 10 / bing 3 / ddg 2),
 *  - foundIn-Aggregation + Engine-Prioritätsreihenfolge,
 *  - Repräsentative URL/Titel/Snippet = bestes (erstes) Vorkommen,
 *  - Domain-Cap (max. 2/Domain) als Reorder-Pass NACH dem Scoring,
 *  - Tiebreak-Stabilität (Score → Engine-Priorität → erste Position),
 *  - Single-Engine-Passthrough (Positionsreihenfolge bleibt),
 *  - URL-lose Treffer (url: "") stehen einzeln da,
 *  - limit-Slice + leere Sektionen.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
	rankConsensus, consensusScore,
	CONSENSUS_BONUS_PER_ENGINE, CONSENSUS_ENGINE_ORDER,
} from "../src/consensus.js";
import { canonicalUrl } from "../src/urls.js";
import { PROVIDER_WEIGHTS } from "../src/provider.js";
import type { EngineId, EngineSearchSection } from "../src/types.js";

// ---------------------------------------------------------------------------
// Stub-Bausteine
// ---------------------------------------------------------------------------

interface StubResult { title: string; url: string; position?: number }

function sect(results: StubResult[]): EngineSearchSection {
	return {
		results: results.map((r, i) => ({
			position: r.position ?? i + 1,
			title: r.title,
			url: r.url,
			snippet: `${r.title}-Snippet`,
		})),
		status: { level: "ok", notes: [] },
		phaseTimings: [],
		wallTimeMs: 100,
	};
}

/** Sektionen aus [engine, results]-Paaren bauen (Reihenfolge egal). */
function sectionsOf(entries: [EngineId, StubResult[]][]): Partial<Record<EngineId, EngineSearchSection>> {
	const out: Partial<Record<EngineId, EngineSearchSection>> = {};
	for (const [id, results] of entries) out[id] = sect(results);
	return out;
}

// ---------------------------------------------------------------------------
// canonicalUrl (Teil 1.4: Normalisierung, geteilt mit R6)
// ---------------------------------------------------------------------------

test("R8b: canonicalUrl — www/Trailing-Slash/Query/leer", () => {
	assert.equal(canonicalUrl("https://www.example.com/Foo/"), "example.com/Foo");
	assert.equal(canonicalUrl("http://EXAMPLE.com/Foo"), "example.com/Foo", "Host klein, Schema egal");
	assert.equal(canonicalUrl("https://example.com/Foo?q=1#anchor"), "example.com/Foo?q=1", "Query bleibt, Hash weg");
	assert.equal(canonicalUrl(""), null, "leer → null");
	assert.equal(canonicalUrl("nicht-eine-url"), null, "unparsebar → null");
});

// ---------------------------------------------------------------------------
// Score-Formel (webaio: weightSum + (n−1)×2)
// ---------------------------------------------------------------------------

test("R8b: consensusScore — weightSum + Consensus-Bonus", () => {
	assert.equal(consensusScore(["google"]), PROVIDER_WEIGHTS.google, "Single-Engine = reines Gewicht");
	assert.equal(
		consensusScore(["google", "bing"]),
		PROVIDER_WEIGHTS.google + PROVIDER_WEIGHTS.bing + CONSENSUS_BONUS_PER_ENGINE,
		"zwei Engines: Gewichtssumme + 1×2",
	);
	assert.equal(
		consensusScore(["bing", "duckduckgo"]),
		PROVIDER_WEIGHTS.bing + PROVIDER_WEIGHTS.duckduckgo + CONSENSUS_BONUS_PER_ENGINE,
	);
	assert.equal(
		consensusScore(["google", "bing", "duckduckgo"]),
		PROVIDER_WEIGHTS.google + PROVIDER_WEIGHTS.bing + PROVIDER_WEIGHTS.duckduckgo + 2 * CONSENSUS_BONUS_PER_ENGINE,
		"drei Engines: +2×2",
	);
	assert.deepEqual(CONSENSUS_ENGINE_ORDER, ["google", "bing", "duckduckgo"], "Tiebreak-Priorität");
});

test("R8b: rankConsensus — Score = weightSum + (n−1)×2 am Ergebnis", () => {
	const sections = sectionsOf([
		["google", [
			{ title: "Einzig", url: "https://only.com/1" },
			{ title: "Doppelt", url: "https://double.com/1" },
		]],
		["bing", [{ title: "Doppelt", url: "https://www.double.com/1" }]],
	]);
	const ranked = rankConsensus(sections, 10);
	const single = ranked.find((r) => r.url === "https://only.com/1");
	const double = ranked.find((r) => r.url === "https://double.com/1");
	assert.ok(single && double);
	assert.equal(single.score, 10);
	assert.equal(double.score, 10 + 3 + 2);
	assert.deepEqual(double.foundIn, ["google", "bing"], "foundIn in Prioritätsreihenfolge");
	// Konsensustreffer rutscht vor den Single-Engine-Treffer.
	assert.equal(ranked[0]?.url, "https://double.com/1");
});

// ---------------------------------------------------------------------------
// foundIn-Aggregation + bestes Vorkommen als Repräsentant
// ---------------------------------------------------------------------------

test("R8b: rankConsensus — foundIn über bing+ddg, Reihenfolge google>bing>ddg", () => {
	const sections = sectionsOf([
		["duckduckgo", [{ title: "Drei", url: "https://tri.com/1" }]],
		["bing", [{ title: "Drei", url: "https://tri.com/1" }]],
		["google", [{ title: "Drei", url: "https://tri.com/1" }]],
	]);
	const [top] = rankConsensus(sections, 10);
	assert.ok(top);
	assert.deepEqual(top.foundIn, ["google", "bing", "duckduckgo"]);
	assert.equal(top.score, 10 + 3 + 2 + 4);
});

test("R8b: rankConsensus — Repräsentant = bestes (erstes) Vorkommen", () => {
	const sections = sectionsOf([
		["google", [{ title: "Google-Titel", url: "https://x.com/1", position: 5 }]],
		["bing", [{ title: "Bing-Titel", url: "https://x.com/1", position: 1 }]],
	]);
	const [top] = rankConsensus(sections, 10);
	assert.ok(top);
	// google hat Priorität (Rank 0) → dessen Titel/URL/Position gewinnt.
	assert.equal(top.title, "Google-Titel");
	assert.equal(top.url, "https://x.com/1");
	assert.deepEqual(top.foundIn, ["google", "bing"]);
});

// ---------------------------------------------------------------------------
// Domain-Cap als Reorder-Pass (Nach dem Scoring)
// ---------------------------------------------------------------------------

test("R8b: rankConsensus — Domain-Cap 2/Domain als Reorder-Pass", () => {
	const sections = sectionsOf([
		["google", [
			{ title: "A1", url: "https://a.com/1" },
			{ title: "A2", url: "https://a.com/2" },
			{ title: "B1", url: "https://b.com/1" },
			{ title: "A3", url: "https://a.com/3" },
		]],
	]);
	const ranked = rankConsensus(sections, 10);
	// Alle Score 10 → Positionsreihenfolge; A3 (dritter a.com-Treffer)
	// rutscht als Overflow HINTER die Primärliste (nicht verworfen).
	assert.deepEqual(
		ranked.map((r) => r.title),
		["A1", "A2", "B1", "A3"],
		"A3 = Overflow hinter der Primärliste",
	);
	assert.equal(ranked.length, 4);
});

// ---------------------------------------------------------------------------
// Tiebreak-Stabilität + Single-Engine-Passthrough
// ---------------------------------------------------------------------------

test("R8b: rankConsensus — Tiebreak: gleiche Scores bleiben in Positionsreihenfolge", () => {
	const sections = sectionsOf([
		["google", [
			{ title: "P1", url: "https://p1.com/1" },
			{ title: "P2", url: "https://p2.com/1" },
			{ title: "P3", url: "https://p3.com/1" },
		]],
	]);
	const ranked = rankConsensus(sections, 10);
	assert.deepEqual(ranked.map((r) => r.title), ["P1", "P2", "P3"], "stabil (keine Umsortierung)");
});

test("R8b: rankConsensus — Single-Engine-Passthrough", () => {
	// Eine Engine: kein Konsensus möglich — Reihenfolge = Positionen,
	// Score = Engine-Gewicht, jeder Treffer einzeln mit foundIn.
	const sections = sectionsOf([
		["bing", [
			{ title: "Eins", url: "https://e1.com/1" },
			{ title: "Zwei", url: "https://e2.com/1" },
			{ title: "Drei", url: "https://e3.com/1" },
		]],
	]);
	const ranked = rankConsensus(sections, 10);
	assert.deepEqual(ranked.map((r) => r.title), ["Eins", "Zwei", "Drei"]);
	for (const r of ranked) {
		assert.deepEqual(r.foundIn, ["bing"]);
		assert.equal(r.score, PROVIDER_WEIGHTS.bing);
	}
});

test("R8b: rankConsensus — URL-lose Treffer (url: \"\") stehen einzeln da", () => {
	const sections = sectionsOf([
		["google", [
			{ title: "Ohne-URL-1", url: "" },
			{ title: "Ohne-URL-2", url: "" },
			{ title: "Mit-URL", url: "https://m.com/1" },
		]],
	]);
	const ranked = rankConsensus(sections, 10);
	// Alle Score 10 → Positionsreihenfolge; die URL-losen bleiben
	// EINZELN stehen (kein Merge über "" hinweg).
	assert.deepEqual(
		ranked.map((r) => r.title),
		["Ohne-URL-1", "Ohne-URL-2", "Mit-URL"],
	);
	assert.equal(ranked[0]?.url, "");
});

// ---------------------------------------------------------------------------
// limit-Slice + leere/fehlende Sektionen
// ---------------------------------------------------------------------------

test("R8b: rankConsensus — limit schneidet, leere Sektionen werden ignoriert", () => {
	const sections = sectionsOf([
		["google", [
			{ title: "A", url: "https://a1.com/1" },
			{ title: "B", url: "https://a2.com/1" },
			{ title: "C", url: "https://a3.com/1" },
		]],
	]);
	assert.equal(rankConsensus(sections, 2).length, 2);
	assert.deepEqual(rankConsensus({}, 10), [], "leere Sektionen → leer");
	assert.deepEqual(rankConsensus({ bing: sect([]) }, 10), [], "leere Sektion → leer");
});