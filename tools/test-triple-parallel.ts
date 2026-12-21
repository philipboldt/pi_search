/**
 * Live test of the triple-engine orchestration (step A4,
 * plan-bing-ddg-ai.md): REAL parallel search across all three engines
 * (google + duckduckgo + bing) in the same browser — smoke-style
 * successor of tools/test-ddg-parallel.ts (pattern + report shape).
 *
 *   npx tsx tools/test-triple-parallel.ts ["Query"] [--cache <ms>]
 *
 *   - Query: first non-flag arg (default „Titanic cast Leonardo DiCaprio")
 *   - --cache <ms>: cache TTL (default 0 = always search fresh)
 *
 * Runs googleSearch(query, { engines: ["google","duckduckgo","bing"],
 * numResults: 10 }) and reports:
 *  - per engine: result count + top-5 titles, status level/notes,
 *    own wall time (from the engines section)
 *  - total wall time (first start → response) + AI-summary flag
 *
 * Exit code != 0 if an engine returns 0 results (or its section
 * is missing — then it would have failed and left a degrade note behind).
 * Style: tools/test-ddg-parallel.ts (console report + wait for deferred).
 */
import { googleSearch } from "../src/search.js";
import {
	registerShutdownHooks,
	waitForDeferredResolutions,
} from "../src/lifecycle.js";
import type { EngineId, SearchResponse } from "../src/types.js";

/** The engines run in parallel (triple smoke of the Bing plan, A4). */
const ENGINES: EngineId[] = ["google", "duckduckgo", "bing"];
const NUM_RESULTS = 10;

// ── CLI arguments ─────────────────────────────────────────────────────
let query = "Titanic cast Leonardo DiCaprio";
let cacheTtlMs = 0; // Default: always search fresh (live test)
for (let i = 2; i < process.argv.length; i++) {
	const arg = process.argv[i];
	// noUncheckedIndexedAccess: the loop guard does not secure the range.
	if (arg === undefined) continue;
	if (arg === "--cache") {
		const parsed = Number(process.argv[++i]);
		if (Number.isFinite(parsed)) cacheTtlMs = Math.max(0, parsed);
	} else if (arg.startsWith("--cache=")) {
		const parsed = Number(arg.slice("--cache=".length));
		if (Number.isFinite(parsed)) cacheTtlMs = Math.max(0, parsed);
	} else if (!arg.startsWith("--")) {
		query = arg;
	}
}

registerShutdownHooks();

// ── Parallel search ───────────────────────────────────────────────────
const wallStart = Date.now();
console.log(
	`▶ Triple-Parallelsuche «${query}» — engines: ${ENGINES.join("+")}, numResults: ${NUM_RESULTS}, cacheTtlMs: ${cacheTtlMs}`,
);

let response: SearchResponse;
try {
	response = await googleSearch(query, {
		engines: ENGINES,
		numResults: NUM_RESULTS,
		cacheTtlMs,
	});
} catch (err) {
	const message = err instanceof Error ? err.message : String(err);
	console.error(`✗ Triple-Parallelsuche fehlgeschlagen (${((Date.now() - wallStart) / 1000).toFixed(1)} s): ${message}`);
	process.exit(1);
}
const wallMs = Date.now() - wallStart;

// Wait for deferred jobs (Google/goto resolution), as in the DDG runner.
console.log(`\nDeferred-Jobs abwarten (waitForDeferredResolutions) …`);
await waitForDeferredResolutions();

// ── Report ────────────────────────────────────────────────────────────
console.log(`\n──────────────────────────────`);
let allOk = true;
for (const id of ENGINES) {
	const section = response.engines?.[id];
	const count = section?.results.length ?? 0;
	if (count === 0) allOk = false;
	const statusInfo = section
		? ` · Wall-Time ${(section.wallTimeMs / 1000).toFixed(1)} s · Status ${section.status.level}`
		: " · SEKTION FEHLT (Engine ausgefallen?)";
	console.log(`\n${count > 0 ? "✓" : "✗"} ${id}: ${count} Treffer${statusInfo}`);
	if (section) {
		for (const note of section.status.notes) console.log(`  note: ${note}`);
		for (const r of section.results.slice(0, 5)) {
			console.log(`  ${r.position}. ${r.title}\n     ${r.url}`);
		}
		if (section.results.length > 5) {
			console.log(`  … +${section.results.length - 5} weitere`);
		}
	}
}

console.log(`\nTop-Level (Referenz-Sektion): ${response.results.length} Treffer, KI-Zusammenfassung ${response.aiSummary ? "✓" : "✗"}`);
console.log(`Gesamt-Wall-Time: ${(wallMs / 1000).toFixed(1)} s`);

if (!allOk) {
	console.log(`\n✗ Mindestens eine Engine lieferte 0 Treffer.`);
}
process.exit(allOk ? 0 : 1);