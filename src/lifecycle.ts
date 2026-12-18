/**
 * Lifecycle-Einstiegsschicht (S4/V4, aus search.ts herausgezogen):
 * die Kompat-Import-Quelle für CLI-/Tool-Einstiegsstellen (test/live.ts,
 * tools/bench-latency.ts, tools/test-ddg-parallel.ts,
 * tools/validate-bundesliga.ts) — search.ts bleibt reiner
 * Such-Orchestrator.
 *
 *  - registerShutdownHooks(): processes sauberes Beenden — Browser bei
 *    Prozessende schließen. Dünnschicht über state.ts (R6): state.ts
 *    kennt den Browser nicht (kein Import-Zyklus), die Dünnschicht hier
 *    reicht den Cleanup-Callback (closeBrowser) herein. Idempotent über
 *    state.ts (nur die erste Registrierung wirkt).
 *  - waitForDeferredResolutions()/getDeferredStats(): Re-Export der
 *    Deferred-Job-Registry aus deferred.ts (Runner awaiten am Ende und
 *    lesen die Statistik) — Inhaber bleibt deferred.ts.
 */
import { registerShutdownHooks as registerShutdownHooksInState } from "./state.js";
import { closeBrowser } from "./browser.js";

/**
 * processes sauberes Beenden: Browser bei Prozessende schließen.
 * Dünnschicht über state.ts (R6).
 */
export function registerShutdownHooks(): void {
	registerShutdownHooksInState(() => void closeBrowser());
}

export { waitForDeferredResolutions, getDeferredStats } from "./deferred.js";