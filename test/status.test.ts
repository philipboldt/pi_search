/**
 * S1/V1 tests for src/status.ts (SSOT of the Q2 status semantics,
 * plan-refactor-v2.md):
 *  - GOTO_DEFERRED_NOTE_RE: matches exactly the deferred info notes
 *    (singular + plural); real partial-failure notes must NOT slip into
 *    the pattern (anchored regex).
 *  - classifyStatus(): [] → ok; deferred-only → ok; + real note →
 *    degraded; deferred + engine-failure note → degraded.
 *  - smoothStatus() / smoothEngines(): cache-hit smoothing —
 *    undefined passed through, deferred-only-degraded → ok, real notes
 *    stay, notes array is copied (no mutation of the input).
 *  - note builders: deliver exactly the strings that the
 *    GOTO_DEFERRED_NOTE_RE family + orchestrateEngines produce.
 *  - buildRunNotes() (S2/V2): the note arithmetic from assembleResults —
 *    table case per note individually + combos, exact strings + order
 *    (parity with the old assembleResults arithmetic; reference: the
 *    q2-deferred-honesty notes).
 * Patterns like test/q2-deferred-honesty.test.ts (tsx --test, no browser).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
	GOTO_DEFERRED_NOTE_RE,
	classifyStatus,
	smoothStatus,
	smoothEngines,
	buildRunNotes,
	deferredNote,
	unresolvedGotoNote,
	droppedNote,
	deadlineCutNote,
	engineFailureNote,
	type RunNotesInput,
} from "../src/status.js";
import type { EngineSearchSection } from "../src/types.js";

const DEFERRED_SINGULAR = "1 /goto-Token deferred (Hintergrund-Job)";
const DEFERRED_PLURAL = "2 /goto-Tokens deferred (Hintergrund-Job)";
const UNRESOLVED_NOTE = "2 /goto-URL(s) nicht auflösbar (cite-Fallback)";
const DROPPED_NOTE = "3 Treffer ohne auflösbare URL verworfen";
const DEADLINE_NOTE = "Deadline erreicht: goto-phase1 abgeschnitten";
const ENGINE_FAILURE_NOTE = "duckduckgo: Anomaly-Challenge (HTTP 202)";
const DRIFT_NOTE = "Selector-Drift: keine yuRUbf/UWckNb-Anker mehr (Pass-2-Fallback aktiv) – Parser-Selectoren prüfen!";

// ---------------------------------------------------------------------------
// Regex — one source of the deferred info note
// ---------------------------------------------------------------------------

test("status: GOTO_DEFERRED_NOTE_RE matcht Singular UND Plural", () => {
	assert.ok(GOTO_DEFERRED_NOTE_RE.test(DEFERRED_SINGULAR), "Singular");
	assert.ok(GOTO_DEFERRED_NOTE_RE.test(DEFERRED_PLURAL), "Plural");
	assert.ok(GOTO_DEFERRED_NOTE_RE.test(deferredNote(1)));
	assert.ok(GOTO_DEFERRED_NOTE_RE.test(deferredNote(7)));
});

test("status: GOTO_DEFERRED_NOTE_RE matcht fremde Notes NICHT", () => {
	assert.ok(!GOTO_DEFERRED_NOTE_RE.test(DEADLINE_NOTE), "Deadline-Note");
	assert.ok(!GOTO_DEFERRED_NOTE_RE.test(ENGINE_FAILURE_NOTE), "Engine-Failure-Note");
	assert.ok(!GOTO_DEFERRED_NOTE_RE.test(DROPPED_NOTE), "dropped-Note");
	assert.ok(!GOTO_DEFERRED_NOTE_RE.test(UNRESOLVED_NOTE), "unresolved-Note");
	assert.ok(!GOTO_DEFERRED_NOTE_RE.test(DRIFT_NOTE), "canary-drift-Note");
	// Prefix/suffix tricks don't count (anchored regex).
	assert.ok(!GOTO_DEFERRED_NOTE_RE.test(`Hinweis: ${DEFERRED_PLURAL}`));
	assert.ok(!GOTO_DEFERRED_NOTE_RE.test(`${DEFERRED_PLURAL} (ungefähr)`));
});

// ---------------------------------------------------------------------------
// classifyStatus — deferred-only stays "ok"
// ---------------------------------------------------------------------------

test("status: classifyStatus [] → ok; deferred-only → ok", () => {
	assert.equal(classifyStatus([]), "ok", "leere Notes → ok");
	assert.equal(classifyStatus([DEFERRED_SINGULAR]), "ok");
	assert.equal(classifyStatus([DEFERRED_PLURAL]), "ok");
	assert.equal(
		classifyStatus([DEFERRED_SINGULAR, DEFERRED_PLURAL]),
		"ok",
		"mehrere deferred-Notes → ok",
	);
});

test("status: classifyStatus deferred + echte Note → degraded", () => {
	assert.equal(
		classifyStatus([DEFERRED_PLURAL, DEADLINE_NOTE]),
		"degraded",
		"deferred + Deadline-Note",
	);
	assert.equal(
		classifyStatus([ENGINE_FAILURE_NOTE, DEFERRED_SINGULAR]),
		"degraded",
		"deferred + Engine-Failure-Note (Reihenfolge egal)",
	);
	assert.equal(classifyStatus([DRIFT_NOTE]), "degraded");
	assert.equal(classifyStatus([DROPPED_NOTE]), "degraded");
	assert.equal(classifyStatus([UNRESOLVED_NOTE]), "degraded");
});

// ---------------------------------------------------------------------------
// smoothStatus — cache-hit smoothing (top-level)
// ---------------------------------------------------------------------------

test("status: smoothStatus undefined → undefined (alte Snapshots)", () => {
	assert.equal(smoothStatus(undefined), undefined);
});

test("status: smoothStatus deferred-only-degraded → ok (Notes bleiben)", () => {
	assert.deepEqual(
		smoothStatus({ level: "ok", notes: [] }),
		{ level: "ok", notes: [] },
		"ok bleibt ok",
	);
	assert.deepEqual(
		smoothStatus({ level: "degraded", notes: [DEFERRED_PLURAL] }),
		{ level: "ok", notes: [DEFERRED_PLURAL] },
		"deferred-only geglättet, Info-Note bleibt sichtbar",
	);
});

test("status: smoothStatus degraded mit echter Note bleibt degraded", () => {
	const smoothed = smoothStatus({
		level: "degraded",
		notes: [DEFERRED_PLURAL, ENGINE_FAILURE_NOTE],
	});
	assert.equal(smoothed?.level, "degraded");
	assert.equal(smoothed?.notes.length, 2);
});

test("status: smoothStatus kopiert das Notes-Array (keine Mutation)", () => {
	const src = { level: "degraded" as const, notes: [DEFERRED_SINGULAR] };
	const out = smoothStatus(src);
	assert.notEqual(out?.notes, src.notes, "Notes-Array ist eine Kopie");
	assert.deepEqual(src.notes, [DEFERRED_SINGULAR], "Input unverändert");
	// The smoothing itself mutates nothing either.
	const input = { level: "degraded" as const, notes: [DEFERRED_PLURAL] };
	smoothStatus(input);
	assert.deepEqual(input, { level: "degraded", notes: [DEFERRED_PLURAL] });
});

// ---------------------------------------------------------------------------
// smoothEngines — cache-hit smoothing of the sections
// ---------------------------------------------------------------------------

function section(status: EngineSearchSection["status"]): EngineSearchSection {
	return {
		results: [{ position: 1, title: "X", url: "https://x.example/1", snippet: "…" }],
		status,
		phaseTimings: [{ name: "navigate", ms: 1 }],
		wallTimeMs: 10,
	};
}

test("status: smoothEngines Sektionen mitgeglättet; unbekannte Formen überleben", () => {
	assert.equal(smoothEngines(undefined), undefined, "alte Snapshots ohne engines");

	const smoothed = smoothEngines({
		google: section({ level: "degraded", notes: [DEFERRED_PLURAL] }),
		duckduckgo: section({ level: "degraded", notes: [DRIFT_NOTE] }),
	});
	assert.equal(smoothed?.google?.status.level, "ok", "deferred-only-Sektion geglättet");
	assert.deepEqual(smoothed?.google?.status.notes, [DEFERRED_PLURAL], "Info-Note bleibt");
	assert.equal(smoothed?.duckduckgo?.status.level, "degraded", "echte Note bleibt degraded");
	// Remaining fields untouched (spread stays intact).
	assert.equal(smoothed?.google?.results.length, 1);
	assert.equal(smoothed?.google?.wallTimeMs, 10);
	// Missing/empty sections survive (Partial<Record<…>> semantics).
	const sparse = smoothEngines({ google: section({ level: "ok", notes: [] }) });
	assert.equal(sparse?.google?.status.level, "ok");
	assert.equal(sparse?.duckduckgo, undefined, "nicht gefahrene Engine bleibt weg");
});

// ---------------------------------------------------------------------------
// Note builders — exactly the existing strings
// ---------------------------------------------------------------------------

test("status: Note-Builder liefern die bestehenden Note-Templates", () => {
	// The template always uses the singular word (regex covers „(s)?").
	assert.equal(deferredNote(1), DEFERRED_SINGULAR);
	assert.equal(deferredNote(3), "3 /goto-Token deferred (Hintergrund-Job)");
	assert.ok(GOTO_DEFERRED_NOTE_RE.test(deferredNote(3)));
	assert.equal(unresolvedGotoNote(2), UNRESOLVED_NOTE);
	assert.equal(droppedNote(3), DROPPED_NOTE);
	assert.equal(deadlineCutNote("goto-phase1"), DEADLINE_NOTE);
	assert.equal(engineFailureNote("duckduckgo", "Anomaly-Challenge (HTTP 202)"), ENGINE_FAILURE_NOTE);
	// Builder ↔ regex consistency: deferred notes match the SSOT pattern.
	assert.ok(GOTO_DEFERRED_NOTE_RE.test(deferredNote(5)));
});

// ---------------------------------------------------------------------------
// buildRunNotes (S2/V2) — the note arithmetic of the Google run, browser-free.
// Parity with the old assembleResults arithmetic: exact strings +
// order (deadline → deferred → unresolved → dropped → canary).
// ---------------------------------------------------------------------------

/** Null input: no partial failure, no notes. */
function notesInput(overrides: Partial<RunNotesInput> = {}): RunNotesInput {
	return {
		gotoHrefs: [],
		gotoResolved: 0,
		gotoPending: 0,
		dropped: 0,
		canaryDrift: false,
		...overrides,
	};
}

test("buildRunNotes: nullInputs → keine Notes", () => {
	assert.deepEqual(buildRunNotes(notesInput()), []);
	// Explicitly empty all optional fields — same result.
	assert.deepEqual(buildRunNotes({ cutPhase: null, ...notesInput() }), []);
});

test("buildRunNotes: cutPhase → Deadline-Note", () => {
	assert.deepEqual(
		buildRunNotes(notesInput({ cutPhase: "goto-phase1" })),
		[DEADLINE_NOTE],
	);
});

test("buildRunNotes: deferred-only → reine Info-Note", () => {
	assert.deepEqual(
		buildRunNotes(notesInput({ gotoPending: 2 })),
		[deferredNote(2)],
		"2 Tokens (Template nutzt immer das Singular-Wort 'Token')",
	);
	assert.deepEqual(
		buildRunNotes(notesInput({ gotoPending: 1 })),
		[DEFERRED_SINGULAR],
		"Singular (1 Token)",
	);
	// Q2: deferred-only → classifyStatus stays "ok".
	assert.equal(classifyStatus(buildRunNotes(notesInput({ gotoPending: 2 }))), "ok");
});

test("buildRunNotes: unresolved-Rechnung (dedupliziert, pending zählt nicht mit)", () => {
	// 2 unique hrefs, nothing resolved, nothing pending → 2 failed.
	assert.deepEqual(
		buildRunNotes(notesInput({ gotoHrefs: ["/goto/a", "/goto/b"] })),
		[UNRESOLVED_NOTE],
	);
	// Dedupe: [a, a, b] → 2 unique; 1 resolved → 1 failed.
	assert.deepEqual(
		buildRunNotes(notesInput({ gotoHrefs: ["/goto/a", "/goto/a", "/goto/b"], gotoResolved: 1 })),
		["1 /goto-URL(s) nicht auflösbar (cite-Fallback)"],
	);
	// Q2: everything except instant-302 AND deferred = failed.
	// 3 unique, 0 resolved, 2 pending → 1 failed.
	assert.deepEqual(
		buildRunNotes(notesInput({ gotoHrefs: ["/goto/a", "/goto/b", "/goto/c"], gotoPending: 2 })),
		[deferredNote(2), "1 /goto-URL(s) nicht auflösbar (cite-Fallback)"],
	);
	// 3 unique, 0 resolved, 3 pending → 0 failed → only deferred.
	assert.deepEqual(
		buildRunNotes(notesInput({
			gotoHrefs: ["/goto/a", "/goto/b", "/goto/c"],
			gotoPending: 3,
		})),
		[deferredNote(3)],
	);
});

test("buildRunNotes: dropped → Verwerfungs-Note", () => {
	assert.deepEqual(
		buildRunNotes(notesInput({ dropped: 3 })),
		[DROPPED_NOTE],
	);
});

test("buildRunNotes: canary drift → Drift-Note", () => {
	assert.deepEqual(
		buildRunNotes(notesInput({ canaryDrift: true })),
		[DRIFT_NOTE],
	);
	// canaryDrift false (default) → no note (covered in nullInputs).
});

test("buildRunNotes: Kombi deferred + dropped", () => {
	assert.deepEqual(
		buildRunNotes(notesInput({ gotoPending: 2, dropped: 3 })),
		[deferredNote(2), DROPPED_NOTE],
		"deferred zuerst (bestehende Reihenfolge)",
	);
});

test("buildRunNotes: cutPhase + alles → exakte Reihenfolge", () => {
	// Parity with the old assembleResults arithmetic:
	// deadline → deferred → unresolved → dropped → canary-drift.
	assert.deepEqual(
		buildRunNotes(notesInput({
			cutPhase: "extract",
			gotoHrefs: ["/goto/a", "/goto/b", "/goto/c"],
			gotoResolved: 0,
			gotoPending: 1,
			dropped: 3,
			canaryDrift: true,
		})),
		[
			"Deadline erreicht: extract abgeschnitten",
			DEFERRED_SINGULAR,
			UNRESOLVED_NOTE,
			DROPPED_NOTE,
			DRIFT_NOTE,
		],
	);
});