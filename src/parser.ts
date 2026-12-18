/**
 * Typsichere Oberfläche für die DOM-Extraktion.
 *
 * Die eigentliche Logik liegt in src/parserDom.ts — bewusst erasable TS
 * (nur Typannotationen), damit tsx/Node die Typen wegstrippen und
 * page.evaluate() die Funktionen serialisierbar bleiben. Zweierlei nimmt
 * die Fassade vor:
 *  1. Typisierung: parserDom.ts definiert seine Ergebnis-Typen lokal
 *    (serialisierungsfest ohne Imports); hier werden die Kernel-Signaturen
 *    gegen die kanonischen Typen aus types.ts typisiert — strukturell
 *    deckungsgleich, also ohne Casts.
 *  2. __name-Scrub: tsx ≥ 4.21 minified seine Transform-Ausgabe
 *    (keepNames: true) und schiebt bei TS-Dateien `__name(...)`-Helper-
 *    Aufrufe IN die Funktionsrümpfe (Plain JS blieb verschont).
 *    page.evaluate überträgt fn.toString() 1:1 in den Browser, wo
 *    `__name` nicht existiert („__name is not defined"). Der Scrub
 *    (Regex + new-Function-Rebuild) lebt einmalig in src/domKernel.ts
 *    (`scrubKernel`) — gemeinsame SSOT mit parserDom.ts
 *    (buildSerpExtractor) und ddgDom.ts (extractDdgSerp); Datenfluss-
 *    Doku dort.
 *
 * Die Exporte sind deshalb EAGER gebaute, bereinigte Kernel (nicht Wrapper
 * mit Lazy-Scrub im Rumpf): search.ts/aiSearch.ts/Tests reichen sie direkt
 * an page.evaluate(), das fn.toString() serialisiert — der Serialisierungs-
 * punkt ist damit die exportierte Funktion selbst. Referenzierte ein
 * Wrapper-Rumpf dabei Helper im Module-Scope (scrubKernel etc.), platzte
 * der Browser mit „ReferenceError: <helper> is not defined" (R4-Fund Nr. 2).
 * Gescrubte Kernel-Rümpfe referenzieren dagegen nur Globals (document,
 * NodeFilter-Literale, Object.entries …) und sind damit browserfest.
 */
import {
	extractResultsFromDom as extractResultsImpl,
	extractAiOverviewFromDom as extractAiImpl,
	extractSerpFromDom as extractSerpImpl,
} from "./parserDom.js";
import { scrubKernel } from "./domKernel.js";
import type { ParsedSerp, RawParseResult } from "./types.js";

/**
 * Treffer + Diagnose-Zähler aus dem SERP-DOM (einzelner Extraction-Kernel).
 */
export const extractResultsFromDom: () => RawParseResult =
	scrubKernel<() => RawParseResult>(extractResultsImpl.toString());

/** KI-Zusammenfassung (AI Overview) aus dem DOM, null wenn nicht gefunden. */
export const extractAiOverviewFromDom: () => string | null =
	scrubKernel<() => string | null>(extractAiImpl.toString());

/**
 * Kombi-Kernel (L5): Treffer + AI-Overview in einem page.evaluate.
 * Von src/search.ts als einziger Extraktions-Aufruf genutzt. Der Kernel
 * verkettt intern bereits die gescrubten Einzel-Quelltexte (parserDom.ts);
 * hier wird nur noch der eigene Rumpf nachgezogen.
 */
export const extractSerpFromDom: () => Promise<ParsedSerp> =
	scrubKernel<() => Promise<ParsedSerp>>(extractSerpImpl.toString());