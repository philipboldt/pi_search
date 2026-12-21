/**
 * Module state (R6): explicit bundle of the process-wide flags and
 * lifecycle hooks that were previously scattered as module globals.
 *
 * Before R6 these states lived hidden in their domain modules:
 *  - the cold-start flag in browser.ts (`coldStart`),
 *  - the shutdown-hook registration in search.ts (`registerShutdownHooks`),
 *  - the idle-close-timer handle in browser.ts (`idleTimer`).
 * None of them had reset semantics — tests touching one of these states
 * would drag it into the next test file (same process).
 * state.ts bundles EXACTLY these lifecycle parts, no more:
 *
 *  - Cold-start flag — `brokerWasCold()` / `setBrokerWasCold()`.
 *    Written by browser.ts (acquireContext: broker spawn or local-launch
 *    fallback ⇒ cold; closeBrowser ⇒ false). Read by search.ts/aiSearch.ts
 *    to gate throttleSearch() and the warmup.
 *  - Shutdown hooks — `registerShutdownHooks(cleanup)`. Registered by the
 *    CLI/tool entry points (test/live.ts, tools/bench-latency.ts, …)
 *    via the thin layer in search.ts, which passes the cleanup callback
 *    (closeBrowser) in — so state.ts does not know the browser (no import
 *    cycle browser.ts ⇄ state.ts). Idempotent: only the FIRST registration
 *    takes effect, further calls are no-ops.
 *  - Idle-close-timer handle — `armIdleClose(schedule)` / `clearIdleClose()`.
 *    browser.ts provides the schedule factory (delay + closeBrowser closure),
 *    state.ts only owns the handle (clear, unref, reset). The timer
 *    lifecycle itself (when to reschedule) stays browser.ts's business.
 *
 * Deliberately NOT here: the deferred-job registry. That stays owned by
 * deferred.ts (R3) — state.ts only takes over the lifecycle parts, no
 * registry, and does not look it up either.
 *
 * Test reset semantics (`resetStateForTests()`):
 *  - Cold flag ⇒ false, idle timer ⇒ clearTimeout + handle null.
 *  - Shutdown hooks: registered NEVER at import, but only at the
 *    first `registerShutdownHooks()` call, and every listener is a
 *    named function that keeps book in `shutdownListeners`. The reset
 *    removes them via `process.removeListener()` (works for
 *    `process.once` listeners too) and resets the idempotency flag —
 *    a re-registration afterwards works again.
 */

/**
 * Cold-start flag: true if the current browser was freshly set up
 * (daemon spawned via ensureBroker() or local-launch fallback).
 * writer: browser.ts; reader: search.ts / aiSearch.ts (via re-export).
 */
let coldStart = false;

/** Was the current browser a cold start? (see module TSDoc). */
export function brokerWasCold(): boolean {
	return coldStart;
}

/** Set the cold-start flag (browser.ts: acquireContext / closeBrowser). */
export function setBrokerWasCold(cold: boolean): void {
	coldStart = cold;
}

/**
 * Idle-close-timer handle. The owner of the timer is browser.ts (that's
 * where IDLE_CLOSE_MS and the closeBrowser closure live); state.ts only
 * manages the handle, so the reset can empty it safely.
 */
let idleTimer: NodeJS.Timeout | null = null;

/**
 * Arm a (new) idle-close timer: discard the existing timer, set the new
 * one from the `schedule` factory and unref it (must not hold up
 * the process exit).
 */
export function armIdleClose(schedule: () => NodeJS.Timeout): void {
	clearIdleClose();
	idleTimer = schedule();
	idleTimer.unref?.();
}

/** Discard the existing idle-close timer (if one is running). */
export function clearIdleClose(): void {
	if (idleTimer) {
		clearTimeout(idleTimer);
		idleTimer = null;
	}
}

/**
 * Shutdown-hook registration (idempotency) + listener bookkeeping for the
 * test reset. Registration is lazy (at the first call, never at import),
 * so a process without a call carries no listeners either.
 */
let shutdownHooksRegistered = false;
/** Named listeners (event + reference) — basis for removeListener in the reset. */
const shutdownListeners: Array<{
	event: "beforeExit" | "SIGINT";
	listener: () => void;
}> = [];

/**
 * Processes' clean exit: `cleanup` (typically: fetch the browser in) at
 * beforeExit, plus exit code 130 on SIGINT. Idempotent: only the
 * first registration takes effect, later calls are no-ops.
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
 * Test reset: all flags back, idle timer cleared, shutdown listeners
 * unregistered via removeListener and the idempotency flag reset
 * (see module TSDoc, „Test-Reset-Semantik").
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