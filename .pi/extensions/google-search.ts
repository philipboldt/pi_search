/**
 * Pi-Extension: Google-Websuche als Tool.
 *
 * Registriert:
 *  - google_search:    Top-Treffer (Standard 10) als JSON + KI-Zusammenfassung
 *  - google_ai_search: nur die Google-KI-Zusammenfassung (AI Overview)
 *  - /gsearch:         Shortcut-Command für die normale Websuche
 *
 * Läuft über einen sichtbaren, echten Chrome (nicht headless) mit eigenem
 * persistenten Profil. Kein Bot-Erkennungsumgehung: Bei Captcha wird abgebrochen.
 */
import { type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { googleSearch } from "../../src/search.js";
import { googleAiSearch } from "../../src/aiSearch.js";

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
		}),
		async execute(_toolCallId, params) {
			const response = await googleSearch(params.query, {
				numResults: params.numResults,
				language: params.language,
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
}
