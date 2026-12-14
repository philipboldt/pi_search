import { test } from "node:test";
import assert from "node:assert/strict";
import { createDeadline } from "../src/deadline.js";

/**
 * R3: Deadline-/Budget-Logik (L4) aus googleSearch() in src/deadline.ts.
 * 1:1-Semantik-Tests: Rest-Budget schrumpft, phaseCap = min(natürlich,
 * Rest), notePhase meldet die ERSTE Phase, die das Budget überschnitt
 * (Basis der Status-Note "Deadline erreicht: <Phase> abgeschnitten"),
 * negatives/abgelaufenes Budget wird sofort als überschritten gemeldet.
 * Läuft komplett offline (Echt-Timer mit kleinen Beträgen).
 */

/** Kurzer Echt-Schlaf (Timer-basiert, wie im Production-Pfad). */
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
	// Natürlich kleiner als der Rest: natürliches Budget gewinnt.
	assert.equal(deadline.phaseCap(400), 400);
	// Rest kleiner als natürlich: Rest-Budget gewinnt (nie > Rest).
	const capped = deadline.phaseCap(60_000);
	assert.ok(capped > 0 && capped <= 1_000, `Cap muss aufs Rest-Budget klemmen: ${capped}`);
	// Nach Ablauf: Cap ≤ 0 (Rest ist weg).
	const late = createDeadline(30);
	await sleep(50);
	assert.ok(late.phaseCap(5_000) <= 0, `Cap nach Ablauf ≤ 0: ${late.phaseCap(5_000)}`);
});

test("notePhase meldet die erste Phase, die das Budget überschnitt", async () => {
	const deadline = createDeadline(40);
	assert.equal(deadline.cutPhase, null);
	// Noch Budget übrig: Notierung greift nicht.
	deadline.notePhase("serp-wait");
	assert.equal(deadline.cutPhase, null);
	// Budget überlaufen lassen: erste Notierte gewinnt.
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
	// Auch exakt null Rest gilt als überschritten (<= 0).
	const zero = createDeadline(0);
	zero.notePhase("serp-wait");
	assert.equal(zero.cutPhase, "serp-wait");
});