/**
 * Type-safe surface for the DOM extraction.
 *
 * The actual logic lives in src/parserDom.ts — deliberately erasable TS
 * (type annotations only), so tsx/Node strip the types and
 * page.evaluate() keeps the functions serializable. The facade does
 * two things:
 *  1. Typing: parserDom.ts defines its result types locally
 *    (serialization-safe without imports); here the kernel signatures are
 *    typed against the canonical types from types.ts — structurally
 *    identical, hence no casts.
 *  2. __name scrub: tsx ≥ 4.21 minifies its transform output
 *    (keepNames: true) and pushes `__name(...)` helper calls INTO the
 *    function bodies for TS files (plain JS was spared).
 *    page.evaluate transfers fn.toString() 1:1 into the browser, where
 *    `__name` doesn't exist („__name is not defined"). The scrub
 *    (regex + new-Function rebuild) lives once in src/domKernel.ts
 *    (`scrubKernel`) — shared SSOT with parserDom.ts
 *    (buildSerpExtractor) and ddgDom.ts (extractDdgSerp); data-flow
 *    docs there.
 *
 * The exports are therefore EAGER-built, cleaned kernels (not wrappers
 * with lazy scrub in the body): search.ts/aiSearch.ts/tests pass them
 * straight to page.evaluate(), which serializes fn.toString() — the
 * serialization point is thus the exported function itself. If a
 * wrapper body referenced helpers at module scope (scrubKernel etc.),
 * the browser blew up with „ReferenceError: <helper> is not defined"
 * (R4 finding no. 2). Scrubbed kernel bodies instead only reference globals
 * (document, NodeFilter literals, Object.entries …) and are browser-safe.
 */
import {
	extractResultsFromDom as extractResultsImpl,
	extractAiOverviewFromDom as extractAiImpl,
	extractSerpFromDom as extractSerpImpl,
} from "./parserDom.js";
import { scrubKernel } from "./domKernel.js";
import type { ParsedSerp, RawParseResult } from "./types.js";

/**
 * Results + diagnostics counters from the SERP DOM (single extraction kernel).
 */
export const extractResultsFromDom: () => RawParseResult =
	scrubKernel<() => RawParseResult>(extractResultsImpl.toString());

/** AI summary (AI Overview) from the DOM, null if not found. */
export const extractAiOverviewFromDom: () => string | null =
	scrubKernel<() => string | null>(extractAiImpl.toString());

/**
 * Combo kernel (L5): results + AI Overview in one page.evaluate.
 * Used by src/search.ts as the single extraction call. The kernel
 * already chains the scrubbed individual source texts internally
 * (parserDom.ts); here only its own body is appended.
 */
export const extractSerpFromDom: () => Promise<ParsedSerp> =
	scrubKernel<() => Promise<ParsedSerp>>(extractSerpImpl.toString());