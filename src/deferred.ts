/**
 * Deferred-job registry (S6/S8, pulled out of search.ts): all
 * running background jobs (resolveDeferred + snapshot upgrade).
 * Runners await waitForDeferredResolutions() at the end (S7). Best-effort:
 * the job dies with the process (the setTimeout timers of the round logic
 * do keep the event loop open, but beforeExit/SIGINT must not
 * wait endlessly — a process exit discards open upgrades).
 *
 * Compat import source for test/live.ts + tools/* has been
 * src/lifecycle.ts since S4/V4 (re-export moved out here; search.ts stays
 * the pure search orchestrator).
 */
import { searchLog } from "./log.js";
import { upgradeSnapshot } from "./persist.js";
import {
	resolveDeferred,
	ABORTED_HELD_FALLBACK_MS,
	type PendingGoto,
} from "./resolveGoto.js";

const deferredJobs = new Set<Promise<void>>();

/** Collect a job in the registry and remove it again on completion. */
function registerDeferredJob(job: Promise<void>): void {
	deferredJobs.add(job);
	void job.finally(() => deferredJobs.delete(job));
}

/**
 * Waits (best-effort) for all running deferred jobs. The runner
 * (tools/validate-bundesliga.ts, test/live.ts) awaits this at the end, so
 * cache upgrades complete before the process ends.
 */
export async function waitForDeferredResolutions(): Promise<void> {
	await Promise.allSettled([...deferredJobs]);
}

/**
 * Deferred statistics (S8): counters for the registry — how many /goto tokens
 * were deferred and how many of them the background job resolved
 * afterwards. Cumulative over the process; runners snapshot before/
 * after and compute the difference (works with parallel
 * searches too, where a reset would wipe the counters mutually).
 */
const deferredStats = { deferred: 0, resolved: 0 };

/** Deferred numbers for runner/smoke test (copy of the cumulative counters). */
export function getDeferredStats(): { deferred: number; resolved: number } {
	return { ...deferredStats };
}

/**
 * Fallback pending list (L4): /goto tokens whose phase-1 ask was never
 * even made, because the deadline budget was already gone before the
 * goto phase. Fresh tokens are typically held 42–87 s
 * (diagnosis 10) — ABORTED_HELD_FALLBACK_MS is the median
 * value; the round logic of resolveDeferred() asks and
 * corrects via the declared delay. Aborted tokens count as
 * pending, never as „not resolvable".
 */
export function abortedGotoPending(hrefs: string[]): PendingGoto[] {
	return [...new Set(hrefs)].map((href) => ({
		href,
		dueAt: Date.now() + ABORTED_HELD_FALLBACK_MS,
	}));
}

/**
 * Starts a background job per pending set: resolveDeferred() runs
 * the round logic (ripening/slack/mop-up, budget 400 s) non-blocking;
 * every success travels via onResolved into the resolutions map. When the
 * job completes (or throws), upgradeSnapshot(jsonPath, resolutions)
 * is called — the cache JSON gets the deep links for the next
 * cache hits (loadCachedResponse then returns goto URLs).
 *
 * `initial` = the phase-1 resolutions: upgradeSnapshot() counts the
 * „not resolvable" notes over ALL gotoHrefs in the snapshot JSON — without
 * the phase-1 map, results already resolved in phase 1 would be
 * wrongly counted as open. The map is only read/extended here (own copy).
 *
 * Must NEVER break the search: every error is only logged.
 * The search's signal is passed through (Esc/stagger abort kills
 * the job too — documented best-effort semantics).
 */
export function startDeferredResolution(
	pending: PendingGoto[],
	snapshot: { htmlPath: string; jsonPath: string } | null,
	initial: Map<string, string>,
	signal?: AbortSignal,
): void {
	const resolutions = new Map(initial);
	// Statistics (S8): count tokens as soon as the job starts; resolved counts
	// every success of the round logic live.
	deferredStats.deferred += pending.length;
	const job = (async () => {
		try {
			await resolveDeferred(pending, {
				onResolved: (href, link) => {
					resolutions.set(href, link);
					deferredStats.resolved += 1;
				},
				// exactOptionalPropertyTypes: no explicit undefined.
				...(signal !== undefined ? { signal } : {}),
			});
			if (resolutions.size > 0 && snapshot) {
				const upgraded = await upgradeSnapshot(snapshot.jsonPath, resolutions);
				searchLog(
					`[goto] deferred upgrade: ${upgraded?.upgraded ?? "?"} Result(s) im Cache-JSON nachgerüstet`,
				);
			}
		} catch (err) {
			searchLog(
				`[goto] deferred job fehlgeschlagen: ${err instanceof Error ? err.message : String(err)}`,
			);
		}
	})();
	registerDeferredJob(job);
}