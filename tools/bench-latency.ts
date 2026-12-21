/**
 * Latency bench harness (L1): measures the wall time of a single search
 * (googleSearch) across multiple samples and prints the phase breakdown
 * (connect/warmup/navigate/…) with min/p50/p95 — measurement basis for the
 * latency plan (plan-latency.md, target: p50 ≤ 10 s warm, p95 ≤ 15 s).
 *
 *   npm run bench:latency [--samples N] [--query <q>] [--cold] [--parallel] [--deadline MS]
 *
 * Options:
 *  --samples N    number of samples (default 5)
 *  --query <q>    fixed query for all samples (default: rotating
 *                 Bundesliga test queries, as in validate-bundesliga)
 *  --cold         kill the broker before the first sample (stopBroker) —
 *                 measures the cold start incl. spawn + throttle + warmup
 *  --parallel     samples in parallel with stagger (stagger like the
 *                 parallel runner, 1.5 s); default: serial
 *  --serial       explicitly serial (default — one sample after the other)
 *  --deadline MS  hard deadline budget per search (L4; default: the
 *                 default from src/search.ts = 15 s). Small values (e.g.
 *                 3000) force the partial-result cap and deliver
 *                 status notes instead of a run.
 *
 * All samples run with cacheTtlMs: 0 (always search fresh, no
 * cache hit as sample). Output: one line per sample (total + per phase),
 * then aggregate min/p50/p95 for total and per phase, and at the end a
 * machine-readable line `RESULT p50=…s p95=…s` for the log.
 */
import { googleSearch } from "../src/search.js";
import { registerShutdownHooks } from "../src/lifecycle.js";
import { stopBroker } from "../src/broker.js";

/** Test queries (rotating, style of validate-bundesliga): they bypass the cache. */
const DEFAULT_QUERIES = [
	"Bayern München News",
	"Borussia Dortmund News",
	"Bayer Leverkusen News",
	"RB Leipzig News",
	"Eintracht Frankfurt News",
	"VfB Stuttgart News",
];

/** Phase order as in src/search.ts (aggregate columns). */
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

/** Stagger in parallel mode (like the S7 runner: 1.5 s per search). */
const STAGGER_MS = 1_500;

// ── CLI arguments ─────────────────────────────────────────────────────
let samples = 5;
let cold = false;
let parallel = false; // Default: serial
let fixedQuery: string | null = null;
let deadlineMs: number | undefined;
for (let i = 2; i < process.argv.length; i++) {
	const arg = process.argv[i];
	// noUncheckedIndexedAccess: the loop guard does not secure the range.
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
		parallel = false; // Default, but explicitly allowed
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

/** One benched sample: wall time + phase breakdown (or error). */
interface Sample {
	index: number;
	query: string;
	ok: boolean;
	wallMs: number;
	/** Phase name → duration in ms (from response.phaseTimings). */
	phases: Record<string, number>;
	error?: string;
}

/** Run one sample: search with cacheTtlMs: 0, collect the times. */
async function runSample(index: number, query: string): Promise<Sample> {
	const startMs = Date.now();
	process.stdout.write(`[bench] ▶ Sample ${index + 1}/${samples} «${query}» …\n`);
	try {
		const response = await googleSearch(query, {
			cacheTtlMs: 0, // always search fresh
			numResults: 3,
			...(deadlineMs !== undefined ? { deadlineMs } : {}),
		});
		// Wall time: preferably the one measured by the run itself (L1),
		// fallback measured externally (e.g. cache formats without wallTimeMs).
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
	query: fixedQuery ?? DEFAULT_QUERIES[i % DEFAULT_QUERIES.length]!, // List not empty, i in range
}));

const results: Sample[] = [];
if (parallel) {
	// Parallel with stagger (Promise.all; runSample catches its own errors).
	const settled = await Promise.all(
		jobs.map(async ({ i, query }) => {
			if (i > 0) await sleep(i * STAGGER_MS);
			return runSample(i, query);
		}),
	);
	results.push(...settled);
} else {
	// Serial default: one sample after the other (pure latency without
	// throughput component).
	for (const { i, query } of jobs) {
		results.push(await runSample(i, query));
	}
}

// ── Aggregate: min/p50/p95 for total and per phase ────────────────────
const okSamples = results.filter((r) => r.ok);
const totals = okSamples.map((r) => r.wallMs).sort((a, b) => a - b);

// Phase columns: documented order first, then any
// unknowns (e.g. "cache") alphabetically behind.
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
	console.log(`\n${"total".padEnd(12)} min ${fmt(totals[0]!)}  p50 ${fmt(p50)}  p95 ${fmt(p95)}`); // length>0 secured
	for (const name of phaseNames) {
		const values = okSamples
			.map((r) => r.phases[name])
			.filter((v) => v !== undefined)
			.sort((a, b) => a - b);
		if (values.length === 0) continue;
		console.log(
			`${name.padEnd(12)} min ${fmt(values[0]!)}  p50 ${fmt(percentile(values, 0.5))}  p95 ${fmt(percentile(values, 0.95))}`, // length>0 secured
		);
	}
	// Machine-readable for the log (plan-latency.md: verification of the steps).
	const p50s = (percentile(totals, 0.5) / 1000).toFixed(1);
	const p95s = (percentile(totals, 0.95) / 1000).toFixed(1);
	console.log(`\nRESULT p50=${p50s}s p95=${p95s}s`);
} else {
	console.log("\nRESULT p50=? p95=? (alle Samples fehlgeschlagen)");
}

for (const r of results.filter((x) => !x.ok)) {
	console.log(`  ✗ Sample ${r.index + 1} «${r.query}»: ${r.error}`);
}

// ── Helpers ───────────────────────────────────────────────────────────
function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

/** ms → „X,X s" (German, one decimal). */
function fmt(ms: number): string {
	return `${(ms / 1000).toFixed(1)} s`;
}

/** Phase breakdown as a compact console line. */
function phaseLine(phases: Record<string, number>): string {
	return Object.entries(phases)
		.map(([name, ms]) => `${name} ${fmt(ms)}`)
		.join(" | ");
}

/** Nearest-rank percentile on a sorted values array. */
function percentile(sorted: number[], q: number): number {
	if (sorted.length === 0) return 0;
	const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
	// idx is always in range via the length guard + clamp.
	return sorted[idx]!;
}

// Deliberately NOT waiting for deferred jobs: the bench measures latency,
// not cache upgrades — and process.exit() prevents the timers of the
// resolveDeferred round logic (budget up to 400 s) from keeping the process alive.
process.exit(okSamples.length === results.length ? 0 : 1);