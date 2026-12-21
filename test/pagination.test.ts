/**
 * R6-Pagination-Tests (plan-r6-r8.md Teil 2, offline/headless-unit):
 *  - canonicalUrl (src/urls.ts): www-/Trailing-Slash-/Case-Normalisierung,
 *    Query bleibt, ""/unparsebar → null.
 *  - buildSearchUrl(…, start) (src/navigate.ts): ?start=10/20, ohne
 *    start kein Parameter, Kombination mit tbs/gl.
 *  - clampPages (src/pagination.ts): 1–3-Clamp, Opt-in-Default 1.
 *  - runPaginationPages (src/pagination.ts, injectierte Fakes):
 *    URL-Dedupe über Seiten, Early-Stop, Budget-Regel (Fake-Clock:
 *    remaining < 2000 → kein Versuch), Page-2+-Degrade (Fehler → Note,
 *    kein Wurf, keine weitere Seite), Phase-Timings paginate-2/3.
 *  - Integration: gemergte Ergebnisse laufen durch mapParsedResults
 *    (Positionen ab 1, numResults-Slice) → classifyStatus degradiert
 *    bei Degrade-Notes.
 * Kein Live-Test gegen Google (der echte loadSerpPage-Pfad braucht den
 * Browser — Live-Smoke optional).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { canonicalUrl } from "../src/urls.js";
import { buildSearchUrl } from "../src/navigate.js";
import {
	clampPages, runPaginationPages, paginationFailureNote, paginationBudgetNote,
	PAGE_STRIDE, PAGE_BUDGET_FLOOR_MS, PAGES_MAX,
	type PaginationTracker, type SerpPageRecord,
} from "../src/pagination.js";
import { mapParsedResults } from "../src/goto.js";
import { classifyStatus } from "../src/status.js";
import type { ParsedSerp } from "../src/types.js";

// ---------------------------------------------------------------------------
// Fixtures (generiertes RawResult-Struct — der Parser liefert
// strukturell dieselben Felder; Spiegel aus types.ts ParsedSerp).
// ---------------------------------------------------------------------------

type Raw = ParsedSerp["results"][number];

function raw(title: string, url: string): Raw {
	return { title, url, snippet: `${title} — Snippet` };
}

function serp(results: Raw[], canary: "ok" | "drift" = "ok"): ParsedSerp {
	return {
		results,
		aiSummary: canary === "drift" ? null : "KI-Zusammenfassung",
		stats: {
			entries: results.length,
			dropped: 0,
			gotoPending: 0,
			canary,
		},
	};
}

/**
 * Fake-Loader für runPaginationPages: wrappt eine sync-Implementierung
 * (Roh-Result ODER Error zum Auslösen des Degrades) in das
 * loadPage-Promise (lint: require-await sitzt einmal hier, nicht in
 * jedem Test-Callback).
 */
function loader(
	impl: (start: number) => ParsedSerp | Error,
): (start: number) => Promise<ParsedSerp> {
	return (start) => {
		const out = impl(start);
		return out instanceof Error ? Promise.reject(out) : Promise.resolve(out);
	};
}

/** Fake-Tracker: sammelt end()-Aufrufe (Phasen-Namen, `+capped` bei capped). */
function fakeTracker(): PaginationTracker & { ends: string[] } {
	const ends: string[] = [];
	return {
		ends,
		start: () => {},
		end: (name: string, capped = false) => {
			ends.push(capped ? `${name}+capped` : name);
		},
	};
}

/** 10 Treffer mit eindeutigen URLs (Seite-1-Fixture). */
function page1Results(prefix = "a"): Raw[] {
	return Array.from({ length: 10 }, (_, i) =>
		raw(`${prefix}${i + 1}`, `https://example.com/${prefix}${i + 1}`),
	);
}

// ---------------------------------------------------------------------------
// canonicalUrl (URL-Dedupe-Schlüssel)
// ---------------------------------------------------------------------------

test("R6: canonicalUrl normalisiert Host/Trailing-Slash, behält Query", () => {
	assert.equal(
		canonicalUrl("https://www.example.com/pfad/"),
		"example.com/pfad",
		"www. + Trailing-Slash weg",
	);
	assert.equal(
		canonicalUrl("https://EXAMPLE.com/Pfad?a=1"),
		"example.com/Pfad?a=1",
		"Host lower-case, Pfad+Query bleiben (Query = andere Zielseite)",
	);
	assert.equal(canonicalUrl("http://example.com/x"), "example.com/x", "Schema egal");
	assert.equal(canonicalUrl("https://example.com"), "example.com", "Leerpfad bleibt leer");
	// Dedupe-Äquivalenz: www-/Slash-Varianten sind DIESELBE URL.
	assert.equal(
		canonicalUrl("https://www.example.com/pfad/"),
		canonicalUrl("https://example.com/pfad"),
	);
	assert.notEqual(
		canonicalUrl("https://example.com/pfad?a=1"),
		canonicalUrl("https://example.com/pfad?a=2"),
	);
});

test("R6: canonicalUrl — leer/unparsebar → null (URL-lose Rettungen)", () => {
	assert.equal(canonicalUrl(""), null);
	assert.equal(canonicalUrl("nicht-eine-url"), null);
	assert.equal(canonicalUrl("/relative/pfade"), null);
});

// ---------------------------------------------------------------------------
// buildSearchUrl mit ?start= (Stride 10)
// ---------------------------------------------------------------------------

test("R6: buildSearchUrl — start=10/20 trägt den ?start=-Parameter", () => {
	const p2 = new URL(buildSearchUrl("Bosch News", "de", {}, PAGE_STRIDE));
	assert.equal(p2.searchParams.get("start"), "10");
	const p3 = new URL(buildSearchUrl("Bosch News", "de", {}, 2 * PAGE_STRIDE));
	assert.equal(p3.searchParams.get("start"), "20");
});

test("R6: buildSearchUrl — ohne start (0/fehlend) kein ?start=-Parameter", () => {
	assert.equal(new URL(buildSearchUrl("Bosch", "de")).searchParams.has("start"), false);
	assert.equal(new URL(buildSearchUrl("Bosch", "de", {}, 0)).searchParams.has("start"), false);
});

test("R6: buildSearchUrl — start kombiniert sich mit tbs/gl", () => {
	const url = new URL(
		buildSearchUrl("Bosch News", "de", { timeRange: "week", gl: "AT" }, PAGE_STRIDE),
	);
	assert.equal(url.searchParams.get("start"), "10");
	assert.equal(url.searchParams.get("tbs"), "qdr:w");
	assert.equal(url.searchParams.get("gl"), "AT");
});

// ---------------------------------------------------------------------------
// clampPages
// ---------------------------------------------------------------------------

test("R6: clampPages — Opt-in-Default 1, Cap PAGES_MAX, floor/NaN", () => {
	assert.equal(clampPages(undefined), 1, "Default: Opt-in aus");
	assert.equal(clampPages(1), 1);
	assert.equal(clampPages(2), 2);
	assert.equal(clampPages(PAGES_MAX), PAGES_MAX);
	assert.equal(clampPages(5), PAGES_MAX, "Cap 3");
	assert.equal(clampPages(0), 1, "0 → 1");
	assert.equal(clampPages(-2), 1, "negativ → 1");
	assert.equal(clampPages(NaN), 1, "NaN → 1");
	assert.equal(clampPages(2.7), 2, "floor");
});

// ---------------------------------------------------------------------------
// runPaginationPages: Dedupe, Early-Stop, Budget-Regel, Degrade
// ---------------------------------------------------------------------------

test("R6: runPaginationPages — Seite 2 wird geladen, unique Treffer gemergt", async () => {
	const loaded: number[] = [];
	const tracker = fakeTracker();
	const outcome = await runPaginationPages({
		pages: 2,
		numResults: 20,
		page1: serp(page1Results()),
		remainingMs: () => 10_000,
		step: () => {},
		tracker,
		loadPage: loader((start) => {
			loaded.push(start);
			return serp([
				raw("b11", "https://example.com/b11"),
				raw("b12", "https://example.com/b12"),
			]);
		}),
	});
	assert.deepEqual(loaded, [10], "genau ein Versuch (pages=2)");
	assert.equal(outcome.results.length, 12);
	assert.deepEqual(outcome.records, [{ page: 2, start: 10, added: 2 }]);
	assert.deepEqual(outcome.notes, [], "Erfolg → keine Notes");
	assert.deepEqual(tracker.ends, ["paginate-2"], "Phasen-Timing paginate-2");
	assert.equal(outcome.stats.entries, 12, "Stats über Seiten summiert");
});

test("R6: runPaginationPages — URL-Dedupe über Seiten (www-/Slash-Varianten)", async () => {
	const outcome = await runPaginationPages({
		pages: 2,
		numResults: 20,
		page1: serp(page1Results()),
		remainingMs: () => 10_000,
		loadPage: loader(() =>
			serp([
				// Wiederholung von example.com/a1 (www + Trailing-Slash):
				raw("a1 doppelt", "https://www.example.com/a1/"),
				// Query-Variete von a2 — andere Query = andere Zielseite:
				raw("a2-query", "https://example.com/a2?x=1"),
				raw("neu", "https://other.example.org/n"),
			]),
		),
	});
	const urls = outcome.results.map((r) => r.url);
	assert.equal(outcome.results.length, 12, "10 + 2 unique (a1 doppelt raus)");
	assert.equal(urls.filter((u) => u === "https://www.example.com/a1/").length, 0);
	assert.ok(urls.includes("https://example.com/a2?x=1"), "Query-Variante zählt als neu");
	assert.deepEqual(outcome.records, [{ page: 2, start: 10, added: 2 }]);
});

test("R6: runPaginationPages — URL-lose Treffer (url: \"\") bleiben immer erhalten", async () => {
	const outcome = await runPaginationPages({
		pages: 2,
		numResults: 20,
		page1: serp([...page1Results().slice(0, 9), raw("ohne URL", "")]),
		remainingMs: () => 10_000,
		loadPage: loader(() => serp([raw("auch ohne URL", "")])),
	});
	assert.equal(outcome.results.length, 11, "beide URL-losen Treffer bleiben stehen");
	assert.deepEqual(outcome.records, [{ page: 2, start: 10, added: 1 }]);
});

test("R6: runPaginationPages — Early-Stop: genug Treffer → kein Versuch", async () => {
	let loads = 0;
	const outcome = await runPaginationPages({
		pages: 3,
		numResults: 10,
		page1: serp(page1Results()),
		remainingMs: () => 10_000,
		loadPage: loader(() => {
			loads++;
			return serp([raw("x", "https://example.com/x")]);
		}),
	});
	assert.equal(loads, 0, "10 Treffer >= numResults 10 → keine Seite 2");
	assert.deepEqual(outcome.records, []);
	assert.deepEqual(outcome.notes, []);
});

test("R6: runPaginationPages — Budget-Regel: Rest < Floor → Skip-Note, kein Versuch", async () => {
	let loads = 0;
	const remaining = PAGE_BUDGET_FLOOR_MS - 500; // 1500 ms < 2000 ms
	const outcome = await runPaginationPages({
		pages: 3,
		numResults: 20,
		page1: serp(page1Results()),
		remainingMs: () => remaining,
		loadPage: loader(() => {
			loads++;
			return serp([raw("x", "https://example.com/x")]);
		}),
	});
	assert.equal(loads, 0, "Budget-Regel: Seite 2 wird NICHT attempted");
	assert.deepEqual(outcome.notes, [paginationBudgetNote(2, 10, remaining)]);
	assert.match(outcome.notes[0]!, /Seite 2 \(start=10\) übersprungen/);
	assert.match(outcome.notes[0]!, /Restbudget 1500 ms < 2000 ms/);
	// Budget-Skip ist eine echte Teilausfall-Note → degraded (Q2-Semantik).
	assert.equal(classifyStatus(outcome.notes), "degraded");
});

test("R6: runPaginationPages — Budget-Regel mit Fake-Clock: Floor-Grenze", async () => {
	// Genau am Floor (2000 ms) wird noch versucht; danach fällt der
	// Fake-Clock unter den Floor → weitere Seite skippt.
	let remaining = PAGE_BUDGET_FLOOR_MS;
	const outcome = await runPaginationPages({
		pages: 3,
		numResults: 20,
		page1: serp(page1Results()),
		remainingMs: () => remaining,
		loadPage: loader(() => {
			remaining = 100; // nach Seite 2 ist das Budget fast weg
			return serp([raw("b11", "https://example.com/b11")]);
		}),
	});
	assert.equal(outcome.records.length, 1, "Seite 2 attempted (>= Floor)");
	assert.match(outcome.notes[0]!, /Seite 3 \(start=20\) übersprungen/);
	assert.equal(outcome.records[0]?.added, 1);
});

test("R6: runPaginationPages — Page-2+-Fehler degradiert (Note statt Wurf, kein Seite-3-Versuch)", async () => {
	const loaded: number[] = [];
	const tracker = fakeTracker();
	const phases: string[] = [];
	const outcome = await runPaginationPages({
		pages: 3,
		numResults: 20,
		page1: serp(page1Results()),
		remainingMs: () => 10_000,
		tracker,
		notePhase: (name) => { phases.push(name); },
		loadPage: loader((start) => {
			loaded.push(start);
			return new Error("Timeout 3500 ms überschritten");
		}),
	});
	assert.deepEqual(loaded, [10], "pages=3, aber nach Seite-2-Fehler kein Seite-3-Versuch");
	assert.equal(outcome.results.length, 10, "gemergte Seite-1-Ergebnisse bleiben");
	assert.deepEqual(outcome.records, [
		{ page: 2, start: 10, added: 0, error: "Timeout 3500 ms überschritten" },
	]);
	assert.deepEqual(outcome.notes, [
		paginationFailureNote(2, "Timeout 3500 ms überschritten"),
	]);
	assert.equal(classifyStatus(outcome.notes), "degraded", "Degrade-Note → degraded");
	assert.deepEqual(tracker.ends, ["paginate-2+capped"], "capped am Phasen-Ende");
	assert.deepEqual(phases, ["paginate-2"], "deadline.notePhase durchgereicht");
});

test("R6: runPaginationPages — leere Seite 2 (Wall) läuft weiter zu Seite 3", async () => {
	// Der echte Loader (search.ts loadSerpPage) wirft bei 0 Treffern;
	// hier auf Loop-Ebene: added 0, kein Fehler → Seite 3 wird versucht.
	const loaded: number[] = [];
	const outcome = await runPaginationPages({
		pages: 3,
		numResults: 20,
		page1: serp(page1Results()),
		remainingMs: () => 10_000,
		loadPage: loader((start) => {
			loaded.push(start);
			if (start === 10) return serp([]); // Wall: nichts extrahiert
			return serp([raw("c21", "https://example.com/c21")]);
		}),
	});
	assert.deepEqual(loaded, [10, 20], "leere Seite bricht den Loop NICHT ab");
	assert.deepEqual(outcome.records, [
		{ page: 2, start: 10, added: 0 },
		{ page: 3, start: 20, added: 1 },
	]);
	assert.equal(outcome.results.length, 11);
});

test("R6: runPaginationPages — pages=1 läuft nie (Opt-in-Default)", async () => {
	let loads = 0;
	const outcome = await runPaginationPages({
		pages: 1,
		numResults: 20,
		page1: serp(page1Results()),
		remainingMs: () => 10_000,
		loadPage: loader(() => {
			loads++;
			return serp([raw("x", "https://example.com/x")]);
		}),
	});
	assert.equal(loads, 0);
	assert.deepEqual(outcome.records, []);
	assert.deepEqual(outcome.notes, []);
	assert.equal(outcome.results.length, 10);
});

test("R6: runPaginationPages — canary-drift auf Seite 2 propagiert in die Stats", async () => {
	const outcome = await runPaginationPages({
		pages: 2,
		numResults: 20,
		page1: serp(page1Results()),
		remainingMs: () => 10_000,
		loadPage: loader(() => serp([raw("b11", "https://example.com/b11")], "drift")),
	});
	assert.equal(outcome.stats.canary, "drift");
	assert.equal(outcome.stats.entries, 11);
});

// ---------------------------------------------------------------------------
// Integration: gemergte Ergebnisse → mapParsedResults (Positionen ab 1,
// numResults-Slice) — der Pfad hinter assembleResults().
// ---------------------------------------------------------------------------

test("R6: Integration — Merge → mapParsedResults repositioniert + slice", async () => {
	const outcome = await runPaginationPages({
		pages: 2,
		numResults: 20,
		page1: serp(page1Results()),
		remainingMs: () => 10_000,
		loadPage: loader(() =>
			serp([
				// Andere Domain (Domain-Cap 2/domain in applyDomainDedupe):
				// sonst rutschen Seiten-2-Treffer ins Overflow-Ende.
				raw("b11", "https://other.example.org/b11"),
				raw("ohne URL", ""),
			]),
		),
	});
	const mapped = mapParsedResults(outcome.results, 10, new Map());
	assert.equal(mapped.length, 10, "Slice auf numResults");
	assert.deepEqual(
		mapped.map((r) => r.position),
		[1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
		"Positionen neu ab 1",
	);
	// Primärliste (Domain-Cap): a1, a2 (example.com) + b11 (other) + ohne
	// URL — der Seiten-2-Treffer ist mit drin, URL-loser bleibt erhalten.
	const titles = mapped.map((r) => r.title);
	assert.ok(titles.includes("b11"), "Seiten-2-Treffer rutscht mit rein");
	assert.ok(titles.includes("ohne URL"), "URL-loser Treffer bleibt erhalten");
});

test("R6: Integration — Degrade-Note vor buildRunNotes bleibt degraded", () => {
	// Reihenfolge wie assembleResults: Pagination-Notes VOR buildRunNotes.
	const notes = [
		paginationFailureNote(2, "Wall"),
		"3 /goto-Token deferred (Hintergrund-Job)", // reine Info-Note
	];
	assert.equal(classifyStatus(notes), "degraded");
	// Ohne die Pagination-Note blieben nur Deferred-Notes → "ok".
	assert.equal(classifyStatus(notes.slice(1)), "ok");
});

test("R6: SerpPageRecord-Form — Fehler trägt error, Erfolg nicht", () => {
	const ok: SerpPageRecord = { page: 2, start: 10, added: 5 };
	const bad: SerpPageRecord = { page: 2, start: 10, added: 0, error: "Wall" };
	assert.equal("error" in ok, false);
	assert.equal(bad.error, "Wall");
	assert.equal(
		paginationFailureNote(3, "Captcha"),
		"pagination: Seite 3 fehlgeschlagen (Captcha)",
	);
});