/**
 * Live validation of the parser: 1 news search per team of the 1. Bundesliga
 * (season 2026/27, status confirmed via the Google AI overview).
 *
 *   npm run validate:bundesliga [--stagger <ms>] [--serial] [--stealth <balanced|human>]
 *
 * Mode (S7):
 *  - parallel (default): all 18 teams start at once, but with a
 *    stagger — search i starts at i * staggerMs (default 1500 ms,
 *    0 allowed). The stagger replaces the 8–25-s throttle in the warm case
 *    (18 tabs in one session = frequency-signature risk).
 *  - --serial: legacy mode — one team after the other.
 *  - --stealth: navigation mode (L3) — balanced (default, direct URL as the
 *    primary path) or human (start page + typing, the old path).
 *
 * Checks per team:
 *  - at least 1 result (numResults: 3)
 *  - title not empty
 *  - URL: http(s), external (not google.*), no "…"/"..." debris
 *  - snippet not empty
 *  - wall time: total (first start → last search done) + individual time
 *  - via distribution first-pass (from the response) vs. post-deferred
 *    (from the cache JSON after waitForDeferredResolutions())
 *
 * Post-deferred distribution: the snapshot path is NOT passed through by
 * the response, but resolved per query slug in the cache directory
 * (persist.latestResponseJson). Since cacheTtlMs: 0 runs here
 * (always fresh), the latest snapshot is exactly the run of this report.
 *
 * Result: console table + test-artifacts/bundesliga-validation.json
 */
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import { googleSearch } from "../src/search.js";
import {
	registerShutdownHooks,
	waitForDeferredResolutions,
	getDeferredStats,
} from "../src/lifecycle.js";
import { latestResponseJson } from "../src/persist.js";
import { ARTIFACT_DIR } from "../src/paths.js";
import type { SearchResponse, SearchResult, StealthMode } from "../src/types.js";

/** The 18 teams of the 1. Bundesliga 2026/27. */
const TEAMS = [
	"Bayern München",
	"Borussia Dortmund",
	"Bayer Leverkusen",
	"SC Freiburg",
	"RB Leipzig",
	"SV Werder Bremen",
	"Eintracht Frankfurt",
	"FC Augsburg",
	"Mainz 05",
	"SV Elversberg",
	"Hamburger SV",
	"VfB Stuttgart",
	"1. FC Köln",
	"SC Paderborn",
	"TSG Hoffenheim",
	"Schalke 04",
	"Union Berlin",
	"Borussia Mönchengladbach",
];

// ── CLI arguments (S7) ────────────────────────────────────────────────
let staggerMs = 1500; // Default offset per search (plan.md §2.C)
let serial = false; // Legacy: one team after the other
let stealth: StealthMode = "balanced"; // Navigation mode (L3)
for (let i = 2; i < process.argv.length; i++) {
	const arg = process.argv[i];
	// noUncheckedIndexedAccess: the loop guard does not secure the range.
	if (arg === undefined) continue;
	if (arg === "--serial") {
		serial = true;
	} else if (arg === "--stealth") {
		const value = process.argv[++i];
		if (value === "human" || value === "balanced") stealth = value;
	} else if (arg.startsWith("--stealth=")) {
		const value = arg.slice("--stealth=".length);
		if (value === "human" || value === "balanced") stealth = value;
	} else if (arg === "--stagger") {
		const parsed = Number(process.argv[++i]);
		if (Number.isFinite(parsed)) staggerMs = Math.max(0, parsed);
	} else if (arg.startsWith("--stagger=")) {
		const parsed = Number(arg.slice("--stagger=".length));
		if (Number.isFinite(parsed)) staggerMs = Math.max(0, parsed);
	}
}
const mode: "parallel" | "serial" = serial ? "serial" : "parallel";

interface Check {
	team: string;
	ok: boolean;
	problems: string[];
	/** Quality status of the search ("ok"/"degraded"; Graceful Degrade). */
	statusLevel?: string;
	top?: { title: string; url: string; snippet: string; resolvedVia?: string };
	response?: SearchResponse;
	/** Wall time of the individual search in ms (S7). */
	durationMs?: number;
}

/** One team run: check or error + times for the wall time. */
interface TeamRun {
	team: string;
	query: string;
	check?: Check;
	error?: string;
	startMs: number;
	endMs: number;
}

function checkResult(team: string, response: SearchResponse, durationMs: number): Check {
	const problems: string[] = [];
	if (response.results.length === 0) problems.push("keine Treffer");
	const top = response.results[0];
	if (top) {
		if (!top.title || top.title.length < 3) problems.push("Titel zu kurz/leer");
		if (!/^https?:\/\//i.test(top.url)) problems.push(`URL kein http(s): ${top.url}`);
		if (/google\./i.test(new URL(top.url, "https://x.de").hostname))
			problems.push(`URL google-intern: ${top.url}`);
		if (/(\.\.\.|…|\{2,})/.test(top.url)) problems.push(`URL-Trümmer: ${top.url}`);
		if (!top.snippet || top.snippet.length < 20) problems.push("Snippet zu kurz/leer");
	}
	return {
		team,
		ok: problems.length === 0,
		problems,
		// exactOptionalPropertyTypes: set statusLevel only if present.
		...(response.status?.level !== undefined ? { statusLevel: response.status.level } : {}),
		// exactOptionalPropertyTypes: set `top` as a property only if present.
		...(top
			? {
					top: {
						title: top.title,
						url: top.url,
						snippet: top.snippet.slice(0, 160),
						// Set resolvedVia only if present.
						...(top.resolvedVia !== undefined ? { resolvedVia: top.resolvedVia } : {}),
					},
				}
			: {}),
		response,
		durationMs,
	};
}

/** Run one search and measure it as a TeamRun (throws on search errors). */
async function searchTeam(team: string, wallStart: number): Promise<TeamRun> {
	const query = `${team} News`;
	const startMs = Date.now();
	process.stdout.write(
		`[t+${((startMs - wallStart) / 1000).toFixed(1)} s] ▶ ${team} («${query}») …\n`,
	);
	try {
		const response = await googleSearch(query, {
			numResults: 3,
			cacheTtlMs: 0, // always search fresh
			stealth,
		});
		const durationMs = Date.now() - startMs;
		const check = checkResult(team, response, durationMs);
		console.log(
			`[t+${((Date.now() - wallStart) / 1000).toFixed(1)} s] ${check.ok ? "✓" : "⚠"} ${team} (${(durationMs / 1000).toFixed(1)} s, ${response.results.length} Treffer${check.top?.resolvedVia ? `, via ${check.top.resolvedVia}` : ""}${check.statusLevel === "degraded" ? " ⚠ degraded" : ""})\n    ${check.top!.title}\n    ${check.top!.url}`,
		);
		return { team, query, check, startMs, endMs: startMs + durationMs };
	} catch (err) {
		const durationMs = Date.now() - startMs;
		const message = err instanceof Error ? err.message : String(err);
		console.log(
			`[t+${((Date.now() - wallStart) / 1000).toFixed(1)} s] ✗ ${team} (${(durationMs / 1000).toFixed(1)} s): ${message}`,
		);
		return {
			team,
			query,
			error: message,
			check: { team, ok: false, problems: [`Suchfehler: ${message}`], durationMs },
			startMs,
			endMs: startMs + durationMs,
		};
	}
}

registerShutdownHooks();

// Deferred counter (S8/L6): snapshot BEFORE the searches — deferredStats.deferred
// counts at job start (while googleSearch() is running), only the after-
// snapshot after waitForDeferredResolutions() yields the difference.
const deferredBefore = getDeferredStats();

const wallStart = Date.now();
const runs: TeamRun[] = [];
if (serial) {
	// Legacy serial mode: one team after the other (old code path).
	for (const team of TEAMS) {
		runs.push(await searchTeam(team, wallStart));
	}
} else {
	// Parallel default (S7): all teams start at once, but with a stagger.
	// Promise.all — searchTeam catches its own errors, so nothing ever tips over.
	const settled = await Promise.all(
		TEAMS.map(async (team, i) => {
			if (staggerMs > 0 && i > 0) await sleep(i * staggerMs);
			return searchTeam(team, wallStart);
		}),
	);
	// Order independent of the completion moment: TEAMS order.
	runs.push(...settled);
}
const wallEnd = Date.now();
const wallMs = wallEnd - wallStart;
const durations = runs.map((r) => r.endMs - r.startMs).sort((a, b) => a - b);
// noUncheckedIndexedAccess: runs is filled per team (> 0); the
// `?? 0` guards are purely type-side.
const minMs = durations[0] ?? 0;
const maxMs = durations[durations.length - 1] ?? 0;
const medianMs = durations.length % 2 === 1
	? (durations[(durations.length - 1) / 2] ?? 0)
	: Math.round(((durations[durations.length / 2 - 1] ?? 0) + (durations[durations.length / 2] ?? 0)) / 2);

const checks: Check[] = runs.map((r) => r.check!);
const passed = checks.filter((c) => c.ok).length;

// ── Wait for deferred jobs (S7), BEFORE the report is finalized ───────
// Held tokens only mature after ~60 s; upgradeSnapshot() writes the
// deep links into the cache JSONs then. After that, post-deferred is read.
// Difference to the before-snapshot (above, before the searches) instead of a reset.
const deferredStart = Date.now();
console.log(`\nDeferred-Jobs abwarten (waitForDeferredResolutions) …`);
await waitForDeferredResolutions();
const deferredMs = Date.now() - deferredStart;
const deferredAfter = getDeferredStats();
const deferredDelta = {
	deferred: deferredAfter.deferred - deferredBefore.deferred,
	resolved: deferredAfter.resolved - deferredBefore.resolved,
};
console.log(
	`Deferred-Jobs fertig (${(deferredMs / 1000).toFixed(1)} s Wartezeit): ${deferredDelta.deferred} deferred, ${deferredDelta.resolved} post-deferred aufgelöst.`,
);

// ── resolvedVia distribution: first-pass vs. post-deferred ────────────
// first-pass:  straight from the response results of the running search.
// post-deferred: from the cache JSON of the run, resolved per query slug
// (cacheTtlMs: 0 ⇒ latest snapshot = this run).
const firstPass = viaDistribution(checks.flatMap((c) => c.response?.results ?? []));

const postDeferred: Record<string, number> = {};
for (const run of runs) {
	const jsonPath = await latestResponseJson(run.query);
	if (!jsonPath) continue;
	try {
		const cached = JSON.parse(await fsp.readFile(jsonPath, "utf8")) as SearchResponse;
		for (const [via, n] of Object.entries(viaDistribution(cached.results ?? []))) {
			postDeferred[via] = (postDeferred[via] ?? 0) + n;
		}
	} catch {
		/* ignore broken snapshot JSON */
	}
}

// ── Console report ────────────────────────────────────────────────────
console.log(`\n──────────────────────────────`);
console.log(`Ergebnis: ${passed}/${checks.length} Teams mit validem Top-Treffer`);
console.log(
	`Wall-Time: ${(wallMs / 1000).toFixed(1)} s gesamt (Modus ${mode}, Stagger ${staggerMs} ms) — pro Suche: min ${(minMs / 1000).toFixed(1)} / median ${(medianMs / 1000).toFixed(1)} / max ${(maxMs / 1000).toFixed(1)} s`,
);
console.log(`Deferred-Wartezeit nach letzter Suche: ${(deferredMs / 1000).toFixed(1)} s`);
console.log(
	`Deferred-Zähler: ${deferredDelta.deferred} Tokens deferred, ${deferredDelta.resolved} davon post-deferred aufgelöst`,
);
console.log(`URL-Auflösung first-pass:  ${viaLine(firstPass)}`);
console.log(`URL-Auflösung post-deferred: ${viaLine(postDeferred)}`);

const degraded = checks.filter((c) => c.statusLevel === "degraded");
console.log(
	degraded.length === 0
		? "Canary/Status: alle Läufe 'ok' (kein Selector-Drift)"
		: `Canary/Status: ${degraded.length} degraded-Läufe: ${degraded.map((c) => c.team).join(", ")}`,
);

for (const c of checks.filter((x) => !x.ok)) {
	console.log(`  ✗ ${c.team}: ${c.problems.join(" | ")}`);
}

// ── JSON artifact ─────────────────────────────────────────────────────
fs.mkdirSync(ARTIFACT_DIR, { recursive: true });
fs.writeFileSync(
	path_join(ARTIFACT_DIR, "bundesliga-validation.json"),
	JSON.stringify(
		{
			checkedAt: new Date().toISOString(),
			passed,
			total: checks.length,
			wall: {
				mode,
				staggerMs,
				totalMs: wallMs,
				deferredWaitMs: deferredMs,
				minMs,
				medianMs,
				maxMs,
				deferred: deferredDelta,
				perSearch: runs.map((r) => ({
					team: r.team,
					startOffsetMs: r.startMs - wallStart,
					durationMs: r.endMs - r.startMs,
				})),
			},
			viaDistribution: { firstPass, postDeferred },
			checks,
		},
		null,
		2,
	),
);
console.log(`\nDetails: ${path_join(ARTIFACT_DIR, "bundesliga-validation.json")}`);

// ── Helpers ───────────────────────────────────────────────────────────
function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

/** resolvedVia → count across all passed-in results (R2 diagnostics). */
function viaDistribution(results: SearchResult[]): Record<string, number> {
	const counts: Record<string, number> = {};
	for (const r of results) {
		const via = r.resolvedVia ?? "(unbekannt)";
		counts[via] = (counts[via] ?? 0) + 1;
	}
	return counts;
}

/** Map-like distribution as a compact console line. */
function viaLine(counts: Record<string, number>): string {
	const entries = Object.entries(counts);
	if (entries.length === 0) return "(keine Treffer)";
	return entries
		.sort((a, b) => b[1] - a[1])
		.map(([via, n]) => `${via}: ${n}`)
		.join(", ");
}

function path_join(...p: string[]): string {
	return p.join("/").replace(/\/+/g, "/");
}

process.exit(passed === checks.length ? 0 : 1);