/**
 * Pi-Extension: Google-Websuche als Tool.
 *
 * Registriert:
 *  - google_search:    Top-Treffer (Standard 10) als JSON + KI-Zusammenfassung;
 *                      Param `engines` (D2/D3) fährt zusätzlich/alternativ
 *                      DuckDuckGo parallel (Default ["google"],
 *                      ["google","duckduckgo"] = paralleler Lauf beider);
 *                      Param `timeRange` (Q3) filtert frische Treffer
 *                      (Google tbs=qdr:d|w|m|y)
 *  - google_ai_search: nur die Google-KI-Zusammenfassung (AI Overview)
 *  - /gsearch:         Shortcut-Command für die normale Websuche
 *                      (Engine-Flags: +ddg / +both → google+duckduckgo,
 *                      +ddg-only → duckduckgo allein; Zeit-Flags (Q3):
 *                      +day / +week / +month / +year → timeRange)
 *  - /cache:           Such-Cache anzeigen (list) oder zurücksetzen (clear)
 *
 * Läuft über einen sichtbaren, echten Chrome (nicht headless) mit eigenem
 * persistenten Profil. Kein Bot-Erkennungsumgehung: Bei Captcha wird abgebrochen.
 *
 * Pi-native Integration (docs/extensions.md):
 *  - executionMode "sequential": beide Tools teilen sich denselben Chrome/Context
 *  - outputSchema/structuredContent: strukturiertes SearchResponse für Skripte
 *  - isError: Captcha/Parser-Fehler kommen als Resultat (mit Grund) zurück
 *  - signal/onUpdate: Abbruch + Fortschrittsanzeige in der Tool-UI
 *  - renderCall/renderResult: kompakte TUI-Darstellung
 */
import {
	type ExtensionAPI,
	type ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
// Nur Typ-Import (wird beim Transpilieren gelöscht): structuredContent ist
// bei Pi ein JsonValue — SearchResponse/Details sind Interfaces ohne
// Index-Signatur, deshalb hier typseitig nach JsonValue casten.
import type { JsonValue } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { googleSearch } from "../../src/search.js";
import { googleAiSearch } from "../../src/aiSearch.js";
import { cacheStats, clearCache } from "../../src/persist.js";
import { closeBrowser } from "../../src/browser.js";
import type { EngineId, SearchResponse, TimeRange } from "../../src/types.js";

/** Details-Form der Tools: Response + optionaler Fehler (isError-Pfad). */
type SearchToolDetails = SearchResponse & { error?: string };

const RESULT_ITEM_SCHEMA = Type.Object({
	position: Type.Number(),
	title: Type.String(),
	// url bleibt String: bei URL-losen Rettungen (Q1) ist es "" — der
	// Treffer wird über Titel/Snippet gerettet (resolvedVia: "title").
	url: Type.String(),
	snippet: Type.String(),
	resolvedVia: Type.Optional(Type.String()),
});

/** Phasen-Breakdown eines Engine-Laufs (EngineSearchSection.phaseTimings). */
const PHASE_TIMING_SCHEMA = Type.Object({
	name: Type.String(),
	ms: Type.Number(),
	capped: Type.Optional(Type.Boolean()),
});

/**
 * Ergebnis-Sektion einer einzelnen Engine (src/types.ts EngineSearchSection,
 * D2). Bewusst lose: DDG lässt aiSummary weg, alte Snapshots kennen die
 * Sektion nicht → alles Optional bzw. erweiterbar.
 */
const ENGINE_SECTION_SCHEMA = Type.Object({
	results: Type.Array(RESULT_ITEM_SCHEMA),
	aiSummary: Type.Optional(Type.Union([Type.String(), Type.Null()])),
	status: Type.Object({
		level: Type.String(),
		notes: Type.Array(Type.String()),
	}),
	phaseTimings: Type.Array(PHASE_TIMING_SCHEMA),
	wallTimeMs: Type.Number(),
});

/** outputSchema der Websuche (loosely typed, damit beide Pfade passen). */
const SEARCH_RESPONSE_SCHEMA = Type.Object({
	query: Type.String(),
	results: Type.Array(RESULT_ITEM_SCHEMA),
	aiSummary: Type.Union([Type.String(), Type.Null()]),
	searchedAt: Type.String(),
	source: Type.String(),
	/**
	 * Per-Engine-Sektionen (D2): nur pro TATSÄCHLICH gefahrener Engine
	 * vorhanden (ddg-only → nur duckduckgo); fehlt in alten Cache-Snapshots.
	 */
	engines: Type.Optional(
		Type.Object({
			google: Type.Optional(ENGINE_SECTION_SCHEMA),
			duckduckgo: Type.Optional(ENGINE_SECTION_SCHEMA),
		}),
	),
	status: Type.Optional(
		Type.Object({
			level: Type.String(),
			notes: Type.Array(Type.String()),
		}),
	),
	error: Type.Optional(Type.String()),
});

/**
 * /gsearch-Args zerlegen (D3 + Q3): Engine- UND Zeit-Flags als eigene
 * Wörter abziehen, Rest = Query. Einfaches Muster — Flags werden
 * case-insensitive gesucht:
 *  - "+ddg" / "+both"      → engines ["google", "duckduckgo"] (parallel)
 *  - "+ddg-only" / "+ddgonly" → engines ["duckduckgo"] (allein)
 *  - "+google"             → No-Op (Default), setzt engines nur falls
 *                            vorher kein anderes Flag lief
 *  - "+day" / "+week" / "+month" / "+year" (Q3) → timeRange
 *    (Google tbs=qdr:d|w|m|y — frische News ohne Legacy-Dominanz)
 * ohne Flag → engines weggelassen → googleSearch-Default ["google"];
 * ohne Zeit-Flag → timeRange weggelassen (kein tbs-Parameter).
 * Exportiert für den Extension-Parameter-Test (test/query-filters.test.ts).
 */
export function parseGsearchArgs(args: string): {
	query: string;
	engines?: EngineId[];
	timeRange?: TimeRange;
} {
	let engines: EngineId[] | undefined;
	let timeRange: TimeRange | undefined;
	const queryWords: string[] = [];
	for (const word of args.trim().split(/\s+/)) {
		if (!word) continue;
		const flag = word.toLowerCase();
		if (flag === "+ddg" || flag === "+both") {
			engines = ["google", "duckduckgo"];
		} else if (flag === "+ddg-only" || flag === "+ddgonly") {
			engines = ["duckduckgo"];
		} else if (flag === "+google") {
			engines ??= ["google"];
		} else if (
			flag === "+day" || flag === "+week" || flag === "+month" || flag === "+year"
		) {
			timeRange = flag.slice(1) as TimeRange;
		} else {
			queryWords.push(word);
		}
	}
	return {
		query: queryWords.join(" "),
		...(engines !== undefined ? { engines } : {}),
		...(timeRange !== undefined ? { timeRange } : {}),
	};
}

export default function googleSearchExtension(pi: ExtensionAPI) {
	pi.on("session_start", async (_event, ctx) => {
		ctx.ui.notify("Google-Suche-Tools geladen (google_search, google_ai_search)", "info");
	});

	// Browser beim Session-Ende sofort schließen (nicht auf den 5-min-Idle-Timer warten).
	pi.on("session_shutdown", async () => {
		await closeBrowser();
	});

	pi.registerTool({
		name: "google_search",
		label: "Google Search",
		description:
			"Websuche bei Google. Liefert die besten Treffer (Standard 10) als JSON-Struktur " +
			"(Titel, URL, Snippet) sowie die Zusammenfassung aus der Google-KI-Suche (AI Overview). " +
			"Über den Param `engines` lässt sich DuckDuckGo als zweite Quelle parallel dazu fahren " +
			"(Test-/Vergleichszwecke): ['google','duckduckgo'] fährt beide Läufe parallel im selben " +
			"Browser; die Antwort bekommt eine Sektion pro Engine (Feld `engines`). " +
			"Param `timeRange` filtert auf frische Treffer (Google tbs): day/week/month/year.",
		promptSnippet:
			"Websuche bei Google: Top-Treffer (Titel, URL, Snippet) als JSON + Google-KI-Zusammenfassung. Identische Queries bis 24 h aus dem Cache. Optional engines: ['google','duckduckgo'] für parallelen DDG-Lauf (Test/Vergleich); timeRange: 'day'|'week'|'month'|'year' für frische News.",
		promptGuidelines: [
			"Use google_search when live web results or the Google AI Overview (KI-Zusammenfassung) are needed; the built-in websearch cannot provide the AI Overview.",
			"Use google_search for German-language results or when cite-quality snippets matter; repeated queries within 24 h are served from cache without contacting Google.",
			"Pass timeRange: 'day' for fresh news (last 24 h, Google tbs=qdr:d), also 'week'/'month'/'year' for a wider time window; without it, legacy articles can dominate news queries.",
			"Pass engines: ['google', 'duckduckgo'] to google_search to run both engines in parallel (DuckDuckGo as a second, independent source for testing/comparison); the response then carries a per-engine section under `engines`. DuckDuckGo provides no AI Overview — only the google section has aiSummary.",
		],
		parameters: Type.Object({
			query: Type.String({ description: "Der Suchbegriff oder die Frage." }),
			numResults: Type.Optional(
				Type.Number({ description: "Maximale Anzahl Treffer (1–20, Standard 10)." }),
			),
			language: Type.Optional(
				Type.String({ description: "Sprachparameter für Google, z. B. 'de' oder 'en'. Standard 'de'." }),
			),
			cacheTtlMs: Type.Optional(
				Type.Number({
					description:
						"Cache-Alter in ms: gespeicherte Response dieser Query wird bis dahin ohne Google-Besuch " +
						"ausgeliefert. Standard 24 h; 0 = immer frisch suchen.",
				}),
			),
			stealth: Type.Optional(
				Type.Union([Type.Literal("balanced"), Type.Literal("human")], {
					description:
					"Navigations-Modus: balanced = Direkt-URL /search?q=… als Primärpfad (Standard), " +
					"human = wie bisher Startseite laden + Query eintippen.",
				}),
			),
			deadlineMs: Type.Optional(
				Type.Number({
					description:
						"Gesamt-Budget der Suche in ms (inkl. Deferred-Start): Phasen werden auf das Rest-" +
						"Budget geklemmt; bei Überschreitung kommt ein Teilergebnis mit Status-Note. Standard 15000.",
				}),
			),
			engines: Type.Optional(
				Type.Array(
					Type.Union([Type.Literal("google"), Type.Literal("duckduckgo")]),
					{
						description:
							"Engines, die parallel gefahren werden: Default/fehlend = ['google'] " +
							"(Rückwärtskompatibilität); ['google','duckduckgo'] = beide Läufe parallel " +
							"(DuckDuckGo als Test-/Vergleichsquelle, je eigener Page im selben Browser). " +
							"Top-Level results/aiSummary bleiben die Google-Sektion; DDG-Ausfall degradiert " +
							"nur (Status-Note).",
					},
				),
			),
			timeRange: Type.Optional(
				Type.Union(
					[Type.Literal("day"), Type.Literal("week"), Type.Literal("month"), Type.Literal("year")],
					{
						description:
							"Zeitfilter (Google tbs=qdr:d|w|m|y): day = letzte 24 h, week = 7 Tage, " +
							"month = 30 Tage, year = 12 Monate. Für frische News ohne " +
							"Legacy-Artikel-Dominanz.",
					},
				),
			),
		}),
		outputSchema: SEARCH_RESPONSE_SCHEMA,
		// Seriell: beide Tools teilen sich denselben Chrome/Context; parallele
		// Tool-Calls würden Warmup/Tippen gegenseitig stören (SERP-Parse leer).
		executionMode: "sequential",

		async execute(_toolCallId, params, signal, onUpdate) {
			const progress = (msg: string) =>
				onUpdate?.({ content: [{ type: "text", text: msg }], details: undefined });
			try {
				const response = await googleSearch(params.query, {
					// exactOptionalPropertyTypes: optionale Parameter/Signal nur
					// durchreichen, wenn gesetzt (undefined ≠ weggelassen).
					...(params.numResults !== undefined ? { numResults: params.numResults } : {}),
					...(params.language !== undefined ? { language: params.language } : {}),
					...(params.cacheTtlMs !== undefined ? { cacheTtlMs: params.cacheTtlMs } : {}),
					...(params.stealth !== undefined ? { stealth: params.stealth } : {}),
					...(params.deadlineMs !== undefined ? { deadlineMs: params.deadlineMs } : {}),
					...(params.engines !== undefined ? { engines: params.engines } : {}),
					...(params.timeRange !== undefined ? { timeRange: params.timeRange } : {}),
					...(signal !== undefined ? { signal } : {}),
					onProgress: progress,
				});
				return {
					content: [{ type: "text", text: JSON.stringify(response, null, 2) }],
					details: response,
					structuredContent: response as unknown as JsonValue,
				};
			} catch (err) {
				// Fehler als Resultat zurückgeben (isError), nicht werfen:
				// Modell und Render sehen den Grund, Skripte bekommen structuredContent.
				const message = err instanceof Error ? err.message : String(err);
				const details: SearchToolDetails = {
					query: params.query,
					results: [],
					aiSummary: null,
					searchedAt: new Date().toISOString(),
					source: "google",
					error: message,
				};
				return {
					content: [{ type: "text", text: `google_search fehlgeschlagen: ${message}` }],
					details,
					structuredContent: details as unknown as JsonValue,
					isError: true,
				};
			}
		},

		renderCall(args, theme) {
			let text = theme.fg("toolTitle", theme.bold("google_search ")) + theme.fg("muted", `"${args.query}"`);
			if (args.numResults) text += theme.fg("accent", ` ×${args.numResults}`);
			if (Array.isArray(args.engines) && args.engines.length > 0) {
				text += theme.fg("accent", ` ×engines:${args.engines.join("+")}`);
			}
			if (typeof args.timeRange === "string" && args.timeRange) {
				text += theme.fg("accent", ` ×${args.timeRange}`);
			}
			return new Text(text, 0, 0);
		},

		renderResult(result, { expanded }, theme) {
			const details = result.details as SearchToolDetails | undefined;
			if (!details) {
				const text = result.content[0];
				return new Text(text?.type === "text" ? text.text : "", 0, 0);
			}
			if (details.error) {
				return new Text(theme.fg("error", `✗ ${details.error}`), 0, 0);
			}
			// engines-Record (D2): pro Engine kompakt „google: 8 Treffer · …“;
			// ohne engines-Record die bekannte Gesamt-Trefferzeile.
			const headerParts: string[] = [];
			for (const [id, section] of Object.entries(details.engines ?? {})) {
				if (!section) continue;
				headerParts.push(
					theme.fg("accent", `${id}: ${section.results.length} Treffer`) +
						(section.status.level === "degraded"
							? theme.fg("warning", ` ⚠ ${(section.status.notes ?? []).join("; ")}`)
							: ""),
				);
			}
			if (headerParts.length === 0) {
				headerParts.push(theme.fg("success", `${details.results.length} Treffer`));
			}
			let text =
				headerParts.join(theme.fg("muted", " · ")) +
				theme.fg("muted", ` · „${details.query}"`) +
				(details.aiSummary ? theme.fg("accent", " · KI-Zusammenfassung ✓") : "") +
				// Top-Level-Degrade-Note nur ohne engines-Sektionen zeigen (die
				// Sektions-Notes führen dieselbe Info dann schon).
				(!details.engines && details.status?.level === "degraded")
					? theme.fg("warning", ` · ⚠ ${(details.status?.notes ?? []).join("; ")}`)
					: "";
			if (expanded) {
				text +=
					"\n" +
					details.results
						.map(
							(r) =>
								`  ${r.position}. ${r.title}${r.resolvedVia ? theme.fg("muted", ` [${r.resolvedVia}]`) : ""}` +
								`\n     ${r.url}`,
						)
						.join("\n");
			}
			return new Text(text, 0, 0);
		},
	});

	pi.registerTool({
		name: "google_ai_search",
		label: "Google AI Search",
		description:
			"Fragt nur die Google-KI-Zusammenfassung (AI Overview / KI-Übersicht) zu einem Prompt ab " +
			"und gibt deren Zusammenfassung als Text zurück.",
		promptSnippet: "Nur die Google-KI-Zusammenfassung (AI Overview) zu einem Prompt.",
		promptGuidelines: [
			"Use google_ai_search when only the Google AI Overview (KI-Zusammenfassung) to a question is needed, without the result list.",
		],
		parameters: Type.Object({
			prompt: Type.String({ description: "Die Frage oder der Prompt für die KI-Suche." }),
			language: Type.Optional(
				Type.String({ description: "Sprachparameter für Google, z. B. 'de' oder 'en'. Standard 'de'." }),
			),
		}),
		executionMode: "sequential",

		async execute(_toolCallId, params, signal, onUpdate) {
			const progress = (msg: string) =>
				onUpdate?.({ content: [{ type: "text", text: msg }], details: undefined });
			try {
				const summary = await googleAiSearch(params.prompt, {
					// exactOptionalPropertyTypes: nur gesetzte Werte durchreichen.
					...(params.language !== undefined ? { language: params.language } : {}),
					...(signal !== undefined ? { signal } : {}),
					onProgress: progress,
				});
				return {
					content: [{ type: "text", text: summary }],
					details: { prompt: params.prompt, summary },
				};
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				return {
					content: [{ type: "text", text: `google_ai_search fehlgeschlagen: ${message}` }],
					details: { prompt: params.prompt, summary: null, error: message },
					isError: true,
				};
			}
		},

		renderCall(args, theme) {
			const prompt = String((args as { prompt?: string }).prompt ?? "");
			return new Text(theme.fg("toolTitle", theme.bold("google_ai_search ")) + theme.fg("muted", `"${prompt}"`), 0, 0);
		},

		renderResult(result, { expanded }, theme) {
			const text = result.content[0];
			const raw = text?.type === "text" ? text.text : "";
			const shown = expanded ? raw : raw.slice(0, 300);
			return new Text(theme.fg("accent", "KI: ") + shown, 0, 0);
		},
	});

	pi.registerCommand("gsearch", {
		description:
			"Google-Websuche: /gsearch <query> [+ddg] [+ddg-only] [+day|+week|+month|+year]  " +
			"(+ddg/+both = google+duckduckgo parallel, +ddg-only = nur DuckDuckGo, " +
			"+day/+week/+month/+year = Zeitfilter tbs)",
		handler: async (args, ctx: ExtensionCommandContext) => {
			const { query, engines, timeRange } = parseGsearchArgs(args);
			if (!query) {
				ctx.ui.notify(
					"Verwendung: /gsearch <suchbegriff> [+ddg] [+ddg-only] [+day|+week|+month|+year]  " +
						"(+ddg/+both = google+duckduckgo parallel, +ddg-only = nur DuckDuckGo, " +
						"+day/+week/+month/+year = Zeitfilter tbs)",
					"warning",
				);
				return;
			}
			try {
				const response = await googleSearch(query, {
					...(engines !== undefined ? { engines } : {}),
					...(timeRange !== undefined ? { timeRange } : {}),
				});
				// Pro-Engine-Zeilen, falls die engines-Sektionen gefahren wurden.
				const engineLines: string[] = [];
				for (const [id, section] of Object.entries(response.engines ?? {})) {
					if (!section) continue;
					engineLines.push(
						`${id}: ${section.results.length} Treffer (${(section.wallTimeMs / 1000).toFixed(1)} s, ${section.status.level})`,
					);
				}
				const lines = [
					`Google-Suche: ${response.results.length} Treffer` +
						(response.aiSummary ? " + KI-Zusammenfassung" : " (keine KI-Zusammenfassung)"),
					...engineLines,
					"",
					...response.results.map((r) => `${r.position}. ${r.title}\n   ${r.url}`),
				];
				ctx.ui.notify(lines.join("\n"), "info");
			} catch (err) {
				ctx.ui.notify(err instanceof Error ? err.message : String(err), "error");
			}
		},
	});

	pi.registerCommand("cache", {
		description: "Such-Cache: /cache list (Stats) oder /cache clear (zurücksetzen)",
		handler: async (args, ctx: ExtensionCommandContext) => {
			const sub = args.trim().toLowerCase();
			if (sub === "clear") {
				const removed = await clearCache();
				ctx.ui.notify(`Such-Cache zurückgesetzt: ${removed} Queries gelöscht (.cache/google).`, "info");
				return;
			}
			if (sub === "" || sub === "list") {
				const stats = await cacheStats();
				if (stats.length === 0) {
					ctx.ui.notify("Such-Cache ist leer (0 Queries).", "info");
					return;
				}
				const lines = [
					`Such-Cache: ${stats.length} Queries (max. 100, LRU):`,
					...stats.map((s) => {
						const age =
							s.maxAgeMs === null
								? "kein JSON"
								: s.maxAgeMs < 60_000
									? `${Math.round(s.maxAgeMs / 1000)} s alt`
									: s.maxAgeMs < 3_600_000
										? `${Math.round(s.maxAgeMs / 60_000)} min alt`
										: `${(s.maxAgeMs / 3_600_000).toFixed(1)} h alt`;
						return `${s.slug} — ${s.snapshots} Snapshots, ${age}`;
					}),
				];
				ctx.ui.notify(lines.join("\n"), "info");
				return;
			}
			ctx.ui.notify("Verwendung: /cache list | /cache clear", "warning");
		},
	});
}
