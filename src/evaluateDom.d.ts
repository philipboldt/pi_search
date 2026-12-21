/**
 * Minimal ambient declaration of the browser globals used in
 * page.evaluate() callbacks (src/ + tests/diagnostics tools).
 *
 * Who needs the bridge (S6 decision: deliberately KEPT, option A):
 *  - src/serp.ts + src/human.ts: their evaluate callbacks access
 *    document/window directly and use no own file-local types;
 *  - tests/diagnostics tools (test/debug-dom.ts and similar): same situation.
 * The two DOM-evaluate kernel files src/parserDom.ts and src/ddgDom.ts
 * do NOT need it: they define their DOM usage additionally via their own
 * narrow ElementLike/TextLike interfaces at file scope
 * (conventions contract: src/domKernel.ts) — the bridge stays deliberately
 * foreign to them, so the kernel files stay serialization-safe without
 * an ambient dependency.
 *
 * Why not lib.dom? tsconfig sets `lib: ["ES2024"]` so DOM/Node don't
 * accidentally come fully into the type picture (collision/drift source:
 * lib.dom elements vs. the structural kernel types vs. @types/node).
 * The evaluate callbacks run in Chromium, but tsc checks their function
 * bodies node-side — hence here only the structural minimal forms of
 * what is actually used (R1).
 * (Alternative option B — narrow file-local types in all callback files
 * and dissolving this file — would be possible, but would touch
 * serp.ts/human.ts/tests; S6 keeps the consolidation for the scrub.)
 */

/** DOM element, as used in the evaluate callbacks (minimal, structural). */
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