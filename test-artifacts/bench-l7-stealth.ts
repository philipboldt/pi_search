/**
 * L7-Ad-hoc: Stealth-Human-Stichprobe — 3 Suchen mit stealth:"human"
 * (Human-Pfad: Home + Tippen + humanPause) vs. die balanced-Bench-
 * Werte aus bench-l7-warm.log (p50 4,2 s). Wall-Time-Vergleich nur.
 *
 *   tsx test-artifacts/bench-l7-stealth.ts
 */
import { googleSearch, registerShutdownHooks } from "../src/search.js";

const QUERIES = ["Bayern München News", "Borussia Dortmund News", "RB Leipzig News"];

registerShutdownHooks();

for (let i = 0; i < QUERIES.length; i++) {
	const query = QUERIES[i];
	const start = Date.now();
	process.stdout.write(`[stealth] ▶ ${i + 1}/${QUERIES.length} «${query}» (human) …\n`);
	try {
		const response = await googleSearch(query, {
			cacheTtlMs: 0,
			numResults: 3,
			stealth: "human",
		});
		const wall = response.wallTimeMs ?? Date.now() - start;
		const phases = (response.phaseTimings ?? [])
			.map((p) => `${p.name} ${(p.ms / 1000).toFixed(1)}s`)
			.join(" | ");
		console.log(
			`[stealth]   ${(wall / 1000).toFixed(1)} s total | ${phases} | ` +
				`${response.results.length} Treffer` +
				(response.status?.level === "degraded"
					? ` (degraded: ${(response.status.notes ?? []).join("; ")})`
					: ""),
		);
	} catch (err) {
		console.log(`[stealth]   ✗ ${(Date.now() - start) / 1000}s: ${err instanceof Error ? err.message : err}`);
	}
}

process.exit(0);