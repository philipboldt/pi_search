import type { DeadlineController } from "./deadline.js";
import { GoogleSearchError } from "./errors.js";

/**
 * Browser-/playwright-free runtime helpers (S5/V5 from plan-refactor-v2.md):
 * the thrice-existing edge duplicates (broker.ts/resolveGoto.ts-
 * sleep(), duckduckgo.ts-raceAbort() + step/aborted pattern in search.ts,
 * aiSearch.ts, duckduckgo.ts) come together here — pure move +
 * unification, no behavior change.
 *
 * No playwright, no pi — pure Node primitives (timer, Promise,
 * AbortSignal), so the helpers are unit-testable too (test/runtime.test.ts).
 */

/**
 * Signal-aware sleep: resolves after ms ("done") OR aborts early if the
 * signal aborts ("aborted") instead of waiting the full duration.
 *
 * Semantics = the strongest of the three previous variants (resolveGoto.ts):
 * - resolveGoto.ts: abort detection in the deferred chains (outcome ===
 *   "aborted" → end the chain) — unchanged.
 * - broker.ts: poll loops call `sleep(ms)` without signal and
 *   ignore the return value — `"done"` without signal is congruent.
 *
 * An already-aborted signal returns `"aborted"` immediately (no timer).
 */
export function sleep(ms: number, signal?: AbortSignal): Promise<"done" | "aborted"> {
	if (signal?.aborted) return Promise.resolve("aborted");
	return new Promise((resolve) => {
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve("done");
		}, ms);
		function onAbort(): void {
			clearTimeout(timer);
			resolve("aborted");
		}
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

/**
 * Race a Playwright promise against an AbortSignal (goto/waitForSelector
 * have NO signal option): abort → GoogleSearchError, the page dies
 * in the finally. Listener is detached again after the run ends.
 * 1:1 from src/duckduckgo.ts (S5/V5: only moved there).
 */
export function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
	if (!signal) return promise;
	if (signal.aborted) return Promise.reject(new GoogleSearchError("Abgebrochen (Signal)."));
	return new Promise<T>((resolve, reject) => {
		const onAbort = () => reject(new GoogleSearchError("Abgebrochen (Signal)."));
		signal.addEventListener("abort", onAbort, { once: true });
		promise.then(resolve, reject).finally(() => {
			signal.removeEventListener("abort", onAbort);
		});
	});
}

/**
 * User signal + remaining-budget deadline chained into ONE signal (D2):
 * AbortSignal.any() for raceAbort(); no deadline option → only the
 * user signal (or undefined). An already-expired budget delivers
 * no timeout signal (the 1-ms cap in goto/waitForSelector catches it).
 *
 * 1:1 from src/duckduckgo.ts (A3 from plan-bing-ddg-ai.md: pulled there,
 * so duckduckgo.ts AND bing.ts import the same chaining —
 * raceAbort() already lives here, otherwise it would be a duplicate).
 */
export function combinedSignal(
	user: AbortSignal | undefined,
	deadline: DeadlineController | undefined,
): AbortSignal | undefined {
	const parts: AbortSignal[] = [];
	if (user) parts.push(user);
	if (deadline) {
		const remaining = deadline.remainingMs();
		if (remaining > 0) parts.push(AbortSignal.timeout(remaining));
	}
	if (parts.length === 0) return undefined;
	const only = parts.length === 1 ? parts[0] : undefined;
	return only ?? AbortSignal.any(parts);
}

/**
 * Options subset of the step factory (SearchOptions subset it structurally).
 * `| undefined` explicitly: exactOptionalPropertyTypes — the callers
 * (search.ts/aiSearch.ts/duckduckgo.ts) pass their optional
 * properties straight through.
 */
export interface StepOptions {
	/** Progress callback for the tool UI. */
	onProgress?: ((message: string) => void) | undefined;
	/** Abort signal (e. g. Pi tool abort via Esc). */
	signal?: AbortSignal | undefined;
}

/**
 * step factory: report a step + check abort — the closure identically
 * thrice in search.ts, aiSearch.ts and duckduckgo.ts
 * (onProgress?.(msg) + signal.aborted → throw GoogleSearchError).
 *
 * Error type/message deliberately IDENTICAL ("Abgebrochen (Signal).") — tests
 * and diagnostics rely on it. No signal → no abort check.
 */
export function makeStep(options: StepOptions): (msg: string) => void {
	return (msg: string): void => {
		options.onProgress?.(msg);
		if (options.signal?.aborted) throw new GoogleSearchError("Abgebrochen (Signal).");
	};
}