import { test } from "node:test";
import assert from "node:assert/strict";
import { makeStep, raceAbort, sleep } from "../src/runtime.js";
import { GoogleSearchError } from "../src/errors.js";

/**
 * S5/V5: browser-/playwright-freie Laufzeit-Helfer aus src/runtime.ts
 * (Rand-Duplikate aus broker.ts/resolveGoto.ts/duckduckgo.ts und die
 * step-Closures aus search.ts/aiSearch.ts/duckduckgo.ts zusammengezogen).
 * Reine Semantik-Tests ohne Browser:
 *  - sleep: Aufräumen nach ms, Signal-Abbruch (vorab + während),
 *  - raceAbort: fulfilled-Pfad, Abbruch → GoogleSearchError, ohne Signal
 *    durchgereicht,
 *  - makeStep: onProgress-Meldung, Abbruch → Wurf ("Abgebrochen (Signal)."),
 *    ohne Signal keine Abbruchprüfung.
 */

/** Kurzer Echt-Schlaf (Timer-basiert, wie im Production-Pfad). */
function sleepMs(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------------------------------------------------------------------------
// sleep()
// ---------------------------------------------------------------------------

test("sleep: löst nach ms auf und meldet \"done\"", async () => {
	const started = Date.now();
	const outcome = await sleep(40);
	assert.equal(outcome, "done");
	assert.ok(Date.now() - started >= 30, "sollte wirklich ~40 ms gewartet haben");
});

test("sleep: bereits abgebrochenes Signal → sofort \"aborted\"", async () => {
	const controller = new AbortController();
	controller.abort();
	const started = Date.now();
	const outcome = await sleep(5_000, controller.signal);
	assert.equal(outcome, "aborted");
	assert.ok(Date.now() - started < 100, "darf nicht die volle Dauer warten");
});

test("sleep: Abbruch während des Schlafs → frühes \"aborted\"", async () => {
	const controller = new AbortController();
	const pending = sleep(5_000, controller.signal);
	const started = Date.now();
	setTimeout(() => controller.abort(), 30);
	const outcome = await pending;
	assert.equal(outcome, "aborted");
	assert.ok(Date.now() - started < 1_000, "sollte beim Abort früh auflösen");
});

test("sleep: ohne Signal wartet es die volle Dauer (broker-Poll-Semantik)", async () => {
	const outcome = await sleep(20);
	assert.equal(outcome, "done");
});

// ---------------------------------------------------------------------------
// raceAbort()
// ---------------------------------------------------------------------------

test("raceAbort: erfüllte Promise wird durchgereicht", async () => {
	const controller = new AbortController();
	const value = await raceAbort(Promise.resolve("ok"), controller.signal);
	assert.equal(value, "ok");
});

test("raceAbort: ohne Signal wird die Promise 1:1 durchgereicht", async () => {
	const value = await raceAbort(Promise.resolve(42));
	assert.equal(value, 42);
});

test("raceAbort: bereits abgebrochenes Signal → reject mit GoogleSearchError", async () => {
	const controller = new AbortController();
	controller.abort();
	await assert.rejects(
		() => raceAbort(new Promise<string>(() => {}), controller.signal),
		(err: unknown) => {
			assert.ok(err instanceof GoogleSearchError);
			assert.equal(err.message, "Abgebrochen (Signal).");
			return true;
		},
	);
});

test("raceAbort: Abbruch während der Fahrt → reject, Page-Promise läuft weiter", async () => {
	const controller = new AbortController();
	let settled = false;
	const slow = new Promise<string>((resolve) => {
		setTimeout(() => {
			settled = true;
			resolve("spaet");
		}, 50);
	});
	const pending = raceAbort(slow, controller.signal);
	setTimeout(() => controller.abort(), 10);
	await assert.rejects(
		() => pending,
		(err: unknown) => {
			assert.ok(err instanceof GoogleSearchError);
			assert.equal(err.message, "Abgebrochen (Signal).");
			return true;
		},
	);
	// Die unterliegende Promise lebt weiter (wie eine goto-Promise im finally).
	await slow;
	assert.ok(settled);
});

test("raceAbort: abgelehnte Promise ohne Abbruch propagiert den Fehler", async () => {
	const controller = new AbortController();
	await assert.rejects(
		() => raceAbort(Promise.reject(new Error("boom")), controller.signal),
		/boom/,
	);
});

// ---------------------------------------------------------------------------
// makeStep()
// ---------------------------------------------------------------------------

test("makeStep: meldet jeden Schritt per onProgress", () => {
	const seen: string[] = [];
	const step = makeStep({ onProgress: (msg) => seen.push(msg) });
	step("eins");
	step("zwei");
	assert.deepEqual(seen, ["eins", "zwei"]);
});

test("makeStep: ohne onProgress/signal kein Side-Effect", () => {
	const step = makeStep({});
	step("egal"); // wirft/nichts
});

test("makeStep: bereits abgebrochenes Signal → throw GoogleSearchError", () => {
	const controller = new AbortController();
	controller.abort();
	const step = makeStep({ onProgress: () => {}, signal: controller.signal });
	assert.throws(
		() => step("stopp"),
		(err: unknown) => {
			assert.ok(err instanceof GoogleSearchError);
			assert.equal(err.message, "Abgebrochen (Signal).");
			return true;
		},
	);
});

test("makeStep: Abbruch nach der ersten Meldung fliegt erst beim nächsten Schritt", () => {
	const controller = new AbortController();
	const step = makeStep({ signal: controller.signal });
	step("erste"); // nicht abgebrochen
	controller.abort();
	assert.throws(() => step("zweite"), GoogleSearchError);
});

test("makeStep: Signal nur für Prüfung, onProgress läuft vor dem Wurf", () => {
	const controller = new AbortController();
	const seen: string[] = [];
	const step = makeStep({ onProgress: (msg) => seen.push(msg), signal: controller.signal });
	controller.abort();
	// Meldung geht raus, DANN wird der Abbruch geprüft (Reihenfolge wie im Original).
	assert.throws(() => step("finale"), GoogleSearchError);
	assert.deepEqual(seen, ["finale"]);
});

// Sanity: sleepMs-Helfer bleibt benutzbar (keine ungenutzte-Definition-Falle).
test("Helfer: sleepMs auflösbar", async () => {
	await sleepMs(1);
	assert.ok(true);
});