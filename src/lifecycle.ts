/**
 * Lifecycle entry layer (S4/V4, extracted from search.ts):
 * the compat import source for CLI/tool entry points (test/live.ts,
 * tools/bench-latency.ts, tools/test-ddg-parallel.ts,
 * tools/validate-bundesliga.ts) — search.ts stays a pure
 * search orchestrator.
 *
 *  - registerShutdownHooks(): clean process shutdown — close the browser
 *    at process end. Thin layer over state.ts (R6): state.ts doesn't
 *    know the browser (no import cycle), the thin layer here feeds the
 *    cleanup callback (closeBrowser) in. Idempotent via state.ts
 *    (only the first registration takes effect).
 *  - waitForDeferredResolutions()/getDeferredStats(): re-export of the
 *    deferred job registry from deferred.ts (runners await at the end
 *    and read the stats) — deferred.ts remains the owner.
 */
import { registerShutdownHooks as registerShutdownHooksInState } from "./state.js";
import { closeBrowser } from "./browser.js";

/**
 * Clean process shutdown: close the browser at process end.
 * Thin layer over state.ts (R6).
 */
export function registerShutdownHooks(): void {
	registerShutdownHooksInState(() => void closeBrowser());
}

export { waitForDeferredResolutions, getDeferredStats } from "./deferred.js";