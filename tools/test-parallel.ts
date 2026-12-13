/**
 * Live-Regressionstest: zwei GOOGLE_SEARCH-Calls parallel (wie Pi sie
 * parallel ausführt) – beide müssen Treffer liefern. Vor der Härtung
 * (executionMode sequential + withBrowserLock) rächten sich die Calls
 * im geteilten Chrome-Context mit einem leeren SERP-Parsing.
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