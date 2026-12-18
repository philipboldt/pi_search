/**
 * Minimale Ambient-Deklaration der Browser-Globals, die in
 * page.evaluate()-Callbacks (src/ + Tests/Diagnose-Tools) verwendet werden.
 *
 * Wer braucht die Brücke (S6-Entscheidung: bewusst BEHALTEN, Option A):
 *  - src/serp.ts + src/human.ts: ihre Evaluate-Callbacks greifen direkt
 *    auf document/window zu und nutzen keine eigenen Dateitypen;
 *  - Tests/Diagnose-Tools (test/debug-dom.ts u. ä.): gleiche Situation.
 * Die zwei DOM-Evaluate-Kernel-Dateien src/parserDom.ts und src/ddgDom.ts
 * brauchen sie NICHT: sie definieren ihre DOM-Nutzung zusätzlich mit
 * eigenen schmalen ElementLike/TextLike-Interfaces im Datei-Scope
 * (Konventions-Vertrag: src/domKernel.ts) — die Brücke bleibt ihnen
 * bewusst fremd, damit die Kernel-Dateien ohne Ambient-Abhängigkeit
 * serialisierungsfest bleiben.
 *
 * Warum nicht lib.dom? tsconfig setzt `lib: ["ES2024"]`, damit DOM/Node
 * nicht versehentlich komplett ins Typ-Bild kommen (Kollisions-/Drift-
 * Quelle: lib.dom-Elemente vs. die strukturellen Kernel-Typen vs.
 * @types/node). Die Evaluate-Callbacks laufen zwar in Chromium, aber tsc
 * prüft ihre Funktionsrümpfe node-seitig — daher hier nur die structural
 * Minimalformen dessen, was tatsächlich genutzt wird (R1).
 * (Alternative Option B — schmale Dateitypen in allen Callback-Dateien
 * und Auflösung dieser Datei — wäre möglich, würde aber serp.ts/human.ts/
 * Tests berühren; S6 hält die Konsolidierung beim Scrub.)
 */

/** DOM-Element, wie in den Evaluate-Callbacks genutzt (minimal, strukturell). */
interface EvaluateElement {
	querySelector(selector: string): EvaluateElement | null;
	querySelectorAll(selector: string): EvaluateElement[];
	getAttribute(name: string): string | null;
	outerHTML: string;
	textContent: string;
	name: string;
	style: Record<string, string>;
	appendChild(child: EvaluateElement): EvaluateElement;
}

declare const document: {
	querySelector(selector: string): EvaluateElement | null;
	querySelectorAll(selector: string): EvaluateElement[];
	createElement(tagName: string): EvaluateElement;
	body: EvaluateElement;
};

declare const window: {
	scrollBy(x: number, y: number): void;
	scrollY: number;
	[key: string]: unknown;
};

declare const location: {
	href: string;
};