/**
 * Live regression test: two GOOGLE_SEARCH calls in parallel (the way Pi
 * runs them in parallel) – both must return results. Before the hardening
 * (executionMode sequential + withBrowserLock) the calls took their revenge
 * in the shared Chrome context with an empty SERP parse.
 *
 *   npm run test:parallel
 */
import { googleSearch } from "../src/search.js";

const [a, b] = await Promise.all([
	googleSearch("pi coding agent", { cacheTtlMs: 0, numResults: 5 }),
	googleSearch("playwright stealth", { cacheTtlMs: 0, numResults: 5 }),
]);

let failed = false;
for (const r of [a, b]) {
	const ok = r.results.length >= 1;
	console.log(`${ok ? "✓" : "✗"} „${r.query}“: ${r.results.length} Treffer` +
		(r.aiSummary ? " + KI" : ""));
	if (!ok) failed = true;
}
if (failed) {
	console.error("PARALLEL-REGRESSION: mind. eine Suche kam ohne Treffer zurück.");
	process.exit(1);
}
console.log("Parallel-Regression bestanden.");