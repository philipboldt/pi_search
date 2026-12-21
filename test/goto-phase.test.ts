/**
 * Unit tests for resolveGotoPhase() (V3, src/goto.ts) — the Q2 scope
 * split without network: fetch/resolveGotoTargets only runs in the branch
 * phase1Answered.length > 0; here the three fetch-free paths are covered
 * (empty hrefs, budget exhausted, numResults=0 → everything deferred). The
 * fetch-bearing branch is covered by the existing tests
 * (q2-deferred-honesty: phase1CandidateHrefs/resolveGotoTargets) +
 * test:live.
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
	resolveGotoPhase, phase1CandidateHrefs, NUM_RESULTS_MAX, GOTO_PHASE1_CAP_MS,
} from "../src/goto.js";
import { ABORTED_HELD_FALLBACK_MS } from "../src/resolveGoto.js";

const HREFS = [
	"/goto?url=CAESa", "/goto?url=CAESb", "/goto?url=CAESc", "/goto?url=CAESd",
];

describe("resolveGotoPhase: fetch-freie Pfade", () => {
	test("keine Hrefs → leeres Ergebnis (kein pending)", async () => {
		const res = await resolveGotoPhase({
			gotoHrefs: [], numResults: 10, budgetMs: 5_000, capMs: GOTO_PHASE1_CAP_MS,
		});
		assert.deepEqual(res.hrefs, []);
		assert.equal(res.map.size, 0);
		assert.deepEqual(res.resolved, { map: new Map(), pending: [] });
	});

	test("Budget aufgebraucht (budgetMs <= 0) → alle Tokens als pending (Fallback-Reifezeit)", async () => {
		const before = Date.now();
		const res = await resolveGotoPhase({
			gotoHrefs: HREFS, numResults: 10, budgetMs: 0, capMs: GOTO_PHASE1_CAP_MS,
		});
		assert.deepEqual(res.hrefs, HREFS);
		assert.equal(res.map.size, 0);
		assert.equal(res.resolved.pending.length, HREFS.length);
		for (const p of res.resolved.pending) {
			assert.ok(HREFS.includes(p.href));
			// Fallback maturity time (ABORTED_HELD_FALLBACK_MS) from now on.
			assert.ok(
				p.dueAt >= before + ABORTED_HELD_FALLBACK_MS
				&& p.dueAt <= Date.now() + ABORTED_HELD_FALLBACK_MS,
			);
		}
	});

	test("numResults = 0 → Phase-1-Scope leer, alle unique Hrefs deferred (Dedupe greift)", async () => {
		// Duplicate in the input hrefs: abortedGotoPending dedupes itself.
		const res = await resolveGotoPhase({
			gotoHrefs: [...HREFS, HREFS[0]!], numResults: 0,
			budgetMs: 5_000, capMs: GOTO_PHASE1_CAP_MS,
		});
		assert.deepEqual(res.hrefs, [...HREFS, HREFS[0]!]);
		assert.equal(res.map.size, 0);
		assert.deepEqual(
			res.resolved.pending.map((p) => p.href),
			HREFS,
			"Scope-Split: ohne Phase-1-Scope gehen alle unique Hrefs deferred",
		);
	});

	test("negative Rest-Budget behaves wie aufgebraucht", async () => {
		const res = await resolveGotoPhase({
			gotoHrefs: HREFS, numResults: 10, budgetMs: -1, capMs: GOTO_PHASE1_CAP_MS,
		});
		assert.equal(res.resolved.pending.length, HREFS.length);
	});
});

describe("Konstanten (V3-Migration)", () => {
	test("NUM_RESULTS_MAX 20, GOTO_PHASE1_CAP_MS 5_000", () => {
		assert.equal(NUM_RESULTS_MAX, 20);
		assert.equal(GOTO_PHASE1_CAP_MS, 5_000);
	});
	test("phase1CandidateHrefs: unique + Slice (1:1-Verhalten aus search.ts)", () => {
		assert.deepEqual(phase1CandidateHrefs(HREFS, 2), HREFS.slice(0, 2));
		assert.deepEqual(phase1CandidateHrefs([...HREFS, HREFS[0]!], 10), HREFS);
	});
});