/**
  * DOM extraction for the Google search results page.
 *
  * IMPORTANT: this file is deliberately „erasable TS" — types, interfaces and
  * annotations are only stripped by tsx/esbuild (tsconfig:
  * `erasableSyntaxOnly`), the runtime structure stays identical to plain JS.
  * Only then do the functions serialize cleanly into the browser via
  * `page.evaluate()`. page.evaluate takes `fn.toString()` literally and carries
  * only the given function over — module-scope values do NOT survive the
  * serialization. Therefore:
  *  - no imports in KERNEL BODIES (and no module-scope references from the
  *    kernels). Exceptions are node-side top-level callers (the import of
  *    stripNameHelpers from src/domKernel.ts below): page.evaluate serializes
  *    only the function source, not the module, so such imports survive the
  *    serialization — as long as no body references them (data-flow docs:
  *    src/domKernel.ts).
  *  - no helper constants in module scope that kernel bodies reference
  *    (NodeFilter constants as literals 4/2/1 directly in the kernels),
  *  - DOM access structurally typed (ElementLike/TextLike below — no
  *    lib.dom, no Node imports).
 *    kein lib.dom, keine Node-Imports).
 *
  * Convention contract for DOM evaluate kernel files (parserDom.ts +
  * ddgDom.ts): erasable syntax only, no module-scope constants in kernel
  * bodies, one kernel export per engine purpose, scrub helpers only
  * node-side — common place + rationale: src/domKernel.ts.
 *
  * ⚠ Transpiler warning (R4 finding): tsx ≥ 4.21 minifies its transform output
  * (keepNames: true, for ALL loaders) and pushes `__name(...)`-helper calls
  * INTO the function bodies for TS files (for plain JS the body stayed
  * untouched). page.evaluate serializes the source 1:1 into the browser,
  * where `__name` does not exist („__name is not defined").
  * Remedy: the combined kernel below shaves off the helper calls when chaining
  * via stripNameHelpers (SSOT: src/domKernel.ts, node-side call at module-
  * load time); for the single kernels
  * (extractResultsFromDom/extractAiOverviewFromDom) src/parser.ts
  * provides the same cleanup at export time (scrubKernel from domKernel.ts),
  * before search.ts/aiSearch.ts/tests hand them to page.evaluate.
 *
  * Two layout passes:
  *  Pass 1 (current SERP, since ~2024): every organic result URL sits in a
  *    <div class="yuRUbf"> with <a jsname="UWckNb"> (obfuscated:
  *    href="/goto?url=CAES…" or /url?q=<plaintext>) plus <cite> breadcrumb;
  *    the snippet sits in a sibling cell with class "VwiC3b".
  *    Sitelinks/„Weitere Ergebnisse"-blocks have NO yuRUbf -> drop out.
  *  Pass 2 (fallback, older/special layouts): global anchor scan for h3.
 *
  * URL resolution (priority):
  *  1. direct external href
  *  2. google.com/url?q=<real-url> (plaintext redirect)
  *  3. /goto?url=<CAES blob> -> NO LONGER fetched in the page context
  *     (the redirect ends cross-origin without CORS -> "Failed to fetch";
  *     without cookies an interstitial comes instead of 302). Instead the
  *     parser returns gotoHref; src/resolveGoto.ts resolves it node-side
  *     with the session cookies of the Chrome profile.
  *  4. <cite> breadcrumbs: "https://x.de › a › b" -> https://x.de/a/b
  *     (truncated/middle "…" segments fall back to the domain)
  *  5. no URL (Q1 rescue, plan-search-quality): entries without a
  *     resolvable URL are NO LONGER dropped outright, but passed through
  *     with url: "" and resolvedVia: "title" to the end
  *     (position + title/snippet are not lost). Discarded only when
  *     title AND snippet are empty too.
 *
  * Extraction kernels (three, all self-contained):
  *  - extractResultsFromDom():   only SERP hits + diagnostics counters
  *  - extractAiOverviewFromDom(): only the AI summary
  *  - extractSerpFromDom():      combined (L5) — BOTH in a single
  *    page.evaluate round; chained from the kernel source texts
  *    (see header comment below).
 */

// ---------------------------------------------------------------------------
// Narrow structural DOM shapes (run in the browser, but are checked node-side
// by tsc — hence own minimal types instead of lib.dom/@types/node).
// ---------------------------------------------------------------------------

/** DOM element (structural minimal shape; Node/Text nodes are elements too). */
interface ElementLike {
	querySelector(selector: string): ElementLike | null;
	querySelectorAll(selector: string): ElementLike[];
	getAttribute(name: string): string | null;
	textContent: string | null;
		/** Only complete on real <a> elements (anchor). */
	href?: string;
	parentElement: ElementLike | null;
	closest(selector: string): ElementLike | null;
}

/** Text node, as used by the TreeWalker kernels (minimal, structural). */
interface TextLike {
	textContent: string | null;
	parentElement: ElementLike | null;
}

/** Minimal shape of the page-evaluate document (querySelectorAll + TreeWalker). */
interface DocumentLike {
	querySelectorAll(selector: string): ElementLike[];
	body: ElementLike;
	createTreeWalker(root: ElementLike, whatToShow: number, filter?: TreeObjectFilter): TreeWalkerLike;
}

/** TreeWalker filter (acceptNode return values NodeFilter.FILTER_*). */
interface TreeObjectFilter {
	acceptNode(node: TextLike): number;
}

/** Minimal shape of the TreeWalker (nextNode loops). */
interface TreeWalkerLike {
	nextNode(): TextLike | null;
}

/** NodeFilter constants (whatToShow = NodeFilter.SHOW_TEXT, filter states):
  * the values (4/2/1) sit in the kernels as literals — module-scope
  * constants don't survive the page.evaluate serialization.
 */

/**
  * Browser globals of the kernels (document/location): structural
  * declaration (tsconfig has no lib.dom; the browser provides them at runtime).
 */
declare const document: DocumentLike;
declare const location: { href: string };

// ---------------------------------------------------------------------------
// Result types (mirror of the canonical types in src/types.ts; page.evaluate
// returns them as JSON, hence no class hierarchy needed). Since
// parserDom.ts must stay serialization-safe WITHOUT imports (see header),
// the types are defined locally here — src/parser.ts types the kernel
// signatures against the types from types.ts (structurally identical).
// ---------------------------------------------------------------------------

/** Resolution path of a result URL (mirror of types.ts#ResolvedVia). */
type ViaKind = "direct" | "url-q" | "goto" | "cite" | "title";

/** A raw search hit, as extracted from the DOM. */
interface RawResult {
	title: string;
	snippet: string;
		/** Target URL; "" for URL-less rescues (resolvedVia: "title", Q1). */
	url: string;
		/** Resolution path of the URL (diagnostics). */
	resolvedVia: ViaKind;
	/**
	  * CAES blob href (/goto) — set only on goto candidates, otherwise
	  * explicitly undefined (exactOptionalPropertyTypes).
	 */
	gotoHref?: string | undefined;
}

/**
  * Diagnostics counters of the DOM extraction (basis for graceful
  * degrade): how many entries were collected/dropped and whether the
  * structural anchors are still present (selector drift screening).
 */
interface ParseStats {
		/** Collected entries before URL dedupe/dropping. */
	entries: number;
	/**
	  * Entries without a resolvable URL that ALSO had title AND snippet empty
	  * (dropped). URL-less entries with text are rescued as resolvedVia:
	  * "title" (Q1) and no longer count.
	 */
	dropped: number;
		/** Entries with /goto href (resolved node-side in search.ts). */
	gotoPending: number;
		/** "ok" = structural anchors present; "drift" = Google changed the layout. */
	canary: "ok" | "drift";
}

/** Raw result of the DOM extraction: hits + diagnostics counters. */
interface RawParseResult {
	results: RawResult[];
	stats: ParseStats;
}

/** Raw result of the combined extraction (L5): hits + AI summary. */
interface ParsedSerp {
	results: RawResult[];
	stats: ParseStats;
		/** Summary from the Google AI search (AI Overview), null if not found. */
	aiSummary: string | null;
}

/**
  * Extracts search hits (link + title + snippet) from the SERP DOM.
  * @returns hit list + diagnostics counters.
  *   stats: diagnostics counters — entries (collected entries), dropped
  *   (discarded without resolvable URL AND without title/snippet; URL-less
  *   entries with text are rescued as resolvedVia "title"),
  *   gotoPending (/goto candidates, resolved node-side),
  *   canary (selector drift screening).
 */
// Deliberately SYNCHRONOUS (no async): pure DOM read path without own
// asynchronicity. The page.evaluate contract stays Promise-shaped anyway
// (evaluate/caller both await) — require-await would otherwise flag the async bodies.
export function extractResultsFromDom(): RawParseResult {
		/** Collider-free text smoothing (must sit INSIDE the function:
	 	 * page.evaluate serializes only this function, no module-scope helpers). */
	function normText(text: string | null | undefined): string {
		return (text || "").replace(/\s+/g, " ").trim();
	}

		/** Title from <h3> or ARIA heading (role=heading). */
	function findTitle(anchor: ElementLike): string {
		const h3 = anchor.querySelector("h3, [role='heading']");
		return h3 ? normText(h3.textContent) : "";
	}

	/**
	  * Real target URL from the href (without /goto blobs):
	  *  - direct href (external URL)  -> return
	  *  - google.com/url?q=<plaintext>  -> resolve the q parameter
	  *  - /goto blobs (CAES…) or internal -> null (resolved via fetch)
	 */
	function resolveDirectUrl(anchor: ElementLike): string | null {
		const raw = anchor.getAttribute("href") || "";
		if (!raw) return null;
		let url: URL;
		try {
			url = new URL(raw, location.href);
		} catch {
			return null;
		}
		if (/google\./i.test(url.hostname)) {
					// Resolve only plaintext redirects (/url?q=https://…);
					// /goto blobs (CAES…) are encrypted -> fetch pass below.
			const target = url.searchParams.get("q") || url.searchParams.get("url");
			if (!target || !/^https?:\/\//i.test(target)) return null;
			try {
				url = new URL(target);
			} catch {
				return null;
			}
		}
		if (!/^https?:/i.test(url.href)) return null;
			// Google-internal links (SERP navigation, login, /search?q=…) out.
		if (/google\./i.test(url.hostname)) return null;
		if (/\/search\/?$/.test(url.pathname)) return null;
		return url.toString();
	}

	/** Is the href an encrypted /goto redirect (CAES blob)? */
	function isGotoHref(anchor: ElementLike): boolean {
		const raw = anchor.getAttribute("href") || "";
		if (!raw) return false;
		try {
			const pathname = new URL(raw, location.href).pathname;
					// endsWith instead of ===: on file:// pages (tests)
					// new URL("/goto?…", "file:///C:/…") yields the path "/C:/goto".
			return /\/goto$/.test(pathname);
		} catch {
			return /^\/goto\?/i.test(raw);
		}
	}

	/**
	  * <cite> breadcrumb -> URL: "https://x.de › a › b" -> https://x.de/a/b.
	  * Truncated end segments ("…", "...") drop off; a "…"/"..." in the
	  * MIDDLE of the breadcrumb (middle way unclear) -> return only the domain.
	 */
	function citeToUrl(anchor: ElementLike): string | null {
		const cite = anchor.querySelector("cite");
		const text = normText(cite ? cite.textContent : "");
		if (!/^https?:\/\//i.test(text)) return null; // e. g. "vor 10 Monaten"
		const parts = text
			.split(/\s*›\s*/)
			.map((s) => s.trim())
			.filter(Boolean);
		if (!parts.length) return null;
			// Discard truncated end segments ("playw...", "…").
		while (parts.length > 1 && /(…|\.\.\.?)$/.test(parts[parts.length - 1]!)) parts.pop();
			// Middle "…" (e. g. "scrapfly.io › … › blocking"): path incomplete
			// -> keep only the domain.
		for (let i = 1; i < parts.length; i++) {
			if (/^(\.\.\.?)$|^…$/.test(parts[i]!)) {
				try {
					return new URL(parts[0]!).origin;
				} catch {
					return null;
				}
			}
		}
		const joined = parts.join("/");
		try {
			const url = new URL(joined);
			if (/google\./i.test(url.hostname)) return null;
			return url.toString();
		} catch {
			return null;
		}
	}

	/** Snippet from the VwiC3b sibling cell; fallback: text heuristic. */
	function findSnippet(anchor: ElementLike, title: string): string {
			// 1) Dedicated snippet element in the result block. .VwiC3b is the
			//    classic, years-stable class; div.s/div.ITZIwc/span.aCOpRe
			//    are fallback candidates (crawl4ai fallback list) for A/B layouts.
		const block = anchor.closest("[data-hveid]");
		const root = block || anchor.parentElement;
		if (root) {
			const el = root.querySelector(
				".VwiC3b, div[data-sncf] .VwiC3b, div.s, div.ITZIwc, span.aCOpRe",
			);
			if (el) {
				const text = normText(el.textContent);
				if (text.length > 30) return text.slice(0, 400);
			}
		}
			// 2) Heuristic: text of the surrounding container without title, cite,
			//    translation link, site name and meta line ("· vor 8 Monaten").
			//    Q1: if the anchor sits in a data-hveid block, the heuristic
			//    stays IN the block — otherwise a title-less anchor (Q1
			//    collects those now too) would gather the text of the whole page
			//    — including neighboring result blocks — as „snippet".
		const cite = anchor.querySelector("cite");
		const citeText = normText(cite ? cite.textContent : "");
		let node: ElementLike | null = root;
		const maxDepth = block ? 1 : 6;
		for (let depth = 0; depth < maxDepth && node; depth++, node = node.parentElement) {
			let text = normText(node.textContent);
			if (citeText.length > 4) text = text.split(citeText).join(" ");
			text = text.split(title).join(" ");
			text = text
				.split("Diese Seite übersetzen").join(" ")
				.split("Translate this page").join(" ")
				.replace(/\s+·\s+(vor\s+\S+|\d+\s+Kommentare|„Gefällt mir“).*$/i, "")
				.replace(/\s+/g, " ")
				.trim();
			if (text.length <= 40) continue;
			return text.slice(0, 400);
		}
		return "";
	}

	/** A collected entry before the final URL resolution. */
	interface Entry {
		anchor: ElementLike;
		title: string;
			/** Provisional URL (direct/url-q/cite) or null. */
		url: string | null;
		via: ViaKind;
		needsGoto: boolean;
	}

	const entries: Entry[] = [];
	const seenTitles = new Set<string>();

	function pushEntry(anchor: ElementLike, title: string): void {
			// Q1: also collect anchors WITHOUT title (with href only), so the
			// final drop path "title AND snippet empty" can actually see them;
			// without title AND without href nothing usable is there.
		if (title && title.length < 2) return;
		if (!title && !anchor.getAttribute("href")) return;
		if (title) {
			if (seenTitles.has(title)) return;
			seenTitles.add(title);
		}
		const raw = anchor.getAttribute("href") || "";
		const direct = resolveDirectUrl(anchor);
		const needsGoto = isGotoHref(anchor);
		const cite = citeToUrl(anchor);
		entries.push({
			anchor,
			title,
					// goto entries provisionally get the cite breadcrumb; the fetch
					// pass replaces it with the real redirect-target URL.
			url: direct || cite,
					// final resolution path: direct/url-q is fixed; goto entries
					// provisionally carry "cite" (breadcrumb as fallback) or "goto"
					// (nothing); gotoHref is decided node-side (resolveGoto.ts).
			via: direct
				? /^https?:\/\//i.test(raw)
					? "direct"
					: "url-q"
				: needsGoto
					? cite
						? "cite"
						: "goto"
				: "cite",
			needsGoto,
		});
	}

	// ---- Pass 1: current SERP layout (div.yuRUbf per result) ----
	const blocks = document.querySelectorAll("div.yuRUbf");
	for (const block of blocks) {
		const anchor =
			block.querySelector('a[jsname="UWckNb"]') || block.querySelector("a[href]");
		if (!anchor) continue;
		pushEntry(anchor, findTitle(anchor));
	}

	// ---- Pass 2 (fallback): anchor scan, in case no yuRUbf block ----
	if (entries.length === 0) {
		const anchors = Array.from(document.querySelectorAll("a[href]"));
		for (const a of anchors) {
			pushEntry(a, findTitle(a));
		}
	}

	// ---- Diagnostics + final list ----
	// /goto resolution does NOT happen here in the page context anymore
	// (CORS death, see header comment): gotoHref travels back to Node,
	// src/resolveGoto.ts resolves with the profile session cookies.
	const stats: ParseStats = {
		entries: entries.length,
		dropped: 0,
		gotoPending: entries.filter((e) => e.needsGoto).length,
			// Canary: are the structural anchors (yuRUbf/UWckNb) still there at all?
			// Both missing -> selector drift (pass 2 ran via anchor scan only).
		canary:
			document.querySelectorAll("div.yuRUbf").length > 0 ||
			document.querySelectorAll('a[jsname="UWckNb"]').length > 0
				? "ok"
				: "drift",
	};

	const results: RawResult[] = [];
	const seenUrls = new Set<string>();
	for (const e of entries) {
		const snippet = findSnippet(e.anchor, e.title);
		if (!e.url) {
					// Q1 rescue (plan-search-quality): entry without a resolvable
					// URL — previously stats.dropped++ (hard discard). Now discarded
					// only when title AND snippet are empty too; otherwise passed
					// through to the end with url: "" + resolvedVia: "title".
			if (!e.title && !snippet) {
				stats.dropped++;
				continue;
			}
			results.push({
				title: e.title,
				url: "",
				snippet,
				resolvedVia: "title",
							// gotoHref travels along anyway: search.ts resolves it
							// node-side (phase 1/deferred), upgrading the empty URL sotto voce.
				gotoHref: e.needsGoto ? e.anchor.href : undefined,
			});
			continue;
		}
		if (seenUrls.has(e.url)) continue;
		seenUrls.add(e.url);
		results.push({
			title: e.title,
			url: e.url,
			snippet,
			resolvedVia: e.via,
			gotoHref: e.needsGoto ? e.anchor.href : undefined,
		});
	}
	return { results, stats };
}

/**
  * Extracts the Google AI summary (AI Overview / AI-mode answer).
  * Looks for the label in the DOM and walks up to a container with
  * substantial text. The container text is collected across text nodes,
  * skipping nodes inside script/style/noscript/template (otherwise
  * inline JS would end up in the snippet).
  * @returns cleaned summary text, or null if no label was found.
 */
export function extractAiOverviewFromDom(): string | null {
	const LABELS = [
		"Antwort des KI-Modus",
		"Übersicht mit KI",
		"AI Overview",
		"KI-Übersicht",
		"AI-Übersicht",
		"KI-Zusammenfassung",
	];

		/** Does the node sit inside script/style/noscript/template? */
	function inHiddenSubtree(node: TextLike): boolean {
		return !!node.parentElement && !!node.parentElement.closest("script,style,noscript,template");
	}

		/** Visible text of an element (without inline JS/styles). */
	function visibleText(el: ElementLike): string {
		let out = "";
			// whatToShow/filter states as literals: toString() serialization
			// carries no module-scope constants (tsx __name trap, see header).
		const walker = document.createTreeWalker(el, 4 /* SHOW_TEXT */, {
			acceptNode(n: TextLike): number {
				return n.parentElement && n.parentElement.closest("script,style,noscript,template")
					? 2 /* FILTER_REJECT */
					: 1 /* FILTER_ACCEPT */;
			},
		});
		let node: TextLike | null;
		while ((node = walker.nextNode())) out += node.textContent + " ";
		return out.replace(/\s+/g, " ").trim();
	}

	/** Remove the label line, strip markup tags, smooth whitespace. */
	function cleanAiText(text: string): string {
		let cleaned = text;
		for (const label of LABELS) {
			cleaned = cleaned.split(label).join(" ");
		}
			// Remove Google markup around quoted passages.
		cleaned = cleaned.replace(/\s*\[(?:Beginn|Ende) der Markierung\]\s*/g, " ");
		cleaned = cleaned.replace(/\s+/g, " ").trim();
			// After label removal, punctuation can remain
			// ("Antwort des KI-Modus:" -> ": …").
		cleaned = cleaned.replace(/^[,:;•·–—\-\s]+/, "");
		return cleaned.slice(0, 4000);
	}

	// Find labels across all text nodes (excluding script contents).
	const walker = document.createTreeWalker(document.body, 4 /* SHOW_TEXT */);
	let node = walker.nextNode();
	while (node) {
		const text = (node.textContent || "").trim();
		if (
			!inHiddenSubtree(node) &&
			text.length < 200 &&
			LABELS.some((label) => text.includes(label))
		) {
					// Walk up to a container until there is substantial visible text.
			let el: ElementLike | null = node.parentElement;
			while (el && el !== document.body) {
				const containerText = visibleText(el);
				if (containerText.length > 250) {
					return cleanAiText(containerText);
				}
				el = el.parentElement;
			}
		}
		node = walker.nextNode();
	}
	return null;
}

/**
  * Combined extraction (L5): SERP hits AND AI overview in ONE
  * page.evaluate round (a single DOM kernel instead of two).
 *
  * page.evaluate serializes ONLY the given function — module-
  * scope references don't survive the serialization. A hand-written
  * combined body would have to duplicate the logic of both kernels completely.
  * Instead the two kernel source texts are chained here into ONE
  * self-contained asynchronous function: the kernels stay exported
  * individually (aiSearch.ts uses extractAiOverviewFromDom,
  * test/offline.ts + parser tests check both paths); extractSerpFromDom
  * is their composition — in the browser context the sources are
  * embedded together, there are no external references.
 */
// Deliberately new Function (instead of hand-written): chains the two
// kernel source texts into a single, self-contained browser kernel.
// stripNameHelpers (src/domKernel.ts) is a node-side top-level
// call at module-load time — no kernel body references it,
// hence serialization-safe (see header comment + domKernel.ts).
// eslint-disable-next-line @typescript-eslint/no-implied-eval -- Deliberate text chaining of the kernel source texts, rationale: comment above.
const buildSerpExtractor = new Function(
	`return async function extractSerpFromDom() {
		const extractResults = ${stripNameHelpers(extractResultsFromDom.toString())};
		const extractAi = ${stripNameHelpers(extractAiOverviewFromDom.toString())};
		const extracted = extractResults();
		return {
			results: extracted.results,
			stats: extracted.stats,
			aiSummary: extractAi(),
		};
	};`,
) as () => () => Promise<ParsedSerp>;

/**
  * Combined kernel (L5): delivers { results, stats, aiSummary } — runs as
  * a SINGLE page.evaluate in the browser context (search.ts).
 */
export const extractSerpFromDom: () => Promise<ParsedSerp> = buildSerpExtractor();

// Node-side import (top-level, never inside a kernel body): common
// __name scrub, SSOT src/domKernel.ts.
import { stripNameHelpers } from "./domKernel.js";