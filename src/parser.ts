/**
 * Typsichere Oberfläche für die DOM-Extraktion.
 * Die eigentliche Logik liegt in parserDom.js (reines JS, damit
 * page.evaluate() die Funktionen unverändert serialisieren kann –
 * Ts-Transpiler würden sonst Helper einbauen, die im Browser fehlen).
 */
import {
	extractResultsFromDom as extractResultsImpl,
	extractAiOverviewFromDom as extractAiImpl,
	extractSerpFromDom as extractSerpImpl,
} from "./parserDom.js";
import type { ResolvedVia } from "./types.js";

/** Ein roher Suchtreffer, wie aus dem DOM extrahiert. */
export interface RawResult {
	title: string;
	url: string;
	snippet: string;
	/** Auflösungs-Pfad der URL (Diagnostik). */
	resolvedVia?: ResolvedVia;
	/** CAES-Blob-Href (/goto) — von search.ts node-seitig aufzulösen. */
	gotoHref?: string;
}

/**
 * Diagnose-Zähler der DOM-Extraktion (Grundlage für Graceful Degrade):
 * wie viele Einträge gesammelt/verworfen wurden und wie die
 * /goto-Auflösung lief.
 */
export interface ParseStats {
	/** Sammel-Einträge vor URL-Dedupe/Verwerfung. */
	entries: number;
	/** Einträge ohne auflösbare URL (verworfen). */
	dropped: number;
	/** Einträge mit /goto-href (werden in search.ts node-seitig aufgelöst). */
	gotoPending: number;
	/**
	 * Selector-Canary: "ok" = strukturelle Anker (div.yuRUbf /
	 * a[jsname=UWckNb]) vorhanden; "drift" = Google hat das Layout geändert
	 * und Pass 2 (Anker-Scan) ist allein gelaufen.
	 */
	canary: "ok" | "drift";
}

/** Roh-Ergebnis der DOM-Extraktion: Treffer + Diagnose-Zähler. */
export interface RawParseResult {
	results: RawResult[];
	stats: ParseStats;
}

/**
 * Roh-Ergebnis der Kombi-Extraktion (L5): Treffer + KI-Zusammenfassung +
 * Diagnose-Zähler — aus einem einzigen page.evaluate-Rundlauf.
 */
export interface ParsedSerp {
	results: RawResult[];
	/** Zusammenfassung aus der Google-KI-Suche (AI Overview), null wenn nicht gefunden. */
	aiSummary: string | null;
	stats: ParseStats;
}

// Boundary-Cast: parserDom.js ist bewusst ungetypt (plain JS für
// page.evaluate-Serialisierung); die Form wird hier typisiert.
export const extractResultsFromDom: () => Promise<RawParseResult> =
	extractResultsImpl as unknown as () => Promise<RawParseResult>;
export const extractAiOverviewFromDom: () => string | null =
	extractAiImpl as unknown as () => string | null;

/**
 * Kombi-Kernel (L5): Treffer + AI-Overview in einem page.evaluate.
 * Von src/search.ts als einziger Extraktions-Aufruf genutzt.
 */
export const extractSerpFromDom: () => Promise<ParsedSerp> =
	extractSerpImpl as unknown as () => Promise<ParsedSerp>;