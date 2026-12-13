/**
 * Live-Validierung des Parsers: 1 News-Suche pro Team der 1. Bundesliga
 * (Saison 2026/27, Stand via Google-KI-Übersicht bestätigt).
 *
 *   npm run validate:bundesliga
 *
 * Prüft pro Team:
 *  - mindestens 1 Treffer (numResults: 3)
 *  - Titel nicht leer
 *  - URL: http(s), extern (nicht google.*), kein "…"/"..."-Trümmer
 *  - Snippet nicht leer
 * Ergebnis: Konsole-Tabelle + test-artifacts/bundesliga-validation.json
 */
import * as fs from "node:fs";
import { googleSearch, registerShutdownHooks } from "../src/search.js";
import { ARTIFACT_DIR } from "../src/paths.js";
import type { SearchResponse } from "../src/types.js";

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

interface Check {
	team: string;
	ok: boolean;
	problems: string[];
	/** Qualitäts-Status der Suche ("ok"/"degraded"; Graceful Degrade). */
	statusLevel?: string;
	top?: { title: string; url: string; snippet: string; resolvedVia?: string };
	response?: SearchResponse;
}

function checkResult(team: string, response: SearchResponse): Check {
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
		statusLevel: response.status?.level,
		top: top && {
			title: top.title,
			url: top.url,
			snippet: top.snippet.slice(0, 160),
			resolvedVia: top.resolvedVia,
		},
		response,
	};
}

registerShutdownHooks();

const checks: Check[] = [];
for (const team of TEAMS) {
	const query = `${team} News`;
	process.stdout.write(`\n=== ${team} («${query}») … `);
	try {
		const response = await googleSearch(query, {
			numResults: 3,
			cacheTtlMs: 0, // immer frisch suchen
		});
		const check = checkResult(team, response);
		checks.push(check);
		console.log(
			check.ok
				? `OK (${response.results.length} Treffer${check.top?.resolvedVia ? `, via ${check.top.resolvedVia}` : ""}${check.statusLevel === "degraded" ? " ⚠ degraded" : ""})\n    ${check.top!.title}\n    ${check.top!.url}`
				: `PROBLEME: ${check.problems.join(" | ")}`,
		);
	} catch (err) {
		checks.push({ team, ok: false, problems: [`Suchfehler: ${err instanceof Error ? err.message : String(err)}`] });
		console.log(`FEHLER: ${err instanceof Error ? err.message : String(err)}`);
	}
}

const passed = checks.filter((c) => c.ok).length;
console.log(`\n──────────────────────────────`);
console.log(`Ergebnis: ${passed}/${checks.length} Teams mit validem Top-Treffer`);

// resolvedVia-Verteilung über ALLE Treffer aller Suchen (R2-Diagnostik):
// zeigt, wie oft Google /goto-Tokens aussendet und wie oft der cite-Fallback
// eingreifen musste.
const viaCounts: Record<string, number> = {};
for (const c of checks) {
	for (const r of c.response?.results ?? []) {
		const via = r.resolvedVia ?? "(unbekannt)";
		viaCounts[via] = (viaCounts[via] ?? 0) + 1;
	}
}
const viaLine = Object.entries(viaCounts)
	.sort((a, b) => b[1] - a[1])
	.map(([via, n]) => `${via}: ${n}`)
	.join(", ");
console.log(`URL-Auflösung über alle Treffer: ${viaLine || "(keine Treffer)"}`);

const degraded = checks.filter((c) => c.statusLevel === "degraded");
console.log(
	degraded.length === 0
		? "Canary/Status: alle Läufe 'ok' (kein Selector-Drift)"
		: `Canary/Status: ${degraded.length} degraded-Läufe: ${degraded.map((c) => c.team).join(", ")}`,
);

for (const c of checks.filter((x) => !x.ok)) {
	console.log(`  ✗ ${c.team}: ${c.problems.join(" | ")}`);
}

fs.mkdirSync(ARTIFACT_DIR, { recursive: true });
fs.writeFileSync(
	path_join(ARTIFACT_DIR, "bundesliga-validation.json"),
	JSON.stringify({ checkedAt: new Date().toISOString(), passed, total: checks.length, checks }, null, 2),
);
console.log(`\nDetails: ${path_join(ARTIFACT_DIR, "bundesliga-validation.json")}`);

function path_join(...p: string[]): string {
	return p.join("/").replace(/\/+/g, "/");
}

process.exit(passed === checks.length ? 0 : 1);