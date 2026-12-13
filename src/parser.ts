/**
 * Typsichere Oberfläche für die DOM-Extraktion.
 * Die eigentliche Logik liegt in parserDom.js (reines JS, damit
 * page.evaluate() die Funktionen unverändert serialisieren kann –
 * Ts-Transpiler würden sonst Helper einbauen, die im Browser fehlen).
 */
import {
	extractResultsFromDom as extractResultsImpl,
	extractAiOverviewFromDom as extractAiImpl,
} from "./parserDom.js";
import type { ResolvedVia } from "./types.js";

/** Ein roher Suchtreffer, wie aus dem DOM extrahiert. */
export interface RawResult {
	title: string;
	url: string;
	snippet: string;
	/** Auflösungs-Pfad der URL (Diagnostik). */
	resolvedVia?: ResolvedVia;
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
	/** Einträge mit /goto-href (Auflösungs-Kandidaten). */
	gotoPending: number;
	/** davon erfolgreich per fetch aufgelöst. */
	gotoResolved: number;
	/** davon fehlgeschlagen (cite-Fallback bleibt ggf. stehen). */
	gotoFailed: number;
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

// Boundary-Cast: parserDom.js ist bewusst ungetypt (plain JS für
// page.evaluate-Serialisierung); die Form wird hier typisiert.
export const extractResultsFromDom: () => Promise<RawParseResult> =
	extractResultsImpl as unknown as () => Promise<RawParseResult>;
export const extractAiOverviewFromDom: () => string | null =
	extractAiImpl as unknown as () => string | null;