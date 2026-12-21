/**
 * Pi-Extension: Schemas + /psearch-Args-Parser (S4/V4, aus
 * pi-search.ts herausgezogen — reine Daten/Funktionen, kein
 * pi-coding-agent-Import, nur typebox + Projekt-Typen).
 *
 *  - TypeBox-Schemas für die Tools (RESULT_ITEM/PHASE_TIMING/
 *    ENGINE_SECTION/SEARCH_RESPONSE — Parität zu src/types.ts:
 *    bewusst lose Form, damit beide Pfade (frische Suche + alte
 *    Cache-Snapshots ohne engines-Sektionen) durchpassen).
 *  - parseGsearchArgs(): /psearch-Flagparser (Engine-Flags +ddg/+both/
 *    +ddg-only/+google/+bing/+bing-only/+all, Zeit-Flags
 *    +day/+week/+month/+year).
 *
 * pi-search.ts bleibt die Verdrahtungs-Schicht (ExtensionAPI-
 * Registrierung, Tool-Handler, Renderer, Commands).
 */
import { Type } from "typebox";
import type { EngineId, RankingMode, TimeRange } from "../../../src/types.js";

export const RESULT_ITEM_SCHEMA = Type.Object({
	position: Type.Number(),
	title: Type.String(),
	// url bleibt String: bei URL-losen Rettungen (Q1) ist es "" — der
	// Treffer wird über Titel/Snippet gerettet (resolvedVia: "title").
	url: Type.String(),
	snippet: Type.String(),
	resolvedVia: Type.Optional(Type.String()),
	/**
	 * Engines, die denselben kanonischen Treffer gebracht haben (R8,
	 * src/consensus.ts) — nur im ranking: 'consensus'-Modus gesetzt.
	 */
	foundIn: Type.Optional(Type.Array(Type.String())),
});

/** Phasen-Breakdown eines Engine-Laufs (EngineSearchSection.phaseTimings). */
export const PHASE_TIMING_SCHEMA = Type.Object({
	name: Type.String(),
	ms: Type.Number(),
	capped: Type.Optional(Type.Boolean()),
});

/**
 * Ergebnis-Sektion einer einzelnen Engine (src/types.ts EngineSearchSection,
 * D2). Bewusst lose: DDG lässt aiSummary weg, alte Snapshots kennen die
 * Sektion nicht → alles Optional bzw. erweiterbar.
 */
export const ENGINE_SECTION_SCHEMA = Type.Object({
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
export const SEARCH_RESPONSE_SCHEMA = Type.Object({
	query: Type.String(),
	results: Type.Array(RESULT_ITEM_SCHEMA),
	aiSummary: Type.Union([Type.String(), Type.Null()]),
	searchedAt: Type.String(),
	source: Type.String(),
	/**
	 * Per-Engine-Sektionen (D2, A4): nur pro TATSÄCHLICH gefahrener Engine
	 * vorhanden (ddg-only → nur duckduckgo, bing-only → nur bing); fehlt in
	 * alten Cache-Snapshots.
	 */
	engines: Type.Optional(
		Type.Object({
			google: Type.Optional(ENGINE_SECTION_SCHEMA),
			duckduckgo: Type.Optional(ENGINE_SECTION_SCHEMA),
			bing: Type.Optional(ENGINE_SECTION_SCHEMA),
		}),
	),
	status: Type.Optional(
		Type.Object({
			level: Type.String(),
			notes: Type.Array(Type.String()),
		}),
	),
	/** Ranking-Modus der top-level results (R8; fehlt = 'reference'/alt). */
	ranking: Type.Optional(Type.String()),
	error: Type.Optional(Type.String()),
});

/**
 * /psearch-Args zerlegen (D3 + Q3): Engine- UND Zeit-Flags als eigene
 * Wörter abziehen, Rest = Query. Einfaches Muster — Flags werden
 * case-insensitive gesucht:
 *  - "+ddg" / "+both"      → engines ["google", "duckduckgo"] (parallel)
 *  - "+ddg-only" / "+ddgonly" → engines ["duckduckgo"] (allein)
 *  - "+bing"               → engines ["google", "bing"] (parallel, A4)
 *  - "+bing-only" / "+bingonly" → engines ["bing"] (allein)
 *  - "+all"                → engines ["google", "duckduckgo", "bing"]
 *  - "+google"             → No-Op (Default), setzt engines nur falls
 *                            vorher kein anderes Flag lief
 *  - "+day" / "+week" / "+month" / "+year" (Q3) → timeRange
 *    (Google tbs=qdr:d|w|m|y — frische News ohne Legacy-Dominanz)
 *  - "+page2" / "+page3" (R6) → pages 2 / 3 (Folge-Seiten per
 *    ?start=10/20; Budget-Regel + URL-Dedupe in src/pagination.ts)
 *  - "+consensus" (R8) → ranking "consensus" (top-level results =
 *    über Engines gemergte Liste, src/consensus.ts)
 *  - "+nofallback" / "+no-fallback" (R8) → fallback false (bisheriger
 *    harter Wurf-Pfad statt Fallback-Auto-Switch — Vergleichsläufe)
 * ohne Flag → engines weggelassen → googleSearch-Default ["google"];
 * ohne Zeit-Flag → timeRange weggelassen (kein tbs-Parameter);
 * ohne pages/ranking/fallback-Flag → googleSearch-Defaults.
 * Exportiert für den Extension-Parameter-Test (test/query-filters.test.ts,
 * test/psearch-args.test.ts).
 */
export function parseGsearchArgs(args: string): {
	query: string;
	engines?: EngineId[];
	timeRange?: TimeRange;
	pages?: number;
	ranking?: RankingMode;
	fallback?: boolean;
} {
	let engines: EngineId[] | undefined;
	let timeRange: TimeRange | undefined;
	let pages: number | undefined;
	let ranking: RankingMode | undefined;
	let fallback: boolean | undefined;
	const queryWords: string[] = [];
	for (const word of args.trim().split(/\s+/)) {
		if (!word) continue;
		const flag = word.toLowerCase();
		if (flag === "+ddg" || flag === "+both") {
			engines = ["google", "duckduckgo"];
		} else if (flag === "+ddg-only" || flag === "+ddgonly") {
			engines = ["duckduckgo"];
		} else if (flag === "+bing") {
			engines = ["google", "bing"];
		} else if (flag === "+bing-only" || flag === "+bingonly") {
			engines = ["bing"];
		} else if (flag === "+all") {
			engines = ["google", "duckduckgo", "bing"];
		} else if (flag === "+google") {
			engines ??= ["google"];
		} else if (
			flag === "+day" || flag === "+week" || flag === "+month" || flag === "+year"
		) {
			timeRange = flag.slice(1) as TimeRange;
		} else if (flag === "+page2") {
			pages = 2;
		} else if (flag === "+page3") {
			pages = 3;
		} else if (flag === "+consensus") {
			ranking = "consensus";
		} else if (flag === "+nofallback" || flag === "+no-fallback") {
			fallback = false;
		} else {
			queryWords.push(word);
		}
	}
	return {
		query: queryWords.join(" "),
		...(engines !== undefined ? { engines } : {}),
		...(timeRange !== undefined ? { timeRange } : {}),
		...(pages !== undefined ? { pages } : {}),
		...(ranking !== undefined ? { ranking } : {}),
		...(fallback !== undefined ? { fallback } : {}),
	};
}