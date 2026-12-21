/**
 * DOM evaluate kernel: shared conventions + __name scrub (SSOT).
 *
 * This file is NODE code (like parser.ts/parserDom.ts/ddgDom.ts) but only
 * wraps kernel source-text behavior — it is NEVER itself passed to
 * page.evaluate() and therefore needs to be neither erasable nor
 * serialization-safe.
 *
 * ---------------------------------------------------------------------------
 * Data flow (verified, tsx ≥ 4.21):
 *
 *   1. tsx transpiles src/parserDom.ts / src/ddgDom.ts (keepNames: true,
 *      minified) and pushes `__name(...)` helper calls INTO the function
 *      bodies of the exported kernels.
 *   2. At the NODE-side module load time (not in the browser!) the kernel
 *      source texts are collected via fn.toString():
 *        - parserDom.ts: buildSerpExtractor chains the two individual
 *          kernel source texts (each stripNameHelpers-scrubbed) into a
 *          self-contained combo kernel;
 *        - parser.ts: scrubKernel() scrubs the individual kernels and
 *          rebuilds them via new Function;
 *        - ddgDom.ts: scrubKernel() scrubs extractDdgSerpImpl.
 *   3. Only AFTER that do search.ts/aiSearch.ts/duckduckgo.ts/tests pass
 *      the cleaned kernels on to page.evaluate(fn) — playwright serializes
 *      fn.toString() 1:1 into the browser, where `__name` doesn't exist.
 *
 * Consequence for the kernel files (parserDom.ts, ddgDom.ts):
 *  - The scrub runs node-side on fn.toString() source text — importing a
 *    scrub helper from THIS file is serialization-safe AS LONG AS it is
 *    only called at top level (at module load time) and no kernel body
 *    references it (otherwise the reference doesn't survive the
 *    page.evaluate serialization → ReferenceError in the browser).
 *  - Kernel bodies reference only globals after the scrub (document,
 *    NodeFilter literals 4/2/1, Object.entries …) and are browser-safe.
 *
 * ---------------------------------------------------------------------------
 * Conventions contract for DOM evaluate kernel files (parserDom.ts, ddgDom.ts):
 *  - erasable syntax only (tsconfig: erasableSyntaxOnly) — only type
 *    annotations are stripped, the runtime structure stays plain JS;
 *  - no module-scope constants that kernel bodies REFERERENCE
 *    (constants as literals directly in the kernels — tsx-__name trap);
 *  - one kernel export per engine purpose (SERP results, AI overview,
 *    combo, DDG SERP);
 *  - imports (if needed) only for node-side top-level calls (e.g.
 *    scrubKernel/stripNameHelpers here), never in kernel bodies;
 *  - DOM access structurally typed (ElementLike/TextLike at file scope,
 *    no lib.dom) or via src/evaluateDom.d.ts (ambient bridge for the
 *    remaining evaluate callbacks).
 */

/**
 * Statement form of the tsx __name helpers (`__name(fn,"fn");`), bounded
 * by line start, `;`, `{` or `}`. `x = __name(...)` assignments (would
 * replace the value) stay untouched — they don't occur in the tsx
 * outputs of the kernels.
 *
 * ONE source for parser.ts (scrubKernel), parserDom.ts
 * (buildSerpExtractor chaining) and ddgDom.ts (scrubKernel) — before,
 * the regex existed threefold (parser.ts inline + parserDom.ts
 * stripTranspilerNameHelpers + ddgDom.ts via parser.ts import).
 */
const NAME_HELPER_RE = /(?<=^|[;{}])[ \t]*__name\s*\([^()]*\);/g;

/**
 * Removes the tsx/esbuild __name helper calls from a kernel source text.
 * Pure string operation — runs node-side (module load time) on
 * fn.toString() output, never in the browser (see module doc above).
 */
export function stripNameHelpers(source: string): string {
	return source.replace(NAME_HELPER_RE, "");
}

/**
 * Scrubs the tsx __name helper calls out of a kernel source text and
 * rebuilds it via new Function. Runs on the node side (module load
 * time) — the rebuilt kernel is self-contained and thus
 * page.evaluate-serialization-safe.
 */
export function scrubKernel<T>(source: string): T {
	// Intentional (module doc above): the scrubbed kernel source text is
	// deliberately rebuilt here via new Function so it is self-contained
	// and page.evaluate-serialization-safe.
	// eslint-disable-next-line @typescript-eslint/no-implied-eval -- Deliberate kernel rebuild via new Function, rationale: comment + module doc above.
	const factory = new Function(
		`return (${stripNameHelpers(source)});`,
	) as () => T;
	return factory();
}