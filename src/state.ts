/**
 * Modul-State (R6): explizites Bündel der prozessweiten Flags und
 * Lifecycle-Hooks, die vorher als Modul-Globals verstreut waren.
 *
 * Vor R6 lebten diese Zustände versteckt in ihren Fachmodulen:
 *  - das Cold-Start-Flag in browser.ts (`coldStart`),
 *  - die Shutdown-Hook-Registration in search.ts (`registerShutdownHooks`),
 *  - der Idle-Close-Timer-Handle in browser.ts (`idleTimer`).
 * Keiner davon hatte eine Reset-Semantik — Tests, die einen dieser Zustände
 * anfasst, würden ihn ins nächste Testfile (gleicher Prozess) mitgerissen.
 * state.ts bündelt GENAU diese Lifecycle-Teile, nicht mehr:
 *
 *  - Cold-Start-Flag — `brokerWasCold()` / `setBrokerWasCold()`.
 *    Schreibt browser.ts (acquireContext: Broker-Spawn oder Local-Launch-
 *    Fallback ⇒ cold; closeBrowser ⇒ false). Lesen search.ts/aiSearch.ts,
 *    um throttleSearch() und das Warmup zu gaten.
 *  - Shutdown-Hooks — `registerShutdownHooks(cleanup)`. Registriert von den
 *    CLI-/Tool-Einstiegsstellen (test/live.ts, tools/bench-latency.ts, …)
 *    über die Dünnschicht in search.ts, die den Cleanup-Callback (closeBrowser)
 *    hereinreicht — state.ts kennt den Browser also nicht (kein Import-
 *    Zyklus browser.ts ⇄ state.ts). Idempotent: nur die ERSTE Registrierung
 *    wirkt, weitere Aufrufe sind No-Ops.
 *  - Idle-Close-Timer-Handle — `armIdleClose(schedule)` / `clearIdleClose()`.
 *    browser.ts liefert die Schedule-Fabrik (Delay + closeBrowser-Closure),
 *    state.ts besitzt nur den Handle (Clear, unref, Reset). Der Timer-
 *    Lifecycle selbst (wann neu gescheduled) bleibt Sache von browser.ts.
 *
 * Bewusst NICHT hier: die Deferred-Job-Registry. Die bleibt Inhaber in
 * deferred.ts (R3) — state.ts übernimmt nur die Lifecycle-Teile, keine
 * Registry, und suchet sie auch nicht an.
 *
 * Test-Reset-Semantik (`resetStateForTests()`):
 *  - Cold-Flag ⇒ false, Idle-Timer ⇒ clearTimeout + Handle null.
 *  - Shutdown-Hooks: registriert werden NIE beim Import, sondern erst beim
 *    ersten `registerShutdownHooks()`-Aufruf, und jeder Listener ist eine
 *    benannte Funktion, die in `shutdownListeners` Buch hält. Der Reset
 *    entfernt sie per `process.removeListener()` (funktioniert auch für
 *    `process.once`-Listener) und resettet das Idempotenz-Flag — ein
 *    danach erneutes Registrieren funktioniert wieder.
 */

/**
 * Cold-Start-Flag: true, wenn der aktuelle Browser frisch aufgesetzt wurde
 * (Daemon per ensureBroker() gespawned oder Local-Launch-Fallback).
 * writer: browser.ts; reader: search.ts / aiSearch.ts (via Re-Export).
 */
let coldStart = false;

/** War der aktuelle Browser ein Cold-Start? (siehe Modul-TSDoc). */
export function brokerWasCold(): boolean {
	return coldStart;
}

/** Cold-Start-Flag setzen (browser.ts: acquireContext / closeBrowser). */
export function setBrokerWasCold(cold: boolean): void {
	coldStart = cold;
}

/**
 * Idle-Close-Timer-Handle. Inhaber des Timers ist browser.ts (dort lebt
 * IDLE_CLOSE_MS und die closeBrowser-Closure); state.ts verwaltet nur den
 * Handle, damit der Reset ihn gefahrlos leeren kann.
 */
let idleTimer: NodeJS.Timeout | null = null;

/**
 * Idle-Close-Timer (neu) armen: vorhandenen Timer verwerfen, den neuen der
 * `schedule`-Fabrik setzen und unref'en (darf den Prozess-Exit nicht
 * aufhalten).
 */
export function armIdleClose(schedule: () => NodeJS.Timeout): void {
	clearIdleClose();
	idleTimer = schedule();
	idleTimer.unref?.();
}

/** Vorhandenen Idle-Close-Timer verwerfen (falls einer läuft). */
export function clearIdleClose(): void {
	if (idleTimer) {
		clearTimeout(idleTimer);
		idleTimer = null;
	}
}

/**
 * Shutdown-Hook-Registration (Idempotenz) + Listener-Buchhaltung für den
 * Test-Reset. Registriert wird lazy (beim ersten Aufruf, nie beim Import),
 * damit ein Prozess ohne Aufruf auch keine Listener trägt.
 */
let shutdownHooksRegistered = false;
/** Benannte Listener (event + Referenz) — Grundlage für removeListener im Reset. */
const shutdownListeners: Array<{
	event: "beforeExit" | "SIGINT";
	listener: () => void;
}> = [];

/**
 * processes sauberes Beenden: `cleanup` (typisch: Browser zuholen) bei
 * beforeExit, bei SIGINT zusätzlich Exit-Code 130. Idempotent: nur die
 * erste Registrierung wirkt, spätere Aufrufe sind No-Ops.
 */
export function registerShutdownHooks(cleanup: () => void): void {
	if (shutdownHooksRegistered) return;
	const onBeforeExit = () => {
		cleanup();
	};
	const onSigint = () => {
		cleanup();
		process.exit(130);
	};
	process.once("beforeExit", onBeforeExit);
	process.once("SIGINT", onSigint);
	shutdownListeners.push(
		{ event: "beforeExit", listener: onBeforeExit },
		{ event: "SIGINT", listener: onSigint },
	);
	shutdownHooksRegistered = true;
}

/**
 * Test-Reset: alle Flags zurück, Idle-Timer geräumt, Shutdown-Listener per
 * removeListener abgemeldet und das Idempotenz-Flag resettet ( see
 * Modul-TSDoc, „Test-Reset-Semantik").
 */
export function resetStateForTests(): void {
	coldStart = false;
	clearIdleClose();
	for (const { event, listener } of shutdownListeners) {
		process.removeListener(event, listener);
	}
	shutdownListeners.length = 0;
	shutdownHooksRegistered = false;
}