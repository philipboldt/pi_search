/**
 * Live smoke test: real search against google.com (opens a visible Chrome).
 * Not part of `npm test` – deliberately started manually: npm run test:live
 *
 * Report (S8): wall time of the search („Suchdauer: X,X s") + deferred info
 * (how many /goto tokens were deferred and how many resolved afterwards).
 */
import { googleSearch } from "../src/search.js";
import {
	registerShutdownHooks,
	waitForDeferredResolutions,
	getDeferredStats,
} from "../src/lifecycle.js";

registerShutdownHooks();

const query = process.argv[2] ?? "Playwright Browser Automation";

/** ms → „X,X s" (German with comma as decimal separator). */
function formatDuration(ms: number): string {
	return `${(ms / 1000).toFixed(1).replace(".", ",")} s`;
}

try {
	// Snapshot the deferred counters so the report also yields the same
	// (this search's) differences after multiple runs.
	const statsBefore = getDeferredStats();

	const startedAt = Date.now();
	const response = await googleSearch(query, { numResults: 10 });
	const wallMs = Date.now() - startedAt;

	console.log(JSON.stringify(response, null, 2));

	// Deferred info (S8): first wait for all background jobs, then report the
	// difference of the registry counters.
	await waitForDeferredResolutions();
	const statsAfter = getDeferredStats();
	const deferred = statsAfter.deferred - statsBefore.deferred;
	const resolvedDeferred = statsAfter.resolved - statsBefore.resolved;
	if (deferred > 0) {
		console.log(
			`\nDeferred: ${deferred} /goto-Token deferred, davon ${resolvedDeferred} nachträglich aufgelöst.`,
		);
	} else {
		console.log("\nDeferred: keine /goto-Token deferred (alle in Phase 1 aufgelöst).");
	}
	console.log(`Suchdauer: ${formatDuration(wallMs)}`);

	// Phase breakdown (L1 profiling): only printed if the search delivered
	// timings (cacheTtlMs-default runs: yes; old cache snapshots: no → then
	// this block stays silent).
	if (response.phaseTimings && response.phaseTimings.length > 0) {
		console.log(
			`Phasen: ${response.phaseTimings
				.map((p) => `${p.name} ${formatDuration(p.ms)}`)
				.join(", ")}`,
		);
	}

	if (!response.aiSummary) {
		console.error("\nHINWEIS: Keine KI-Zusammenfassung gefunden.");
	}
	// Canary screening: make selector drift visible immediately, not only
	// when the Bundesliga validation freaks out days later.
	const canaryNote = response.status?.notes.find((n) => n.startsWith("Selector-Drift"));
	if (canaryNote) {
		console.error(`\n⚠ CANARY: ${canaryNote}`);
	}
	process.exit(0);
} catch (err) {
	console.error("Fehler:", err instanceof Error ? err.message : err);
	process.exit(1);
}