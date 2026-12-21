/**
 * Pi extension: Google web search as a tool (wiring layer, S4/V4 —
 * schemas + /psearch flag parser live in ./lib/schemas.ts).
 *
 * Registers:
 *  - pi_search:    top results (default 10) as JSON + AI summary;
 *                      param `engines` (D2/D3, A4) is the ENGINE SWITCH:
 *                      default/missing = ["google","duckduckgo","bing"]
 *                      (all three in parallel), any subset (e.g. ["google"])
 *                      switches down to fewer engines;
 *                      param `timeRange` (Q3) filters fresh results
 *                      (Google tbs=qdr:d|w|m|y); param `pages` (R6) loads
 *                      ?start=10 follow-up pages; param `ranking` (R8) consensus-
 *                      weighted top-level ranking; param `fallback` (R8)
 *                      switches off the fallback auto-switch
 *  - pi_ai_search: AI summary for a prompt; param `engine`
 *                      'google' (AI Overview, default) or
 *                      'duckduckgo' (DuckAssist answer on the SERP, Duck.ai
 *                      chat as fallback — B2 from plan-bing-ddg-ai.md).
 *                      The engine dispatch lives deliberately HERE (extension
 *                      layer): google → googleAiSearch (src/aiSearch.ts,
 *                      stays Google-pure), duckduckgo → duckDuckGoAiSearch
 *                      (src/ddgAi.ts).
 *  - /psearch:         shortcut command for normal web search
 *                      (engine flags: +ddg / +both → google+duckduckgo,
 *                      +ddg-only → duckduckgo alone; +bing → google+bing,
 *                      +bing-only → bing alone, +google → google alone,
 *                      +all → all three (= default);
 *                      time flags (Q3): +day / +week / +month / +year →
 *                      timeRange; R8/R6: +page2/+page3 → pages, +consensus
 *                      → ranking, +nofallback → fallback off)
 *  - /cache:           show the search cache (list) or reset it (clear)
 *
 * Runs via a visible, real Chrome (not headless) with its own
 * persistent profile. No bot-detection evasion: on captcha it aborts.
 *
 * Pi-native integration (docs/extensions.md):
 *  - executionMode "sequential": both tools share the same Chrome/context
 *  - outputSchema/structuredContent: structured SearchResponse for scripts
 *  - isError: captcha/parser errors come back as a result (with reason)
 *  - signal/onUpdate: cancellation + progress display in the tool UI
 *  - renderCall/renderResult: compact TUI rendering
 */
import {
	type ExtensionAPI,
	type ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
// Type-only import (erased at transpile time): structuredContent is
// a JsonValue in Pi — SearchResponse/Details are interfaces without
// an index signature, hence the type-side cast to JsonValue here.
import type { JsonValue } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { googleSearch } from "../../src/search.js";
import { googleAiSearch } from "../../src/aiSearch.js";
import { duckDuckGoAiSearch } from "../../src/ddgAi.js";
import { cacheStats, clearCache } from "../../src/persist.js";
import { closeBrowser } from "../../src/browser.js";
import type { SearchResponse } from "../../src/types.js";
import {
	parseGsearchArgs, SEARCH_RESPONSE_SCHEMA,
} from "./lib/schemas.js";

/** Details shape of the tools: response + optional error (isError path). */
type SearchToolDetails = SearchResponse & { error?: string };

/**
 * Details shape of pi_ai_search (B2): prompt, engine run and the
 * summary (null = no hit or run error, then additionally
 * `error`). Engine union deliberately inline (not EngineId — pi_ai_search
 * knows google/duckduckgo, not bing).
 */
type AiSearchToolDetails = {
	prompt: string;
	engine: "google" | "duckduckgo";
	summary: string | null;
	error?: string;
};

/**
 * structuredContent cast (both places below): AgentToolResult.structuredContent
 * is a JsonValue (pi-ai) — SearchResponse/SearchToolDetails are
 * interfaces WITHOUT an index signature, and interfaces get (unlike
 * type aliases) no implicit index signature → not directly assignable to
 * JsonValue. Cast stays with justification (S4/V4 decision).
 */

export default function piSearchExtension(pi: ExtensionAPI) {
	pi.on("session_start", (_event, ctx) => {
		ctx.ui.notify("Google-Suche-Tools geladen (pi_search, pi_ai_search)", "info");
	});

	// Close the browser immediately at session end (don't wait for the 5-min idle timer).
	pi.on("session_shutdown", async () => {
		await closeBrowser();
	});

	pi.registerTool({
		name: "pi_search",
		label: "Google Search",
		description:
			"Websuche bei Google, DuckDuckGo und Bing. Liefert die besten Treffer " +
			"(Standard 10) als JSON-Struktur (Titel, URL, Snippet) sowie die " +
			"Zusammenfassung aus der Google-KI-Suche (AI Overview). Standard: alle " +
			"drei Engines laufen parallel im selben Browser (je eigener Page); die " +
			"Antwort bekommt eine Sektion pro Engine (Feld `engines`). Über den " +
			"Switch-Param `engines` lässt sich auf eine oder mehrere Engines " +
			"eingrennen (z. B. ['google'] = nur Google, ['duckduckgo'] = nur DDG). " +
			"Param `timeRange` filtert auf frische Treffer (Google tbs): " +
			"day/week/month/year.",
		promptSnippet:
			"Websuche (Google + DuckDuckGo + Bing parallel, Default): Top-Treffer (Titel, URL, Snippet) als JSON + Google-KI-Zusammenfassung. Identische Queries bis 24 h aus dem Cache. Switch-Param engines: 'google'|'duckduckgo'|'bing' beliebig kombiniert (Default = alle drei parallel); timeRange: 'day'|'week'|'month'|'year' für frische News.",
		promptGuidelines: [
			"Use pi_search when live web results or the Google AI Overview (KI-Zusammenfassung) are needed; the built-in websearch cannot provide the AI Overview.",
			"Use pi_search for German-language results or when cite-quality snippets matter; repeated queries within 24 h are served from cache without contacting the engines.",
			"Default run: all three engines (google, duckduckgo, bing) run in parallel — top-level results/aiSummary stay the Google reference section, DDG/Bing add per-engine sections under `engines` (neither provides an AI Overview). A failing non-reference engine only degrades (status note).",
			"Pass engines as the switch to narrow the default down: ['google'] for Google alone, ['duckduckgo'] or ['bing'] for a single alternative source, any combination for parallel comparison runs; the response then carries the per-engine sections under `engines`.",
			"Pass timeRange: 'day' for fresh news (last 24 h, Google tbs=qdr:d), also 'week'/'month'/'year' for a wider time window; without it, legacy articles can dominate news queries.",
			"Pass pages: 2 when numResults > 10 (R6-Pagination): loads the second SERP page via ?start=10 on the same page with cross-page URL dedupe; the next page is only attempted if the deadline budget allows (≥2 s remaining), otherwise a partial result with a status note is returned. Google-only — DDG/Bing stay single-page.",
			"Pass ranking: 'consensus' to merge the engine sections into consensus-weighted top-level results (URL dedupe, score bonus for multi-engine hits, per-result `foundIn`); default 'reference' keeps the Google section's list. Top-level results are then no longer the plain google list.",
			"Pass fallback: false for pure comparison runs where a dead reference engine (google captcha/wall, 0 hits) should throw as before instead of triggering the fallback chain (bing → duckduckgo); default: on when google is configured.",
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
							"Engine-Switch: Engines, die parallel gefahren werden. " +
							"Default/fehlend = ['google','duckduckgo','bing'] " +
							"(alle drei parallel, je eigener Page im selben Browser); " +
							"ein Subset übergibt den Switch auf eine oder mehrere " +
							"Engines (z. B. ['google'] = nur Google). Top-Level " +
							"results/aiSummary bleiben die Referenz-Sektion (google, wenn " +
							"konfiguriert, sonst erstes Element der Liste); Ausfall " +
							"einer Engine degradiert nur (Status-Note). DDG und Bing " +
							"liefern kein aiSummary.",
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
			ranking: Type.Optional(
				Type.Union([Type.Literal("reference"), Type.Literal("consensus")], {
					description:
						"Ranking-Modus der top-level results: 'reference' (Default) = " +
						"Referenz-Sektion (google, wenn konfiguriert); 'consensus' = über " +
						"alle Engine-Sektionen gemergte Liste (URL-Dedupe, Score-Bonus für " +
						"multi-engine-Treffer, Domain-Cap) — jeder Treffer trägt foundIn. " +
						"Die Per-Engine-Sektionen bleiben erhalten.",
				}),
			),
			fallback: Type.Optional(
				Type.Boolean({
					description:
						"Fallback-Auto-Switch: fällt die Referenz-Engine aus (Captcha/Wall/" +
						"0 Treffer), läuft die Fallback-Kette (bing → duckduckgo) im Rest-" +
						"Budget; erster Nachlauf mit Treffern wird neue Referenz. Default: " +
						"true, wenn google konfiguriert; false = bisheriger harter Wurf-Pfad " +
						"(Vergleichsläufe).",
				}),
			),
			pages: Type.Optional(
				Type.Number({
					description:
						"SERP-Seiten, die gefahren werden (1–3, Default 1 = Opt-in). pages > 1 " +
						"lädt ?start=10/20-Folge-Seiten (Stride 10) mit Cross-Page-URL-Dedupe; " +
						"nächste Seite nur bei Rest-Budget ≥ 2 s. Google-only.",
				}),
			),
		}),
		outputSchema: SEARCH_RESPONSE_SCHEMA,
		// Serial: both tools share the same Chrome/context; parallel
		// tool calls would disturb warmup/typing each other (empty SERP parse).
		executionMode: "sequential",

		async execute(_toolCallId, params, signal, onUpdate) {
			const progress = (msg: string) =>
				onUpdate?.({ content: [{ type: "text", text: msg }], details: undefined });
			try {
				const response = await googleSearch(params.query, {
					// exactOptionalPropertyTypes: pass optional params/signal
					// through only if set (undefined ≠ omitted).
					...(params.numResults !== undefined ? { numResults: params.numResults } : {}),
					...(params.language !== undefined ? { language: params.language } : {}),
					...(params.cacheTtlMs !== undefined ? { cacheTtlMs: params.cacheTtlMs } : {}),
					...(params.stealth !== undefined ? { stealth: params.stealth } : {}),
					...(params.deadlineMs !== undefined ? { deadlineMs: params.deadlineMs } : {}),
					...(params.engines !== undefined ? { engines: params.engines } : {}),
					...(params.timeRange !== undefined ? { timeRange: params.timeRange } : {}),
					...(params.ranking !== undefined ? { ranking: params.ranking } : {}),
					...(params.fallback !== undefined ? { fallback: params.fallback } : {}),
					...(params.pages !== undefined ? { pages: params.pages } : {}),
					...(signal !== undefined ? { signal } : {}),
					// Stats origin (src/stats.ts): the tool path is "tool"
					// (explicit, mirroring the /psearch "command" below).
					source: "tool",
					onProgress: progress,
				});
				return {
					content: [{ type: "text", text: JSON.stringify(response, null, 2) }],
					details: response,
					// Cast: interface without index signature → JsonValue (see header).
					structuredContent: response as unknown as JsonValue,
				};
			} catch (err) {
				// Return the error as a result (isError), don't throw:
				// model and render see the reason, scripts get structuredContent.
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
					// Cast: interface without index signature → JsonValue (see header).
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
			// R8/R6 badges: ranking mode, fallback-off, pages.
			if (args.ranking === "consensus") {
				text += theme.fg("accent", " ×consensus");
			}
			if (args.fallback === false) {
				text += theme.fg("warning", " ×nofallback");
			}
			if (typeof args.pages === "number" && args.pages > 1) {
				text += theme.fg("accent", ` ×pages:${args.pages}`);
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
			// engines record (D2): per engine compact „google: 8 Treffer · …";
			// without the engines record the familiar total-results line.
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
			// R8b: make engine origin/ranking visible — consensus badge
			// + the fallback notes („fallback: <ref> → <new> (<reason>)") from
			// ALL section notes, even if the level is not "degraded"
			// (otherwise only the section ⚠ line carries the same info).
			const fallbackNotes = Object.values(details.engines ?? {})
				.flatMap((section) => section?.status.notes ?? [])
				.filter((n) => n.startsWith("fallback: "));
			let text =
				headerParts.join(theme.fg("muted", " · ")) +
				theme.fg("muted", ` · „${details.query}"`) +
				(details.aiSummary ? theme.fg("accent", " · KI-Zusammenfassung ✓") : "") +
				(details.ranking === "consensus" ? theme.fg("accent", " · consensus") : "") +
				(fallbackNotes.length > 0
					? theme.fg("warning", ` · ⚠ ${fallbackNotes.join("; ")}`)
					: "") +
				// Show the top-level degrade note only without engine sections
				// (the section notes then already carry the same info).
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
								(Array.isArray(r.foundIn) && r.foundIn.length > 0
									? theme.fg("muted", ` [in: ${r.foundIn.join("+")}]`)
									: "") +
								`\n     ${r.url}`,
						)
						.join("\n");
			}
			return new Text(text, 0, 0);
		},
	});

	pi.registerTool({
		name: "pi_ai_search",
		label: "AI Search",
		description:
			"Fragt die KI-Zusammenfassung zu einem Prompt ab und gibt deren Zusammenfassung als Text " +
			"zurück. Param `engine` wählt die Quelle: 'google' (Standard) = Google AI Overview / " +
			"KI-Übersicht; 'duckduckgo' = DuckDuckGo-AI-Antwort (DuckAssist-Antwort-Modul am SERP, " +
			"Duck.ai-Chat als Fallback-Quelle). DuckDuckGo beantwortet vor allem factoid-artige " +
			"Fragen — nicht jede Query bekommt eine Antwort; ein Miss kommt dann als Erklär-Text " +
			"(isError) zurück, nicht als Wurf (Retry kann treffen).",
		promptSnippet:
			"KI-Zusammenfassung zu einem Prompt: Google AI Overview (engine 'google', Standard) oder " +
			"DuckDuckGo-AI-Antwort (engine 'duckduckgo', DuckAssist/Duck.ai).",
		promptGuidelines: [
			"Use pi_ai_search when only the AI summary (KI-Zusammenfassung) to a question is needed, without the result list.",
			"Pass engine: 'duckduckgo' for the DuckDuckGo AI answer (DuckAssist answer module on the SERP, Duck.ai chat as fallback) instead of Google's AI Overview; DuckDuckGo only answers factoid-style questions — a miss returns an explanatory error result, not a throw, so a retry can hit (the miss is per-navigation, not deterministic).",
		],
		parameters: Type.Object({
			prompt: Type.String({ description: "Die Frage oder der Prompt für die KI-Suche." }),
			engine: Type.Optional(
				Type.Union([Type.Literal("google"), Type.Literal("duckduckgo")], {
					description:
						"KI-Quelle: 'google' = Google AI Overview (Standard, " +
						"Rückwärtskompatibilität); 'duckduckgo' = DuckDuckGo-AI- " +
						"Antwort (DuckAssist am SERP, Duck.ai-Chat als Fallback). " +
						"DDG antwortet v. a. auf factoid-artige Fragen — ein Miss " +
						"kommt als Erklär-Text zurück (Retry kann treffen).",
				}),
			),
			language: Type.Optional(
				Type.String({ description: "Sprachparameter für Google, z. B. 'de' oder 'en'. Standard 'de'. Wirkt nur für engine 'google' (DuckDuckGo leitet die Sprache aus dem Prompt ab)." }),
			),
		}),
		executionMode: "sequential",

		async execute(_toolCallId, params, signal, onUpdate) {
			const progress = (msg: string) =>
				onUpdate?.({ content: [{ type: "text", text: msg }], details: undefined });
			// Engine dispatch (B2): the extension layer holds it so that
			// aiSearch.ts stays Google-pure; the DDG flank runs via
			// duckDuckGoAiSearch (src/ddgAi.ts: own 30-s deadline
			// controller, chat fallback, partial result summary:null instead
			// of a throw).
			const engine = params.engine ?? "google";
			try {
				if (engine === "duckduckgo") {
					const res = await duckDuckGoAiSearch({
						prompt: params.prompt,
						// exactOptionalPropertyTypes: only set values.
						...(signal !== undefined ? { signal } : {}),
						onProgress: progress,
					});
					if (res.summary === null) {
						// Partial result: DuckAssist AND the Duck.ai chat both
						// stayed empty — deliberately explanatory text
						// (isError), no throw (analogous to Google: „nicht
						// jede Query hat eine AI Overview"; the DDG miss is
						// per navigation transitively, B0 finding → retry can hit).
						const message =
							"DuckDuckGo lieferte keine KI-Zusammenfassung " +
							"(DuckAssist-Modul und Duck.ai-Chat blieben leer — " +
							"nicht jede Query hat eine; der Miss ist pro " +
							"Navigation transitiv, ein erneuter Aufruf kann " +
							"treffen).";
						const details: AiSearchToolDetails = {
							prompt: params.prompt,
							engine,
							summary: null,
							error: message,
						};
						return {
							content: [{ type: "text", text: message }],
							details,
							isError: true,
						};
					}
					const details: AiSearchToolDetails = {
						prompt: params.prompt,
						engine,
						summary: res.summary,
					};
					return {
						content: [{ type: "text", text: res.summary }],
						details,
					};
				}
				const summary = await googleAiSearch(params.prompt, {
					// exactOptionalPropertyTypes: pass only set values through.
					...(params.language !== undefined ? { language: params.language } : {}),
					...(signal !== undefined ? { signal } : {}),
					onProgress: progress,
				});
				const details: AiSearchToolDetails = {
					prompt: params.prompt,
					engine: "google",
					summary,
				};
				return {
					content: [{ type: "text", text: summary }],
					details,
				};
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				const details: AiSearchToolDetails = {
					prompt: params.prompt,
					engine,
					summary: null,
					error: message,
				};
				return {
					content: [{ type: "text", text: `pi_ai_search fehlgeschlagen: ${message}` }],
					details,
					isError: true,
				};
			}
		},

		renderCall(args, theme) {
			const a = args as { prompt?: string; engine?: string };
			const prompt = String(a.prompt ?? "");
			let text =
				theme.fg("toolTitle", theme.bold("pi_ai_search ")) + theme.fg("muted", `"${prompt}"`);
			// Show the engine only if it deviates from the Google default.
			if (typeof a.engine === "string" && a.engine && a.engine !== "google") {
				text += theme.fg("accent", ` ×${a.engine}`);
			}
			return new Text(text, 0, 0);
		},

		renderResult(result, { expanded }, theme) {
			const details = result.details as AiSearchToolDetails | undefined;
			if (details && details.summary === null && details.error) {
				// No hit (DDG miss) or run error → error line.
				return new Text(theme.fg("error", "✗ ") + theme.fg("muted", details.error), 0, 0);
			}
			const text = result.content[0];
			const raw = text?.type === "text" ? text.text : "";
			const shown = expanded ? raw : raw.slice(0, 300);
			const prefix = details?.engine === "duckduckgo" ? "DDG-AI: " : "KI: ";
			return new Text(theme.fg("accent", prefix) + shown, 0, 0);
		},
	});

	pi.registerCommand("psearch", {
		description:
			"Websuche (Default: google+duckduckgo+bing parallel): /psearch <query> [+ddg] [+ddg-only] [+bing] [+bing-only] [+google] [+all] " +
			"[+day|+week|+month|+year] [+page2|+page3] [+consensus] [+nofallback]  " +
			"(+ddg/+both = google+duckduckgo parallel, +ddg-only = nur " +
			"DuckDuckGo, +bing = google+bing parallel, +bing-only = nur Bing, +google = nur Google, +all = alle drei (= Default), " +
			"+day/+week/+month/+year = Zeitfilter tbs, +page2/+page3 = SERP-Folge-Seiten (R6), " +
			"+consensus = konsensus-gewichtetes Ranking (R8), +nofallback = Fallback-Auto-Switch aus (R8))",
		handler: async (args, ctx: ExtensionCommandContext) => {
			const { query, engines, timeRange, pages, ranking, fallback } = parseGsearchArgs(args);
			if (!query) {
				ctx.ui.notify(
					"Verwendung: /psearch <suchbegriff> [+ddg] [+ddg-only] [+bing] [+bing-only] [+google] [+all] " +
						"[+day|+week|+month|+year] [+page2|+page3] [+consensus] [+nofallback]  (+ddg/+both = google+duckduckgo parallel, " +
						"+ddg-only = nur DuckDuckGo, +bing = google+bing parallel, +bing-only = nur " +
						"Bing, +google = nur Google, +all = alle drei Engines (= Default), +day/+week/+month/+year = Zeitfilter tbs, " +
						"+page2/+page3 = SERP-Folge-Seiten, +consensus = konsensus-gewichtetes Ranking, " +
						"+nofallback = Fallback-Auto-Switch aus)",
					"warning",
				);
				return;
			}
			try {
				const response = await googleSearch(query, {
					...(engines !== undefined ? { engines } : {}),
					...(timeRange !== undefined ? { timeRange } : {}),
					...(pages !== undefined ? { pages } : {}),
					...(ranking !== undefined ? { ranking } : {}),
					...(fallback !== undefined ? { fallback } : {}),
					// Stats origin (src/stats.ts): /psearch is "command".
					source: "command",
				});
				// Per-engine lines, if the engine sections were run.
				const engineLines: string[] = [];
				for (const [id, section] of Object.entries(response.engines ?? {})) {
					if (!section) continue;
					engineLines.push(
						`${id}: ${section.results.length} Treffer (${(section.wallTimeMs / 1000).toFixed(1)} s, ${section.status.level})`,
					);
				}
				const lines = [
					`Suche: ${response.results.length} Treffer` +
						(response.aiSummary ? " + KI-Zusammenfassung" : " (keine KI-Zusammenfassung)"),
					...(response.ranking === "consensus" ? ["Ranking: consensus (Engine-Merge)"] : []),
					...engineLines,
					"",
					...response.results.map(
						(r) =>
							`${r.position}. ${r.title}${r.foundIn && r.foundIn.length > 1 ? ` [in: ${r.foundIn.join("+")}]` : ""}\n   ${r.url}`,
					),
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