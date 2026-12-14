/**
 * Minimale Ambient-Deklaration der Browser-Globals, die in
 * page.evaluate()-Callbacks (src/ + Tests/Diagnose-Tools) verwendet werden.
 *
 * Hintergrund (R1): tsconfig setzt `lib: ["ES2024"]`, damit DOM/Node nicht
 * versehentlich komplett mit ins Typ-Bild kommen. Die Evaluate-Callbacks
 * laufen zwar in Chromium, aber tsc prüft ihre Funktionsrümpfe node-seitig
 * — daher hier nur die structural Minimalformen dessen, was tatsächlich
 * genutzt wird. (R4: src/parserDom.ts typisiert seine DOM-Nutzung zusätzlich
 * mit eigenen schmalen ElementLike/TextLike-Interfaces im-file — keine
 * Abhängigkeit von dieser Datei; sie bleibt für die übrigen Callbacks
 * (serp.ts, human.ts, Tests) bestehen.)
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