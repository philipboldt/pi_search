import { test } from "node:test";
import assert from "node:assert/strict";
import { createDeadline } from "../src/deadline.js";

/**
 * R3: Deadline/budget logic (L4) extracted from googleSearch() into src/deadline.ts.
 * 1:1 semantics tests: remaining budget shrinks, phaseCap = min(natural,
 * remaining), notePhase reports the FIRST phase that overshot the budget
 * (basis of the status note "Deadline erreicht: <Phase> abgeschnitten"),
 * negative/expired budget is reported as exceeded immediately.
 * Runs fully offline (real timers with small amounts).
 */

/** Short real sleep (timer-based, like in the production path). */
function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

test("remainingMs schrumpft mit der Zeit", async () => {
	const deadline = createDeadline(5_000);
	const first = deadline.remainingMs();
	assert.ok(first > 4_800 && first <= 5_000, `Start-Budget: ${first}`);
	await sleep(60);
	const second = deadline.remainingMs();
	assert.ok(second < first, `Budget muss schrumpfen: ${first} -> ${second}`);
	assert.ok(second > first - 1_000, `Budget darf nicht explodieren: ${second}`);
});

test("phaseCap = min(natürliches Budget, Rest-Budget)", async () => {
	const deadline = createDeadline(1_000);
	// Natural smaller than the remainder: natural budget wins.
	assert.equal(deadline.phaseCap(400), 400);
	// Remainder smaller than natural: remaining budget wins (never > remainder).
	const capped = deadline.phaseCap(60_000);
	assert.ok(capped > 0 && capped <= 1_000, `Cap muss aufs Rest-Budget klemmen: ${capped}`);
	// After expiry: cap ≤ 0 (remainder is gone).
	const late = createDeadline(30);
	await sleep(50);
	assert.ok(late.phaseCap(5_000) <= 0, `Cap nach Ablauf ≤ 0: ${late.phaseCap(5_000)}`);
});

test("notePhase meldet die erste Phase, die das Budget überschnitt", async () => {
	const deadline = createDeadline(40);
	assert.equal(deadline.cutPhase, null);
	// Budget still left: the note does not kick in.
	deadline.notePhase("serp-wait");
	assert.equal(deadline.cutPhase, null);
	// Let the budget run over: first noted phase wins.
	await sleep(60);
	assert.ok(deadline.remainingMs() <= 0);
	deadline.notePhase("scroll");
	deadline.notePhase("extract");
	assert.equal(deadline.cutPhase, "scroll", "nur die ERSTE Überschreitung zählt");
});

test("negatives/abgelaufenes Budget wird sofort gemeldet", () => {
	const deadline = createDeadline(-50);
	assert.ok(deadline.remainingMs() <= 0, `Rest ≤ 0: ${deadline.remainingMs()}`);
	assert.ok(deadline.phaseCap(10_000) <= 0);
	deadline.notePhase("connect");
	assert.equal(deadline.cutPhase, "connect");
	// Exactly zero remainder also counts as exceeded (<= 0).
	const zero = createDeadline(0);
	zero.notePhase("serp-wait");
	assert.equal(zero.cutPhase, "serp-wait");
});