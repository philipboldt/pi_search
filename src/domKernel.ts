/**
 * DOM-Evaluate-Kernel: gemeinsame Konventionen + __name-Scrub (SSOT).
 *
 * Diese Datei ist NODE-Code (wie parser.ts/parserDom.ts/ddgDom.ts), kapselt
 * aber nur Kernel-Quelltext-Verhalten — sie wird NIEMALS selbst an
 * page.evaluate() übergeben und muss deshalb weder erasable sein noch
 * serialisierungsfest.
 *
 * ---------------------------------------------------------------------------
 * Datenfluss (verifiziert, tsx ≥ 4.21):
 *
 *   1. tsx transpiliert src/parserDom.ts / src/ddgDom.ts (keepNames: true,
 *      minified) und schiebt `__name(...)`-Helper-Aufrufe IN die
 *      Funktionsrümpfe der exportierten Kernel.
 *   2. Beim NODE-Seitigen Modul-Ladezeitpunkt (nicht im Browser!) werden
 *      die Kernel-Quelltexte via fn.toString() gesammelt:
 *        - parserDom.ts: buildSerpExtractor verkettt die beiden
 *          Einzel-Kernel-Quelltexte (je stripNameHelpers-gscrubt) zu einem
 *          selbstenthaltenden Kombi-Kernel;
 *        - parser.ts: scrubKernel() gscrubt die Einzel-Kernel und baut sie
 *          per new Function wieder auf;
 *        - ddgDom.ts: scrubKernel() gscrubt extractDdgSerpImpl.
 *   3. Erst DANACH reichen search.ts/aiSearch.ts/duckduckgo.ts/Tests die
 *      bereinigten Kernel an page.evaluate(fn) weiter — playwright serialisiert
 *      fn.toString() 1:1 in den Browser, wo `__name` nicht existiert.
 *
 * Konsequenz für die Kernel-Dateien (parserDom.ts, ddgDom.ts):
 *  - Der Scrub läuft node-seitig auf fn.toString()-Quelltext — ein Import
 *    eines Scrub-Helpers aus DIESER Datei ist serialisierungssicher, SOLANGE
 *    er nur top-level (beim Modul-Ladezeitpunkt) aufgerufen wird und kein
 *    Kernel-Rumpf ihn referenziert (sonst überlebt die Referenz die
 *    page.evaluate-Serialisierung nicht → ReferenceError im Browser).
 *  - Kernel-Rümpfe referenzieren nach dem Scrub nur Globals (document,
 *    NodeFilter-Literale 4/2/1, Object.entries …) und sind browserfest.
 *
 * ---------------------------------------------------------------------------
 * Konventions-Vertrag für DOM-Evaluate-Kernel-Dateien (parserDom.ts, ddgDom.ts):
 *  - erasable Syntax only (tsconfig: erasableSyntaxOnly) — nur Typannotationen
 *    werden weggestrippt, die Laufzeitstruktur bleibt Plain JS;
 *  - keine Module-Scope-Konstanten, die Kernel-Rümpfe REFERENZIEREN
 *    (Konstanten als Literale direkt in den Kerneln — tsx-__name-Falle);
 *  - ein Kernel-Export pro Engine-Zweck (SERP-Treffer, AI-Overview, Kombi,
 *    DDG-SERP);
 *  - Imports (falls nötig) nur für node-seitige Top-Level-Aufrufe (z. B.
 *    scrubKernel/stripNameHelpers hier), nie in Kernel-Rümpfen;
 *  - DOM-Zugriffe strukturell typisiert (ElementLike/TextLike im Datei-Scope,
 *    kein lib.dom) oder via src/evaluateDom.d.ts (Ambient-Brücke für die
 *    übrigen Evaluate-Callbacks).
 */

/**
 * Statement-Form der tsx-__name-Helper (`__name(fn,"fn");`), abgegrenzt
 * durch Zeilenanfang, `;`, `{` oder `}`. `x = __name(...)`-Zuweisungen
 * (würden den Wert ersetzen) blieben unangetastet — sie kommen in den
 * tsx-Ausgaben der Kernel nicht vor.
 *
 * EINE Quelle für parser.ts (scrubKernel), parserDom.ts
 * (buildSerpExtractor-Verkettung) und ddgDom.ts (scrubKernel) — vorher
 * existierte die Regex dreifach (parser.ts inline + parserDom.ts
 * stripTranspilerNameHelpers + ddgDom.ts via parser.ts-Import).
 */
const NAME_HELPER_RE = /(?<=^|[;{}])[ \t]*__name\s*\([^()]*\);/g;

/**
 * Entfernt die tsx/esbuild-__name-Helper-Aufrufe aus einem Kernel-Quelltext.
 * Reine String-Operation — läuft node-seitig (Modul-Ladezeitpunkt) auf
 * fn.toString()-Ausgabe, nie im Browser (siehe Modul-Doc oben).
 */
export function stripNameHelpers(source: string): string {
	return source.replace(NAME_HELPER_RE, "");
}

/**
 * Scrubbt die tsx-__name-Helper-Aufrufe aus einem Kernel-Quelltext und
 * baut ihn per new Function wieder auf. Läuft auf der Node-Seite (Modul-
 * Ladezeitpunkt) — der wiedergebaute Kernel ist selbstenthaltend und damit
 * page.evaluate-serialisierungsfest.
 */
export function scrubKernel<T>(source: string): T {
	// Beabsichtigt (Modul-Doc oben): der gescrubte Kernel-Quelltext wird hier
	// bewusst per new Function wieder aufgebaut, damit er selbstenthaltend und
	// page.evaluate-serialisierungsfest ist.
	// eslint-disable-next-line @typescript-eslint/no-implied-eval -- Bewusster Kernel-Rebuild per new Function, Begründung: Kommentar + Modul-Doc oben.
	const factory = new Function(
		`return (${stripNameHelpers(source)});`,
	) as () => T;
	return factory();
}