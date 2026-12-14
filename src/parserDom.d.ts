/**
 * R1-Stub-Deklaration für `src/parserDom.js`.
 *
 * parserDom.js ist bewusst Plain JS (damit page.evaluate() die Funktionen
 * unverändert serialisieren kann); seit R1 ist `allowJs` aus, tsc kennt das
 * Modul daher nur über diese Datei. Die Signaturen spiegeln exakt die
 * bisherigen `as unknown as`-Boundary-Casts in parser.ts.
 *
 * R4 typed parserDom.js direkt in TS um und ersetzt/dedupliziert diese
 * Deklaration.
 */
import type { ParsedSerp, RawParseResult } from "./parser.js";

/** Treffer + Diagnose-Zähler aus dem SERP-DOM. */
export declare function extractResultsFromDom(): Promise<RawParseResult>;

/** KI-Zusammenfassung (AI Overview) aus dem DOM, null wenn nicht gefunden. */
export declare function extractAiOverviewFromDom(): string | null;

/** Kombi-Kernel: Treffer + KI-Zusammenfassung in einem Durchlauf. */
export declare const extractSerpFromDom: () => Promise<ParsedSerp>;