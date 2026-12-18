/**
 * Live-Validierung des Parsers: 1 News-Suche pro Team der 1. Bundesliga
 * (Saison 2026/27, Stand via Google-KI-Übersicht bestätigt).
 *
 *   npm run validate:bundesliga [--stagger <ms>] [--serial] [--stealth <balanced|human>]
 *
 * Modus (S7):
 *  - parallel (Default): alle 18 Teams starten gleichzeitig, aber
 *    gestaggers — Suche i startet bei i * staggerMs (Default 1500 ms,
 *    0 erlaubt). Der Stagger ersetzt den 8–25-s-Throttle im Warm-Fall
 *    (18 Tabs in einer Session = Frequency-Signatur-Risiko).
 *  - --serial: Legacy-Modus — ein Team nach dem anderen.
 *  - --stealth: Navigations-Modus (L3) — balanced (Default, Direkt-URL als
 *    Primärpfad) oder human (Startseite + Tippen, alter Pfad).
 *
 * Prüft pro Team:
 *  - mindestens 1 Treffer (numResults: 3)
 *  - Titel nicht leer
 *  - URL: http(s), extern (nicht google.*), kein "…"/"..."-Trümmer
 *  - Snippet nicht leer
 *  - Wall-Time: gesamt (erster Start → letzte Suche fertig) + Einzelzeit
 *  - via-Verteilung first-pass (aus der Response) vs. post-deferred
 *    (aus dem Cache-JSON nach waitForDeferredResolutions())
 *
 * Post-deferred-Verteilung: der Snapshot-Pfad wird NICHT durch die
 * Response durchgereicht, sondern per Query-Slug im Cache-Verzeichnis
 * aufgelöst (persist.latestResponseJson). Da hier cacheTtlMs: 0 läuft
 * (immer frisch), ist der neueste Snapshot genau der Lauf dieses Reports.
 *
 * Ergebnis: Konsole-Tabelle + test-artifacts/bundesliga-validation.json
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

/** Die 18 Teams der 1. Bundesliga 2026/27. */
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

// ── CLI-Argumente (S7) ────────────────────────────────────────────────
let staggerMs = 1500; // Default-Versatz pro Suche (plan.md §2.C)
let serial = false; // Legacy: ein Team nach dem anderen
let stealth: StealthMode = "balanced"; // Navigations-Modus (L3)
for (let i = 2; i < process.argv.length; i++) {
	const arg = process.argv[i];
	// noUncheckedIndexedAccess: Loop-Guard sichert den Bereich nicht.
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
	/** Qualitäts-Status der Suche ("ok"/"degraded"; Graceful Degrade). */
	statusLevel?: string;
	top?: { title: string; url: string; snippet: string; resolvedVia?: string };
	response?: SearchResponse;
	/** Wall-Time der Einzel-Suche in ms (S7). */
	durationMs?: number;
}

/** Ein gefahrener Team-Lauf: Check oder Fehler + Zeiten für die Wall-Time. */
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
		// exactOptionalPropertyTypes: statusLevel nur setzen, wenn vorhanden.
		...(response.status?.level !== undefined ? { statusLevel: response.status.level } : {}),
		// exactOptionalPropertyTypes: `top` nur als Property setzen, wenn vorhanden.
		...(top
			? {
					top: {
						title: top.title,
						url: top.url,
						snippet: top.snippet.slice(0, 160),
						// resolvedVia nur setzen, wenn vorhanden.
						...(top.resolvedVia !== undefined ? { resolvedVia: top.resolvedVia } : {}),
					},
				}
			: {}),
		response,
		durationMs,
	};
}

/** Eine Suche fahren und als TeamRun vermessen (wirft bei Suchfehlern). */
async function searchTeam(team: string, wallStart: number): Promise<TeamRun> {
	const query = `${team} News`;
	const startMs = Date.now();
	process.stdout.write(
		`[t+${((startMs - wallStart) / 1000).toFixed(1)} s] ▶ ${team} («${query}») …\n`,
	);
	try {
		const response = await googleSearch(query, {
			numResults: 3,
			cacheTtlMs: 0, // immer frisch suchen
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

// Deferred-Zähler (S8/L6): Snapshot VOR den Suchen — deferredStats.deferred
// zählt bei Job-Start (während googleSearch() läuft), erst der Nachher-
// Snapshot nach waitForDeferredResolutions() ergibt die Differenz.
const deferredBefore = getDeferredStats();

const wallStart = Date.now();
const runs: TeamRun[] = [];
if (serial) {
	// Legacy-Serial-Modus: ein Team nach dem anderen (alter Codepfad).
	for (const team of TEAMS) {
		runs.push(await searchTeam(team, wallStart));
	}
} else {
	// Parallel-Default (S7): alle Teams starten gleichzeitig, aber gestaggers.
	// Promise.all — searchTeam fängt eigene Fehler, also kippt nie was.
	const settled = await Promise.all(
		TEAMS.map(async (team, i) => {
			if (staggerMs > 0 && i > 0) await sleep(i * staggerMs);
			return searchTeam(team, wallStart);
		}),
	);
	// Reihenfolge unabhängig vom Fertigstellungsmoment: TEAMS-Reihenfolge.
	runs.push(...settled);
}
const wallEnd = Date.now();
const wallMs = wallEnd - wallStart;
const durations = runs.map((r) => r.endMs - r.startMs).sort((a, b) => a - b);
// noUncheckedIndexedAccess: runs ist pro Team gefüllt (> 0); die
// `?? 0`-Guards sind rein typseitig.
const minMs = durations[0] ?? 0;
const maxMs = durations[durations.length - 1] ?? 0;
const medianMs = durations.length % 2 === 1
	? (durations[(durations.length - 1) / 2] ?? 0)
	: Math.round(((durations[durations.length / 2 - 1] ?? 0) + (durations[durations.length / 2] ?? 0)) / 2);

const checks: Check[] = runs.map((r) => r.check!);
const passed = checks.filter((c) => c.ok).length;

// ── Deferred-Jobs abwarten (S7), BEVOR der Report finalisiert wird ────
// Held-Tokens reifen erst nach ~60 s; upgradeSnapshot() schreibt die
// Deep-Links dann in die Cache-JSONs. Danach wird post-deferred gelesen.
// Differenz zum Vorher-Snapshot (oben, vor den Suchen) statt Reset.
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

// ── resolvedVia-Verteilung: first-pass vs. post-deferred ──────────────
// first-pass:  direkt aus den Response-Results der laufenden Suche.
// post-deferred: aus dem Cache-JSON des Laufs, per Query-Slug aufgelöst
// (cacheTtlMs: 0 ⇒ jüngster Snapshot = dieser Lauf).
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
		/* kaputtes Snapshot-JSON ignorieren */
	}
}

// ── Konsole-Report ────────────────────────────────────────────────────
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

// ── JSON-Artefakt ─────────────────────────────────────────────────────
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

/** resolvedVia → Anzahl über alle übergebenen Treffer (R2-Diagnostik). */
function viaDistribution(results: SearchResult[]): Record<string, number> {
	const counts: Record<string, number> = {};
	for (const r of results) {
		const via = r.resolvedVia ?? "(unbekannt)";
		counts[via] = (counts[via] ?? 0) + 1;
	}
	return counts;
}

/** Map-artige Verteilung als kompakte Konsole-Zeile. */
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