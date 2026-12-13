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

/** Ein roher Suchtreffer, wie aus dem DOM extrahiert. */
export interface RawResult {
	title: string;
	url: string;
	snippet: string;
}

export const extractResultsFromDom: () => Promise<RawResult[]> = extractResultsImpl;
export const extractAiOverviewFromDom: () => string | null = extractAiImpl;
