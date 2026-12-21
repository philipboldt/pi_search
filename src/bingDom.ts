/**
 * DOM extraction for the Bing search results page.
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
 *    no Node imports; same pattern as src/ddgDom.ts).
 *  - Kernel bodies contain ONLY function DECLARATIONS (no
 *    arrow functions): tsx ≥ 4.21 minifies arrow functions to
 *    `__name(sel => …, "q")` EXPRESSIONS in the body, and the scrubKernel
 *    regex does not catch nested parentheses (A0 finding §4,
 *    test-artifacts/probe-bing.md). The declaration form `__name(q,"q");`
 *    is scrubbed cleanly instead.
 *
 * Convention contract for DOM-evaluate kernel files (parserDom.ts,
 * ddgDom.ts, bingDom.ts): erasable syntax only, no module-scope
 * constants in kernel bodies, one kernel export per engine purpose,
 * scrub helpers only node-side — common place + rationale:
 * src/domKernel.ts.
 *
 * ---------------------------------------------------------------------------
 * Live verification of the source (Dec 2026, probe tools/probe-bing.ts):
 * ---------------------------------------------------------------------------
 * Chosen source: `https://www.bing.com/search?q=<query>&count=30&mkt=…`
 * — DOM SERP with 10× `li.b_algo` blocks per page. The `count=` param is
 * NOT a page-length control (always 10 results), but the
 * deterministic Cloudflare-Turnstile bypass (A0 finding §5.2/§7) —
 * navigation part, not kernel business, here only for completeness.
 *
 * Markup finding (live, query „titanic cast", mkt=de-DE, 10 results —
 * test-artifacts/probe-bing.md):
 *  - Result block: <li class="b_algo" data-id="" iid="…" data-bm="…">.
 *  - Title + link: <h2><a href="…">…<strong>Markierung</strong>…</a></h2>
 *    (textContent lets <strong> flow through as plain text).
 *  - Snippet: <div class="b_caption"><p class="b_lineclamp2">…</p></div>
 *    (may contain an `a.b_algoReadMore` „Mehr lesen"-appendix —
 *    textContent hangs its text on gently anyway, it stays).
 *  - Display URL: <cite> (cleaned path display, e. g. „https://www.imdb.com
 *    › title › fullcredits") — DISPLAY ONLY, not the target URL.
 *  - Result URLs are redirect wrappers (A0 finding §2): ANY h2>a-href
 *    points at `https://www.bing.com/ck/a?!&&p=…&u=a1<base64url>&ntb=1` —
 *    the real target URL sits in the base64url decode of the value after
 *    `u=a1`. The plan (A2) initially assumed direct URLs; the probe
 *    finding refutes that → the kernel decodes ck/a the way DDG decodes
 *    its uddg parameter, otherwise accepts direct external URLs
 *    (defensively, in case Bing ever delivers unredirected).
 *  - Ad markers (A0 finding §3, DEFENSIVE): in all 5 observed SERPs
 *    (incl. 5 commercial DE queries) Bing delivered purely organic —
 *    data-isalc/.b_adline/.c_sns/data-pup/li.b_ad appeared 0×. The
 *    filtering rule stays carried along (Bing switches ads on per
 *    query/region); the fixture test uses rebuilt ad markup.
 *  - Canary (A0 finding §4): `li.b_algo` count > 0 → "ok"; on the
 *    Turnstile wall („Noch ein letzter Schritt") or layout drift → "drift".
 *
 * Extraction strategy (one kernel, `extractBingSerp` — mirror of
 * extractDdgSerp):
 *  - collect all li.b_algo blocks (canary anchor: at least one?),
 *  - filter ad blocks (data-isalc/.b_adline/.c_sns/data-pup/b_ad/badge text)
 *    OUT + count them,
 *  - h2 > a → ck/a redirect: base64url-decode the `u=a1` segment
 *    (otherwise accept direct external URLs; discard Bing-internal
 *    links without decode),
 *  - title = text of h2 > a, snippet = text of .b_caption p,
 *  - URL dedupe, diagnostic counters (entries/dropped/ads/canary).
 */

// ---------------------------------------------------------------------------
// Narrow structural DOM form (runs in the browser, but is checked
// node-side by tsc — hence own minimal form instead of lib.dom/@types/node;
// mirror src/ddgDom.ts).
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
 */
declare const document: {
	querySelectorAll(selector: string): ElementLike[];
};

/**
 * Kernel's browser globals (atob/TextDecoder): called ONLY in the browser
 * (page.evaluate context), structural declaration like document.
 */
declare const atob: (binary: string) => string;
declare const TextDecoder: {
	new (): { decode(bytes: Uint8Array): string };
};

// ---------------------------------------------------------------------------
// Result types (mirror of the canonical types in src/types.ts; bingDom.ts
// stays serialization-proof WITHOUT imports — like ddgDom.ts the types are
// defined locally here; src/bing.ts (A3) types against types.ts,
// structurally congruent).
// ---------------------------------------------------------------------------

/** A raw Bing search result, as extracted from the DOM. */
interface RawBingResult {
	title: string;
	url: string;
	snippet: string;
}

/**
 * Diagnostic counters of the Bing DOM extraction (basis for Graceful Degrade
 * and the engine section):
 */
interface BingParseStats {
	/** `li.b_algo` blocks in the DOM (before ad/URL discarding). */
	entries: number;
	/** Entries without a resolvable target URL (discarded). */
	dropped: number;
	/** Blocks recognized as advertising and filtered out. */
	ads: number;
	/** "ok" = li.b_algo anchors there; "drift" = Bing changed the layout
	 * (or delivered the Turnstile wall — both cases: check parser selectors
	 * resp. source). */
	canary: "ok" | "drift";
}

/** Raw result of the Bing DOM extraction: results + diagnostic counters. */
interface RawBingParseResult {
	results: RawBingResult[];
	stats: BingParseStats;
}

/**
 * Extracts search results from the Bing SERP DOM (li.b_algo blocks).
 * Deliberately SYNCHRONOUS (like extractDdgSerp): pure DOM read path
 * without own asyncrony — the page.evaluate contract stays promise-shaped.
 */
function extractBingSerpImpl(): RawBingParseResult {
	/** Collision-free text smoothing (INSIDE the function: page.evaluate
	 * serializes only this function, no module-scope helpers). */
	function normText(text: string | null | undefined): string {
		return (text || "").replace(/\s+/g, " ").trim();
	}

	/**
	 * Base64url decode of a ck/a `u=a1` payload target URL (A0 finding §2):
	 *  - base64url → base64 (charset + padding),
	 *  - atob → byte string, TextDecoder → UTF-8 plaintext,
	 *  - validation: http(s) scheme, not Bing-internal, otherwise null.
	 * Only function declarations (tsx-__name trap, module doc above).
	 */
	function decodeCkPayload(payload: string): string | null {
		if (!payload) return null;
		let b64 = payload.replace(/-/g, "+").replace(/_/g, "/");
		while (b64.length % 4 !== 0) b64 += "=";
		let target: string;
		try {
			const bin = atob(b64);
			const bytes = new Uint8Array(bin.length);
			for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
			target = new TextDecoder().decode(bytes);
		} catch {
			return null;  // invalid base64 → treat like not resolvable
		}
		let url: URL;
		try {
			url = new URL(target);
		} catch {
			return null;
		}
		if (!/^https?:/i.test(url.href)) return null;
		if (/(^|\.)bing\.com$/i.test(url.hostname)) return null;
		return url.toString();
	}

	/**
	 * Real target URL from a result href (mirror of resolveTargetUrl
	 * in ddgDom.ts, but base64url instead of uddg):
	 *  - Bing redirect `www.bing.com/ck/a?…&u=a1<base64url>&ntb=1` →
	 *    base64url-decode the `u` parameter from „a1" on,
	 *  - direct external href (in case Bing ever delivers unredirected) →
	 *    return it,
	 *  - everything else (Bing-internal without a decodable u, empty href) → null.
	 */
	function resolveTargetUrl(rawHref: string | null): string | null {
		const raw = rawHref || "";
		if (!raw) return null;
		let url: URL;
		try {
			url = new URL(raw, "https://www.bing.com/");
		} catch {
			return null;
		}
		if (/(^|\.)bing\.com$/i.test(url.hostname)) {
			// Redirect path: the u parameter starts with "a1" + base64url payload.
			const param = url.searchParams.get("u") || "";
			if (!param.startsWith("a1")) return null;
			return decodeCkPayload(param.slice(2));
		}
		if (!/^https?:/i.test(url.href)) return null;
		return url.toString();
	}

	/**
	 * Ad detection (A0 finding §3, defensive rule — in the observed
	 * session Bing never served ads): `data-isalc`-/`data-pup` attribute OR
	 * ad badge element (`.b_adline`/`.c_sns`/`li.b_ad`) OR ad lettering
	 * („Ad"/„Anzeige"/„Sponsored"/„Gesponsert") in the first 200 characters.
	 */
	function isAdBlock(block: ElementLike): boolean {
		if (block.getAttribute("data-isalc") !== null) return true;
		if (block.getAttribute("data-pup") !== null) return true;
		const badge = block.querySelector(
			".b_adline, .c_sns, .b_ad, [data-isalc], [data-pup]",
		);
		if (badge) return true;
		const head = normText(block.textContent).slice(0, 200);
		return /(^|\s)(Ad|Anzeige|Sponsored|Gesponsert)(\s|$)/.test(head);
	}

	const blocks = document.querySelectorAll("li.b_algo");
	const stats: BingParseStats = {
		entries: blocks.length,
		dropped: 0,
		ads: 0,
		// Canary: do .b_algo blocks appear at all? All missing (empty
		// HTML, Turnstile wall, layout drift) → "drift".
		canary: blocks.length > 0 ? "ok" : "drift",
	};

	const results: RawBingResult[] = [];
	const seenUrls = new Set<string>();
	for (const block of blocks) {
		const anchor = block.querySelector("h2 a");
		if (!anchor) continue;  // block without result anchor (other structure)
		// Ads filtered out FIRST (ad blocks often have no decodable
		// ck/a href — otherwise they would count wrongly as dropped).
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
		const snippetEl = block.querySelector(".b_caption p");
		results.push({
			title,
			url,
			snippet: normText(snippetEl ? snippetEl.textContent : ""),
		});
	}
	return { results, stats };
}

// ---------------------------------------------------------------------------
// Export: scrubbed, typed kernel (pattern from src/ddgDom.ts) —
// tsx-__name scrub + new-Function rebuild, so the export can go
// directly to page.evaluate() (self-contained browser source text).
// ---------------------------------------------------------------------------

// Node-side import (top-level, never in the kernel body): shared
// __name scrub, SSOT src/domKernel.ts.
import { scrubKernel } from "./domKernel.js";
import type { BingParseResult } from "./types.js";

/**
 * Bing SERP extraction kernel: { results, stats } from one
 * page.evaluate round trip (src/bing.ts, A3). Eagerly built + cleaned
 * (see module doc: __name trap, scrubKernel from domKernel.ts).
 */
export const extractBingSerp: () => Promise<BingParseResult> =
	scrubKernel<() => Promise<BingParseResult>>(extractBingSerpImpl.toString());