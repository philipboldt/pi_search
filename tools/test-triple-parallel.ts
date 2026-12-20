/**
 * Live-Test der Triple-Engine-Orchestrierung (Schritt A4,
 * plan-bing-ddg-ai.md): ECHTE parallele Suche über alle drei Engines
 * (google + duckduckgo + bing) im selben Browser — smoke-artiger
 * Nachfolger von tools/test-ddg-parallel.ts (Muster + Report-Form).
 *
 *   npx tsx tools/test-triple-parallel.ts ["Query"] [--cache <ms>]
 *
 *   - Query: erstes Nicht-Flag-Arg (Default „Titanic cast Leonardo DiCaprio")
 *   - --cache <ms>: Cache-TTL (Default 0 = immer frisch suchen)
 *
 * Fahrt googleSearch(query, { engines: ["google","duckduckgo","bing"],
 * numResults: 10 }) und reportet:
 *  - je Engine: Trefferanzahl + Top-5-Titel, Status-Level/Notes,
 *    eigene Wall-Time (aus der engines-Sektion)
 *  - Gesamt-Wall-Time (erster Start → Antwort) + KI-Zusammenfassungs-Flag
 *
 * Exit-Code != 0, wenn eine Engine 0 Treffer liefert (oder ihre Sektion
 * fehlt — dann wäre sie ausgefallen und hätte eine Degrade-Note hinterlassen).
 * Stil: tools/test-ddg-parallel.ts (Konsole-Report + Deferred abwarten).
 */
import { googleSearch } from "../src/search.js";
import {
	registerShutdownHooks,
	waitForDeferredResolutions,
} from "../src/lifecycle.js";
import type { EngineId, SearchResponse } from "../src/types.js";

/** Die parallel gefahrenen Engines (Triple-Smoke des Bing-Plans, A4). */
const ENGINES: EngineId[] = ["google", "duckduckgo", "bing"];
const NUM_RESULTS = 10;

// ── CLI-Argumente ─────────────────────────────────────────────────────
let query = "Titanic cast Leonardo DiCaprio";
let cacheTtlMs = 0; // Default: immer frisch suchen (Live-Test)
for (let i = 2; i < process.argv.length; i++) {
	const arg = process.argv[i];
	// noUncheckedIndexedAccess: Loop-Guard sichert den Bereich nicht.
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

// ── Parallelsuche ─────────────────────────────────────────────────────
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

// Deferred-Jobs (Google-/goto-Auflösung) abwarten, wie im DDG-Runner.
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