/**
 * Reset-Semantik von src/state.ts (R6):
 *  - Cold-Start-Flag: Default false, Setter wirkt, Reset stellt her.
 *  - Shutdown-Hooks: erste Registrierung wirkt, Doppel-Registrierung ist
 *    ein No-Op (Listener-Count unverändert), Reset entfernt die Listener
 *    (removeListener) UND das Idempotenz-Flag (Neu-Registrierung möglich).
 *  - Idle-Close-Timer: Reset/arm verwerfen den laufenden Timer (mit
 *    gemockten Timers prüfbar, ohne echte Wartezeit).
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

// Jeder Test startet aus dem Grundzustand und räumt nach sich selbst auf
// (Reset-Semantik ist genau das, was hier getestet wird).
test.beforeEach(() => resetStateForTests());
test.afterEach(() => resetStateForTests());

test("Cold-Flag: Default false, Setter wirkt, Reset stellt her", () => {
	assert.equal(brokerWasCold(), false, "Default ist warm");
	setBrokerWasCold(true);
	assert.equal(brokerWasCold(), true, "Setter true wirkt");
	setBrokerWasCold(false);
	assert.equal(brokerWasCold(), false, "Setter false wirkt");
	// Reset von true aus: Flag muss zurück.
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

	// Zweite Registrierung (anderer Callback): No-Op — sonst liefen bei
	// Prozessende mehrere closeBrowser-Cleanups parallel.
	registerShutdownHooks(() => {
		cleanups += 100; // würde beim Auslösen auffallen
	});
	assert.equal(process.listenerCount("beforeExit"), beforeExitBefore + 1);
	assert.equal(process.listenerCount("SIGINT"), sigintBefore + 1);

	// Reset: Listener weg, Idempotenz-Flag resettet.
	resetStateForTests();
	assert.equal(process.listenerCount("beforeExit"), beforeExitBefore);
	assert.equal(process.listenerCount("SIGINT"), sigintBefore);

	// Nach dem Reset registriert again wieder (Neu-Registrierung möglich).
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

		// Sanity: armer Timer läuft und feuert nach Delay.
		armIdleClose(schedule);
		timers.tick(1_000);
		assert.equal(fired, true, "gearmter Timer feuert");

		// Reset verwirft den offenen Timer (vor dem Führen).
		fired = false;
		armIdleClose(schedule);
		resetStateForTests();
		timers.tick(5_000);
		assert.equal(fired, false, "Reset hat den Timer geräumt");

		// clearIdleClose tut dasselbe.
		fired = false;
		armIdleClose(schedule);
		clearIdleClose();
		timers.tick(5_000);
		assert.equal(fired, false, "clearIdleClose hat den Timer geräumt");

		// arm ersetzt einen vorhandenen Timer (kein Doppel-Timer).
		fired = false;
		armIdleClose(schedule);
		armIdleClose(schedule);
		timers.tick(1_000);
		assert.equal(fired, true, "der zweite Timer feuert (erster wurde ersetzt)");
	} finally {
		timers.reset();
	}
});