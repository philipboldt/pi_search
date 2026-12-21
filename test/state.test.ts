/**
 * Reset semantics of src/state.ts (R6):
 *  - Cold-start flag: default false, setter works, reset restores it.
 *  - Shutdown hooks: first registration takes effect, duplicate
 *    registration is a no-op (listener count unchanged); reset removes the
 *    listeners (removeListener) AND the idempotency flag (re-registration).
 *  - Idle-close timer: reset/clear discard the running timer (verifiable
 *    with mocked timers, without real wait time).
 */
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import {
	brokerWasCold,
	setBrokerWasCold,
	registerShutdownHooks,
	armIdleClose,
	clearIdleClose,
	resetStateForTests,
} from "../src/state.js";

// Every test starts from the base state and cleans up after itself
// (reset semantics are exactly what is tested here).
test.beforeEach(() => resetStateForTests());
test.afterEach(() => resetStateForTests());

test("Cold-Flag: Default false, Setter wirkt, Reset stellt her", () => {
	assert.equal(brokerWasCold(), false, "Default ist warm");
	setBrokerWasCold(true);
	assert.equal(brokerWasCold(), true, "Setter true wirkt");
	setBrokerWasCold(false);
	assert.equal(brokerWasCold(), false, "Setter false wirkt");
	// Reset from true: the flag must go back.
	setBrokerWasCold(true);
	resetStateForTests();
	assert.equal(brokerWasCold(), false, "Reset stellt das Flag her");
});

test("Shutdown-Hooks: Doppel-Registrierung idempotent, Reset räumt ab", () => {
	const beforeExitBefore = process.listenerCount("beforeExit");
	const sigintBefore = process.listenerCount("SIGINT");
	let cleanups = 0;
	const cleanup = () => {
		cleanups += 1;
	};

	registerShutdownHooks(cleanup);
	assert.equal(process.listenerCount("beforeExit"), beforeExitBefore + 1);
	assert.equal(process.listenerCount("SIGINT"), sigintBefore + 1);

	// Second registration (different callback): no-op — otherwise several
	// closeBrowser cleanups would have run in parallel at process exit.
	registerShutdownHooks(() => {
		cleanups += 100; // would be noticeable when it fires
	});
	assert.equal(process.listenerCount("beforeExit"), beforeExitBefore + 1);
	assert.equal(process.listenerCount("SIGINT"), sigintBefore + 1);

	// Reset: listeners gone, idempotency flag reset.
	resetStateForTests();
	assert.equal(process.listenerCount("beforeExit"), beforeExitBefore);
	assert.equal(process.listenerCount("SIGINT"), sigintBefore);

	// After the reset it registers again (re-registration possible).
	registerShutdownHooks(cleanup);
	assert.equal(process.listenerCount("SIGINT"), sigintBefore + 1);
	assert.equal(cleanups, 0, "Cleanup hat während der Tests nicht ausgelöst");
});

test("Idle-Close-Timer: Reset/clear verwerfen den laufenden Timer", () => {
	const timers = mock.timers;
	timers.enable({ apis: ["setTimeout"] });
	try {
		let fired = false;
		const schedule = () =>
			setTimeout(() => {
				fired = true;
			}, 1_000);

		// Sanity: armed timer runs and fires after the delay.
		armIdleClose(schedule);
		timers.tick(1_000);
		assert.equal(fired, true, "gearmter Timer feuert");

		// Reset discards the open timer (before it fires).
		fired = false;
		armIdleClose(schedule);
		resetStateForTests();
		timers.tick(5_000);
		assert.equal(fired, false, "Reset hat den Timer geräumt");

		// clearIdleClose does the same.
		fired = false;
		armIdleClose(schedule);
		clearIdleClose();
		timers.tick(5_000);
		assert.equal(fired, false, "clearIdleClose hat den Timer geräumt");

		// arm replaces an existing timer (no double timer).
		fired = false;
		armIdleClose(schedule);
		armIdleClose(schedule);
		timers.tick(1_000);
		assert.equal(fired, true, "der zweite Timer feuert (erster wurde ersetzt)");
	} finally {
		timers.reset();
	}
});