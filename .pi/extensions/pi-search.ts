/**
 * Pi-Extension: Google-Websuche als Tool (Verdrahtungs-Schicht, S4/V4 —
 * Schemas + /psearch-Flagparser liegen in ./lib/schemas.ts).
 *
 * Registriert:
 *  - pi_search:    Top-Treffer (Standard 10) als JSON + KI-Zusammenfassung;
 *                      Param `engines` (D2/D3, A4) fährt zusätzlich/alternativ
 *                      DuckDuckGo und/oder Bing parallel (Default ["google"],
 *                      z. B. ["google","bing"] = paralleler Lauf beider);
 *                      Param `timeRange` (Q3) filtert frische Treffer
 *                      (Google tbs=qdr:d|w|m|y)
 *  - pi_ai_search: nur die Google-KI-Zusammenfassung (AI Overview)
 *  - /psearch:         Shortcut-Command für die normale Websuche
 *                      (Engine-Flags: +ddg / +both → google+duckduckgo,
 *                      +ddg-only → duckduckgo allein; +bing → google+bing,
 *                      +bing-only → bing allein, +all → alle drei;
 *                      Zeit-Flags (Q3): +day / +week / +month / +year →
 *                      timeRange)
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
import type { SearchResponse } from "../../src/types.js";
import {
	parseGsearchArgs, SEARCH_RESPONSE_SCHEMA,
} from "./lib/schemas.js";

/** Details-Form der Tools: Response + optionaler Fehler (isError-Pfad). */
type SearchToolDetails = SearchResponse & { error?: string };

/**
 * structuredContent-Cast (beide Stellen unten): AgentToolResult.structuredContent
 * ist ein JsonValue (pi-ai) — SearchResponse/SearchToolDetails sind
 * Interfaces OHNE Index-Signatur, und Interfaces bekommen (anders als
 * Type-Aliasse) keine implizite Index-Signatur → nicht direkt JsonValue-
 * zuweisbar. Cast bleibt mit Begründung (S4/V4-Entscheidung).
 */

export default function piSearchExtension(pi: ExtensionAPI) {
	pi.on("session_start", (_event, ctx) => {
		ctx.ui.notify("Google-Suche-Tools geladen (pi_search, pi_ai_search)", "info");
	});

	// Browser beim Session-Ende sofort schließen (nicht auf den 5-min-Idle-Timer warten).
	pi.on("session_shutdown", async () => {
		await closeBrowser();
	});

	pi.registerTool({
		name: "pi_search",
		label: "Google Search",
		description:
			"Websuche bei Google. Liefert die besten Treffer (Standard 10) als JSON-Struktur " +
			"(Titel, URL, Snippet) sowie die Zusammenfassung aus der Google-KI-Suche (AI Overview). " +
			"Über den Param `engines` lassen sich DuckDuckGo und Bing als weitere Quellen parallel " +
			"fahren (Test-/Vergleichszwecke): ['google','duckduckgo','bing'] fährt alle Läufe parallel " +
			"im selben Browser; die Antwort bekommt eine Sektion pro Engine (Feld `engines`). " +
			"Param `timeRange` filtert auf frische Treffer (Google tbs): day/week/month/year.",
		promptSnippet:
			"Websuche bei Google: Top-Treffer (Titel, URL, Snippet) als JSON + Google-KI-Zusammenfassung. Identische Queries bis 24 h aus dem Cache. Optional engines: 'google'|'duckduckgo'|'bing' beliebig kombiniert für parallele Läufe (Test/Vergleich); timeRange: 'day'|'week'|'month'|'year' für frische News.",
		promptGuidelines: [
			"Use pi_search when live web results or the Google AI Overview (KI-Zusammenfassung) are needed; the built-in websearch cannot provide the AI Overview.",
			"Use pi_search for German-language results or when cite-quality snippets matter; repeated queries within 24 h are served from cache without contacting Google.",
			"Pass timeRange: 'day' for fresh news (last 24 h, Google tbs=qdr:d), also 'week'/'month'/'year' for a wider time window; without it, legacy articles can dominate news queries.",
			"Pass engines: ['google', 'duckduckgo'] to pi_search to run both engines in parallel (DuckDuckGo as a second, independent source for testing/comparison); the response then carries a per-engine section under `engines`. DuckDuckGo provides no AI Overview — only the google section has aiSummary.",
			"Pass engines: ['google', 'bing'] (or any combination of 'google'/'duckduckgo'/'bing') to add Bing as a further parallel source; like DuckDuckGo, Bing provides no AI Overview — only the google section has aiSummary.",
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
					Type.Union([
						Type.Literal("google"),
						Type.Literal("duckduckgo"),
						Type.Literal("bing"),
					]),
					{
						description:
							"Engines, die parallel gefahren werden: Default/fehlend = ['google'] " +
							"(Rückwärtskompatibilität); z. B. ['google','duckduckgo','bing'] = alle " +
							"Läufe parallel (je eigener Page im selben Browser). Top-Level " +
							"results/aiSummary bleiben die Referenz-Sektion (google, wenn konfiguriert, " +
							"sonst erstes Element der Liste); Ausfall einer Engine degradiert nur " +
							"(Status-Note). DDG und Bing liefern kein aiSummary.",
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
					// Cast: Interface ohne Index-Signatur → JsonValue (siehe Kopf).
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
					content: [{ type: "text", text: `pi_search fehlgeschlagen: ${message}` }],
					details,
					// Cast: Interface ohne Index-Signatur → JsonValue (siehe Kopf).
					structuredContent: details as unknown as JsonValue,
					isError: true,
				};
			}
		},

		renderCall(args, theme) {
			let text = theme.fg("toolTitle", theme.bold("pi_search ")) + theme.fg("muted", `"${args.query}"`);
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
		name: "pi_ai_search",
		label: "Google AI Search",
		description:
			"Fragt nur die Google-KI-Zusammenfassung (AI Overview / KI-Übersicht) zu einem Prompt ab " +
			"und gibt deren Zusammenfassung als Text zurück.",
		promptSnippet: "Nur die Google-KI-Zusammenfassung (AI Overview) zu einem Prompt.",
		promptGuidelines: [
			"Use pi_ai_search when only the Google AI Overview (KI-Zusammenfassung) to a question is needed, without the result list.",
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
					content: [{ type: "text", text: `pi_ai_search fehlgeschlagen: ${message}` }],
					details: { prompt: params.prompt, summary: null, error: message },
					isError: true,
				};
			}
		},

		renderCall(args, theme) {
			const prompt = String((args as { prompt?: string }).prompt ?? "");
			return new Text(theme.fg("toolTitle", theme.bold("pi_ai_search ")) + theme.fg("muted", `"${prompt}"`), 0, 0);
		},

		renderResult(result, { expanded }, theme) {
			const text = result.content[0];
			const raw = text?.type === "text" ? text.text : "";
			const shown = expanded ? raw : raw.slice(0, 300);
			return new Text(theme.fg("accent", "KI: ") + shown, 0, 0);
		},
	});

	pi.registerCommand("psearch", {
		description:
			"Google-Websuche: /psearch <query> [+ddg] [+ddg-only] [+bing] [+bing-only] [+all] " +
			"[+day|+week|+month|+year]  (+ddg/+both = google+duckduckgo parallel, +ddg-only = nur " +
			"DuckDuckGo, +bing = google+bing parallel, +bing-only = nur Bing, +all = alle drei, " +
			"+day/+week/+month/+year = Zeitfilter tbs)",
		handler: async (args, ctx: ExtensionCommandContext) => {
			const { query, engines, timeRange } = parseGsearchArgs(args);
			if (!query) {
				ctx.ui.notify(
					"Verwendung: /psearch <suchbegriff> [+ddg] [+ddg-only] [+bing] [+bing-only] [+all] " +
						"[+day|+week|+month|+year]  (+ddg/+both = google+duckduckgo parallel, " +
						"+ddg-only = nur DuckDuckGo, +bing = google+bing parallel, +bing-only = nur " +
						"Bing, +all = alle drei Engines, +day/+week/+month/+year = Zeitfilter tbs)",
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