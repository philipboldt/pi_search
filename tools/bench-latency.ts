/**
 * Latency-Bench-Harness (L1): misst die Wall-Time einer Einzel-Suche
 * (googleSearch) über mehrere Samples und gibt den Phasen-Breakdown
 * (connect/warmup/navigate/…) mit min/p50/p95 aus — Messbasis für den
 * Latency-Plan (plan-latency.md, Ziel: p50 ≤ 10 s warm, p95 ≤ 15 s).
 *
 *   npm run bench:latency [--samples N] [--query <q>] [--cold] [--parallel] [--deadline MS]
 *
 * Optionen:
 *  --samples N    Anzahl Samples (Default 5)
 *  --query <q>    feste Query für alle Samples (Default: rotierende
 *                 Bundesliga-Test-Queries, wie in validate-bundesliga)
 *  --cold         Broker vor dem ersten Sample killen (stopBroker) —
 *                 misst den Cold-Start inkl. Spawn + Throttle + Warmup
 *  --parallel     Samples gestaggert parallel (Stagger wie der
 *                 Parallel-Runner, 1,5 s); Default: serial
 *  --serial       explizit serial (Default — ein Sample nach dem anderen)
 *  --deadline MS  Hard-Deadline-Budget je Suche (L4; Standard: der
 *                 Default aus src/search.ts = 15 s). Kleine Werte (z. B.
 *                 3000) erzwingen das Teilergebnis-Cap und liefern
 *                 Status-Notes statt eines Wurfs.
 *
 * Alle Samples laufen mit cacheTtlMs: 0 (immer frisch suchen, kein
 * Cache-Hit als-sample). Ausgabe: Zeile pro Sample (total + je Phase),
 * dann Aggregat min/p50/p95 für total und je Phase, zum Schluss eine
 * maschinenlesbare Zeile `RESULT p50=…s p95=…s` fürs Log.
 */
import { googleSearch } from "../src/search.js";
import { registerShutdownHooks } from "../src/lifecycle.js";
import { stopBroker } from "../src/broker.js";

/** Test-Queries (rotierend, Stil von validate-bundesliga): umgehen den Cache. */
const DEFAULT_QUERIES = [
	"Bayern München News",
	"Borussia Dortmund News",
	"Bayer Leverkusen News",
	"RB Leipzig News",
	"Eintracht Frankfurt News",
	"VfB Stuttgart News",
];

/** Phasen-Reihenfolge wie in src/search.ts (Aggregat-Spalten). */
const PHASE_ORDER = [
	"connect",
	"warmup",
	"navigate",
	"serp-wait",
	"scroll",
	"extract",
	"goto-phase1",
	"snapshot",
] as const;

/** Stagger im Parallel-Modus (wie der S7-Runner: 1,5 s pro Suche). */
const STAGGER_MS = 1_500;

// ── CLI-Argumente ─────────────────────────────────────────────────────
let samples = 5;
let cold = false;
let parallel = false; // Default: serial
let fixedQuery: string | null = null;
let deadlineMs: number | undefined;
for (let i = 2; i < process.argv.length; i++) {
	const arg = process.argv[i];
	// noUncheckedIndexedAccess: Loop-Guard sichert den Bereich nicht.
	if (arg === undefined) continue;
	if (arg === "--samples") {
		const parsed = Number(process.argv[++i]);
		if (Number.isFinite(parsed) && parsed > 0) samples = Math.floor(parsed);
	} else if (arg.startsWith("--samples=")) {
		// --samples=N
		const parsed = Number(arg.slice("--samples=".length));
		if (Number.isFinite(parsed) && parsed > 0) samples = Math.floor(parsed);
	} else if (arg === "--cold") {
		cold = true;
	} else if (arg === "--parallel") {
		parallel = true;
	} else if (arg === "--serial") {
		parallel = false; // Default, aber explizit erlaubt
	} else if (arg === "--query") {
		fixedQuery = process.argv[++i] ?? null;
	} else if (arg === "--deadline") {
		const parsed = Number(process.argv[++i]);
		if (Number.isFinite(parsed) && parsed > 0) deadlineMs = Math.floor(parsed);
	} else if (arg.startsWith("--deadline=")) {
		// --deadline=N
		const parsed = Number(arg.slice("--deadline=".length));
		if (Number.isFinite(parsed) && parsed > 0) deadlineMs = Math.floor(parsed);
	}
}

/** Ein gebenchtes Sample: Wall-Time + Phasen-Breakdown (oder Fehler). */
interface Sample {
	index: number;
	query: string;
	ok: boolean;
	wallMs: number;
	/** Phasen-Name → Dauer in ms (aus response.phaseTimings). */
	phases: Record<string, number>;
	error?: string;
}

/** Ein Sample fahren: Suche mit cacheTtlMs: 0, Zeiten einsammeln. */
async function runSample(index: number, query: string): Promise<Sample> {
	const startMs = Date.now();
	process.stdout.write(`[bench] ▶ Sample ${index + 1}/${samples} «${query}» …\n`);
	try {
		const response = await googleSearch(query, {
			cacheTtlMs: 0, // immer frisch suchen
			numResults: 3,
			...(deadlineMs !== undefined ? { deadlineMs } : {}),
		});
		// Wall-Time: bevorzugt die vom Lauf selbst gemessene (L1), Fallback
		// extern gemessen (z. B. Cache-Formate ohne wallTimeMs).
		const wallMs = response.wallTimeMs ?? Date.now() - startMs;
		const phases: Record<string, number> = {};
		for (const p of response.phaseTimings ?? []) {
			phases[p.name] = (phases[p.name] ?? 0) + p.ms;
		}
		console.log(
			`[bench]   ${fmt(wallMs)} total | ${phaseLine(phases)} | ` +
				`${response.results.length} Treffer` +
				(response.status?.level === "degraded"
					? ` (degraded: ${(response.status.notes ?? []).join("; ")})`
					: ""),
		);
		return { index, query, ok: true, wallMs, phases };
	} catch (err) {
		const wallMs = Date.now() - startMs;
		const error = err instanceof Error ? err.message : String(err);
		console.log(`[bench]   ✗ Sample ${index + 1} nach ${fmt(wallMs)}: ${error}`);
		return { index, query, ok: false, wallMs, phases: {}, error };
	}
}

registerShutdownHooks();

if (cold) {
	console.log("[bench] --cold: Broker stoppen (erste Suche wird cold starten)…");
	await stopBroker();
}

const jobs = Array.from({ length: samples }, (_, i) => ({
	i,
	query: fixedQuery ?? DEFAULT_QUERIES[i % DEFAULT_QUERIES.length]!, // Liste nicht leer, i im Bereich
}));

const results: Sample[] = [];
if (parallel) {
	// Gestaggert parallel (Promise.all; runSample fängt eigene Fehler).
	const settled = await Promise.all(
		jobs.map(async ({ i, query }) => {
			if (i > 0) await sleep(i * STAGGER_MS);
			return runSample(i, query);
		}),
	);
	results.push(...settled);
} else {
	// Serial-Default: ein Sample nach dem anderen (reine Latenz ohne
	// Durchsatz-Anteil).
	for (const { i, query } of jobs) {
		results.push(await runSample(i, query));
	}
}

// ── Aggregat: min/p50/p95 für total und je Phase ─────────────────────
const okSamples = results.filter((r) => r.ok);
const totals = okSamples.map((r) => r.wallMs).sort((a, b) => a - b);

// Phasen-Spalten: dokumentierte Reihenfolge zuerst, dann etwaige
// Unbekannte (z. B. "cache") alphabetisch dahinter.
const knownPhases = okSamples.flatMap((r) => Object.keys(r.phases));
const phaseNames = [
	...PHASE_ORDER.filter((p) => knownPhases.includes(p)),
	...[...new Set(knownPhases.filter((p) => !(PHASE_ORDER as readonly string[]).includes(p)))].sort(),
];

const mode = parallel ? `parallel (Stagger ${STAGGER_MS} ms)` : "serial";
console.log(`\n──────────────────────────────`);
console.log(
	`Bench-Latency: ${okSamples.length}/${results.length} Samples ok (Modus ${mode}` +
		(cold ? ", cold" : ", warm") +
		")",
);

if (totals.length > 0) {
	const p50 = percentile(totals, 0.5);
	const p95 = percentile(totals, 0.95);
	console.log(`\n${"total".padEnd(12)} min ${fmt(totals[0]!)}  p50 ${fmt(p50)}  p95 ${fmt(p95)}`); // length>0 gesichert
	for (const name of phaseNames) {
		const values = okSamples
			.map((r) => r.phases[name])
			.filter((v) => v !== undefined)
			.sort((a, b) => a - b);
		if (values.length === 0) continue;
		console.log(
			`${name.padEnd(12)} min ${fmt(values[0]!)}  p50 ${fmt(percentile(values, 0.5))}  p95 ${fmt(percentile(values, 0.95))}`, // length>0 gesichert
		);
	}
	// Maschinenlesbar fürs Log (plan-latency.md: Verifikation der Schritte).
	const p50s = (percentile(totals, 0.5) / 1000).toFixed(1);
	const p95s = (percentile(totals, 0.95) / 1000).toFixed(1);
	console.log(`\nRESULT p50=${p50s}s p95=${p95s}s`);
} else {
	console.log("\nRESULT p50=? p95=? (alle Samples fehlgeschlagen)");
}

for (const r of results.filter((x) => !x.ok)) {
	console.log(`  ✗ Sample ${r.index + 1} «${r.query}»: ${r.error}`);
}

// ── Helper ────────────────────────────────────────────────────────────
function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

/** ms → „X,X s" (deutsch, ein Nachkomma). */
function fmt(ms: number): string {
	return `${(ms / 1000).toFixed(1)} s`;
}

/** Phasen-Breakdown als kompakte Konsole-Zeile. */
function phaseLine(phases: Record<string, number>): string {
	return Object.entries(phases)
		.map(([name, ms]) => `${name} ${fmt(ms)}`)
		.join(" | ");
}

/** Nearest-Rank-Perzentil auf einem sortierten Werte-Array. */
function percentile(sorted: number[], q: number): number {
	if (sorted.length === 0) return 0;
	const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
	// idx ist per length-Guard + Clamp immer im Bereich.
	return sorted[idx]!;
}

// Deferred-Jobs bewusst NICHT abwarten: das Bench misst Latenz, nicht
// Cache-Upgrades — und process.exit() verhindert, dass die Timer der
// resolveDeferred-Runden-Logik (Budget bis 400 s) den Prozess halten.
process.exit(okSamples.length === results.length ? 0 : 1);