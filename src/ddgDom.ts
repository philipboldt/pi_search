/**
 * DOM extraction for the DuckDuckGo search results page.
 *
 * IMPORTANT: this file is deliberately „erasable TS" — types, interfaces and
 * annotations are only stripped away by tsx/esbuild (tsconfig:
 * `erasableSyntaxOnly`), the runtime structure stays identical to plain JS.
 * Only this way the kernel serializes cleanly into the browser for
 * `page.evaluate()`. page.evaluate takes `fn.toString()` literally and
 * transfers ONLY the given function — module-scope values do not survive
 * the serialization. Therefore:
 *  - no imports in KERNEL BODIES (and thus no module-scope
 *    references from the kernel either); the only import below (scrubKernel)
 *    is a node-side top-level call at module load time and
 *    survives the serialization, because page.evaluate only transfers
 *    the function source text (data-flow docs: src/domKernel.ts).
 *  - DOM accesses structurally typed (ElementLike below — no lib.dom,
 *    no Node imports; same pattern as src/parserDom.ts).
 *
 * Convention contract for DOM-evaluate kernel files (parserDom.ts +
 * ddgDom.ts): erasable syntax only, no module-scope constants in
 * kernel bodies, one kernel export per engine purpose, scrub helpers only
 * node-side — common place + rationale: src/domKernel.ts.
 *
 * ⚠ Transpiler warning (inherited from R4, see parserDom.ts): tsx ≥ 4.21
 * minifies its transform output (keepNames: true) and pushes
 * `__name(...)` helper calls INTO the function bodies for TS files.
 * page.evaluate serializes the source text 1:1 into the browser, where
 * `__name` does not exist. Remedy: at the end of the file the kernel is
 * scrubbed via scrubKernel() (shared helper from src/domKernel.ts) and
 * rebuilt with new Function — the EXPORT is therefore an eagerly
 * built, cleaned kernel, not the raw function.
 *
 * ---------------------------------------------------------------------------
 * Live verification of the source (Dec 2026, curl + Playwright):
 * ---------------------------------------------------------------------------
 * Chosen source: `https://html.duckduckgo.com/html/?q=<query>` —
 * server-rendered, plain HTML, no JS requirement, HTTP 200 with
 * full `.result` blocks. (`lite.duckduckgo.com/lite/` delivers
 * only a JS-challenge-like shell or simpler markup and is thus
 * the worse primary path; the html endpoint is the reliable one.)
 * Anomaly found during verification: the endpoint throttles per IP address
 * — after ~2-3 requests in quick succession comes an HTTP 202 with
 * an „anomaly.js" challenge page instead of SERP. A real Chrome (our
 * broker profile with stealth init script) will hit this throttle
 * considerably more rarely; the canary („drift" at 0 `.result` blocks)
 * reports it as partial result instead of throw anyway.
 *
 * Markup finding (live, query „titanic cast", 10 results):
 *  - Result block: <div class="result results_links results_links_deep
 *    web-result "> (ad blocks additionally with `result--ad`).
 *  - Title + link: <h2 class="result__title"><a class="result__a"
 *    href="//duckduckgo.com/l/?uddg=<urlencoded>&rut=<hash>">Title</a></h2>
 *  - Snippet: <a class="result__snippet" href="…">…<b>Markierung</b>…</a>
 *  - Breadcrumb URL: a.result__url (readable, but already contained in
 *    the uddg href — not needed).
 *  - Redirect format: ANY result link (result__a, result__url,
 *    result__snippet, icon) points at `//duckduckgo.com/l/?uddg=<enc>&rut=…`
 *    — the real target URL sits in the URL-decoded `uddg` parameter
 *    (searchParams.get("uddg") decodes percent-encoding automatically).
 *  - Ad marker: class `result--ad` on the block plus badge element
 *    (`result__badge` / badge text „Ad"/„Anzeige"/„Sponsored"). In the
 *    verification the test queries showed no ads (DDG switches ads
 *    on per query/region) — the detection covers both markers;
 *    the fixture test uses a rebuilt ad-block markup.
 *
 * Extraction strategy (one kernel, `extractDdgSerp`):
 *  - collect all div.result blocks (canary anchor: at least one?),
 *  - filter ad blocks (result--ad / badge) OUT + count them,
 *  - a.result__a[href] → decode uddg redirect (otherwise accept
 *    direct external URLs; discard DDG-internal links without uddg),
 *  - title = text of a.result__a, snippet = text of .result__snippet,
 *  - URL dedupe, diagnostic counters (entries/dropped/ads/canary).
 */

// ---------------------------------------------------------------------------
// Narrow structural DOM form (runs in the browser, but is checked
// node-side by tsc — hence own minimal form instead of lib.dom/@types/node).
// ---------------------------------------------------------------------------

/** DOM element (structural minimal form; only what the kernel uses). */
interface ElementLike {
	querySelector(selector: string): ElementLike | null;
	querySelectorAll(selector: string): ElementLike[];
	getAttribute(name: string): string | null;
	textContent: string | null;
}

/**
 * Kernel's browser global (document): structural declaration
 * (tsconfig has no lib.dom; at runtime the browser provides it).
 * `location.href` is NO LONGER needed (uddg hrefs are always
 * protocol-relative //duckduckgo.com/… and fall out via the hostname
 * pattern — the file:// fixture path needs no location base).
 */
declare const document: {
	querySelectorAll(selector: string): ElementLike[];
};

// ---------------------------------------------------------------------------
// Result types (mirror of the canonical types in src/types.ts; ddgDom.ts
// stays serialization-proof WITHOUT imports — like parserDom.ts the types
// are defined locally here; src/duckduckgo.ts types against types.ts,
// structurally congruent).
// ---------------------------------------------------------------------------

/** A raw DDG search result, as extracted from the DOM. */
interface RawDdgResult {
	title: string;
	url: string;
	snippet: string;
}

/**
 * Diagnostic counters of the DDG DOM extraction (basis for Graceful Degrade
 * and D2's engine section):
 */
interface DdgParseStats {
	/** `.result` blocks in the DOM (before ad/URL discarding). */
	entries: number;
	/** Entries without a resolvable target URL (discarded). */
	dropped: number;
	/** Blocks recognized as advertising and filtered out. */
	ads: number;
	/** "ok" = .result anchors there; "drift" = DDG changed the layout (or
	 * delivered the anomaly challenge — both cases: check parser selectors
	 * resp. source). */
	canary: "ok" | "drift";
}

/** Raw result of the DDG DOM extraction: results + diagnostic counters. */
interface RawDdgParseResult {
	results: RawDdgResult[];
	stats: DdgParseStats;
}

/**
 * Extracts search results from the DDG SERP DOM (div.result blocks).
 * Deliberately SYNCHRONOUS (like extractDdgSerp): pure DOM read path without
 * own asyncrony — the page.evaluate contract stays promise-shaped.
 */
function extractDdgSerpImpl(): RawDdgParseResult {
	/** Collision-free text smoothing (INSIDE the function: page.evaluate
	 * serializes only this function, no module-scope helpers). */
	function normText(text: string | null | undefined): string {
		return (text || "").replace(/\s+/g, " ").trim();
	}

	/**
	 * Real target URL from a result href:
	 *  - DDG redirect `//duckduckgo.com/l/?uddg=<enc>&rut=…` → decode
	 *    uddg (searchParams.get() takes over the percent-decoding),
	 *  - direct external href (in case DDG ever delivers unredirected) →
	 *    return it,
	 *  - everything else (DDG-internal without uddg, empty href) → null.
	 */
	function resolveTargetUrl(rawHref: string | null): string | null {
		const raw = rawHref || "";
		if (!raw) return null;
		let url: URL;
		try {
			url = new URL(raw, "https://duckduckgo.com/");
		} catch {
			return null;
		}
		const isDdgHost = /(^|\.)duckduckgo\.com$/i.test(url.hostname);
		if (isDdgHost) {
			// Redirect path: the uddg parameter is the (encoded) target URL.
			const target = url.searchParams.get("uddg");
			if (!target || !/^https?:\/\//i.test(target)) return null;
			try {
				url = new URL(target);
			} catch {
				return null;
			}
			if (!/^https?:/i.test(url.href)) return null;
			if (/(^|\.)duckduckgo\.com$/i.test(url.hostname)) return null;
			return url.toString();
		}
		if (!/^https?:/i.test(url.href)) return null;
		return url.toString();
	}

	/**
	 * Ad detection: `result--ad` class on the block OR badge element
	 * with ad lettering („Ad"/„Anzeige"/„Sponsored"). Both are the markers
	 * DDG deploys (result__badge / badge text).
	 */
	function isAdBlock(block: ElementLike): boolean {
		const cls = block.getAttribute("class") || "";
		if (/(^|\s)result--ad(\s|$)/.test(cls)) return true;
		const badge = block.querySelector(".result__badge, [class*='badge']");
		if (badge && /^(ad|anzeige|sponsored)$/i.test(normText(badge.textContent))) return true;
		return false;
	}

	const blocks = document.querySelectorAll("div.result");
	const stats: DdgParseStats = {
		entries: blocks.length,
		dropped: 0,
		ads: 0,
		// Canary: do .result blocks appear at all? All missing (empty
		// HTML, anomaly challenge, layout drift) → "drift".
		canary: blocks.length > 0 ? "ok" : "drift",
	};

	const results: RawDdgResult[] = [];
	const seenUrls = new Set<string>();
	for (const block of blocks) {
		const anchor = block.querySelector("a.result__a");
		if (!anchor) continue;  // block without result anchor (other structure)
		// Ads filtered out FIRST (ad blocks often have no resolvable
		// uddg href — otherwise they would count wrongly as dropped).
		if (isAdBlock(block)) {
			stats.ads++;
			continue;
		}
		const url = resolveTargetUrl(anchor.getAttribute("href"));
		if (!url) {
			stats.dropped++;
			continue;
		}
		if (seenUrls.has(url)) continue;
		seenUrls.add(url);
		const title = normText(anchor.textContent);
		if (!title || title.length < 2) continue;
		const snippetEl = block.querySelector("a.result__snippet, .result__snippet");
		results.push({
			title,
			url,
			snippet: normText(snippetEl ? snippetEl.textContent : ""),
		});
	}
	return { results, stats };
}

// ---------------------------------------------------------------------------
// Export: scrubbed, typed kernel (pattern from src/parser.ts) —
// tsx-__name scrub + new-Function rebuild, so the export can go
// directly to page.evaluate() (self-contained browser source text).
// ---------------------------------------------------------------------------

// Node-side import (top-level, never in the kernel body): shared
// __name scrub, SSOT src/domKernel.ts.
import { scrubKernel } from "./domKernel.js";
import type { DdgParseResult } from "./types.js";

/**
 * DDG SERP extraction kernel: { results, stats } from one
 * page.evaluate round trip (src/duckduckgo.ts). Eagerly built + cleaned
 * (see module doc: __name trap, scrubKernel from domKernel.ts).
 */
export const extractDdgSerp: () => Promise<DdgParseResult> =
	scrubKernel<() => Promise<DdgParseResult>>(extractDdgSerpImpl.toString());
