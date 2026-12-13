/**
 * Pi-Extension: Google-Websuche als Tool.
 *
 * Registriert:
 *  - google_search:    Top-Treffer (Standard 10) als JSON + KI-Zusammenfassung
 *  - google_ai_search: nur die Google-KI-Zusammenfassung (AI Overview)
 *  - /gsearch:         Shortcut-Command für die normale Websuche
 *  - /cache:           Such-Cache anzeigen (list) oder zurücksetzen (clear)
 *
 * Läuft über einen sichtbaren, echten Chrome (nicht headless) mit eigenem
 * persistenten Profil. Kein Bot-Erkennungsumgehung: Bei Captcha wird abgebrochen.
 */
import {
	type ExtensionAPI,
	type ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { googleSearch } from "../../src/search.js";
import { googleAiSearch } from "../../src/aiSearch.js";
import { cacheStats, clearCache } from "../../src/persist.js";

export default function googleSearchExtension(pi: ExtensionAPI) {
	pi.on("session_start", async (_event, ctx) => {
		ctx.ui.notify("Google-Suche-Tools geladen (google_search, google_ai_search)", "info");
	});

	pi.registerTool({
		name: "google_search",
		label: "Google Search",
		description:
			"Websuche bei Google. Liefert die besten Treffer (Standard 10) als JSON-Struktur " +
			"(Titel, URL, Snippet) sowie die Zusammenfassung aus der Google-KI-Suche (AI Overview).",
		parameters: Type.Object({
			query: Type.String({ description: "Der Suchbegriff oder die Frage." }),
			numResults: Type.Optional(
				Type.Number({ description: "Maximale Anzahl Treffer (1–10, Standard 10)." }),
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
		}),
		// Seriell: beide Tools teilen sich denselben Chrome/Context; parallele
		// Tool-Calls würden Warmup/Tippen gegenseitig stören (SERP-Parse leer).
		executionMode: "sequential",
		async execute(_toolCallId, params) {
			const response = await googleSearch(params.query, {
				numResults: params.numResults,
				language: params.language,
				cacheTtlMs: params.cacheTtlMs,
			});
			return {
				content: [{ type: "text", text: JSON.stringify(response, null, 2) }],
				details: response,
			};
		},
	});

	pi.registerTool({
		name: "google_ai_search",
		label: "Google AI Search",
		description:
			"Fragt nur die Google-KI-Suche (AI Overview / KI-Übersicht) zu einem Prompt ab " +
			"und gibt deren Zusammenfassung als Text zurück.",
		parameters: Type.Object({
			prompt: Type.String({ description: "Die Frage oder der Prompt für die KI-Suche." }),
			language: Type.Optional(
				Type.String({ description: "Sprachparameter für Google, z. B. 'de' oder 'en'. Standard 'de'." }),
			),
		}),
		executionMode: "sequential",
		async execute(_toolCallId, params) {
			const summary = await googleAiSearch(params.prompt, { language: params.language });
			return {
				content: [{ type: "text", text: summary }],
				details: { prompt: params.prompt, summary },
			};
		},
	});

	pi.registerCommand("gsearch", {
		description: "Google-Websuche: /gsearch <query>",
		handler: async (args, ctx) => {
			const query = args.trim();
			if (!query) {
				ctx.ui.notify("Verwendung: /gsearch <suchbegriff>", "warning");
				return;
			}
			try {
				const response = await googleSearch(query);
				const lines = [
					`Google-Suche: ${response.results.length} Treffer` +
						(response.aiSummary ? " + KI-Zusammenfassung" : " (keine KI-Zusammenfassung)"),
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
