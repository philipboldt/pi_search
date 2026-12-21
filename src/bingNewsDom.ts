/**
 * DOM extraction for the Bing NEWS VERTICAL (bing.com/news/search).
 *
 * Mirror of src/bingDom.ts — same erasable-TS kernel conventions
 * (module doc there + src/domKernel.ts: no imports in kernel bodies,
 * function declarations only — tsx-__name trap, DOM accesses
 * structurally typed, scrubKernel node-side at module load).
 *
 * ---------------------------------------------------------------------------
 * Why a separate vertical (live probes, Dec 2026):
 * ---------------------------------------------------------------------------
 * For news-intent queries the Bing WEB vertical (`bing.com/search`) serves
 * the semi-anonymous profile only topic/overview pages (spiegel/thema/vw …)
 * and NO news module (`.b_nwsAns` = 0 in every time-filter variant). The
 * NEWS vertical `https://www.bing.com/news/search?q=…&count=30&mkt=de-DE&setlang=de`
 * serves real article cards to the same profile.
 *
 * Markup finding (live fixture test-artifacts/bing-news-probe-news-vertical.html,
 * query „IG Metall VW", 36 × `div.news-card.newsitem.cardcommon`):
 *  - Card: <div class="news-card newsitem cardcommon" data-url="https://www.spiegel.de/…"
 *    data-title="Volkswagen: IG Metall ruft zu Warnstreiks auf" data-author="DER SPIEGEL" …>
 *  - Title: data-title attribute (plaintext, HTML entities decoded by the
 *    browser parser); fallback: textContent of the title anchor a.title.
 *  - URL: data-url attribute — PLAINTEXT article URLs, NO ck/a redirect
 *    wrappers like the WEB vertical (no base64url decoding needed here);
 *    fallback: href of a.title.
 *  - Freshness: <span tabindex="0" aria-label="Vor 5 Stunden">5 Std.</span>
 *    inside the card — the aria-label carries the full German relative
 *    time („Vor 5 Stunden"/„Vor einem Tag") or an absolute date
 *    („24.11.2026"); the textContent is the abbreviated form („5 Std.").
 *    Other aria-labels in the card are non-time (the source logo link
 *    „Nachrichten suchen auf …" — an ANCHOR, not a span).
 *  - Source: data-author attribute („DER SPIEGEL").
 *  - Canary: `div.news-card.newsitem` count > 0 → "ok"; 0 (WEB vertical
 *    served instead, challenge shell, layout drift) → "drift".
 *
 * Extraction strategy (kernel `extractBingNewsSerp`):
 *  - collect all div.news-card.newsitem blocks (cap 20 — the news vertical
 *    delivers more cards than the WEB vertical's 10),
 *  - title from data-title (fallback a.title text), url from data-url
 *    (fallback a.title href) — http(s) only, Bing-internal discarded,
 *  - source from data-author, publishedAgo from the first time-like
 *    span[aria-label] (fallback: its textContent),
 *  - URL dedupe, drop empty title+url, diagnostic counters
 *    (entries/canary).
 */

// ---------------------------------------------------------------------------
// Narrow structural DOM form (mirror of bingDom.ts).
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

// ---------------------------------------------------------------------------
// Result types (local mirror of src/types.ts — bingNewsDom.ts stays
// serialization-proof WITHOUT imports; same pattern as bingDom.ts).
// ---------------------------------------------------------------------------

/** A raw Bing news card, as extracted from the DOM. */
interface RawBingNewsResult {
	title: string;
	url: string;
	source: string | null;
	publishedAgo: string | null;
}

/** Diagnostics counters of the Bing news-card extraction. */
interface BingNewsParseStats {
	/** `div.news-card.newsitem` blocks in the DOM (before dedupe/dropping). */
	entries: number;
	/** "ok" = news-card anchor present; "drift" = layout drift / WEB vertical served. */
	canary: "ok" | "drift";
}

/** Raw result of the Bing news extraction: results + diagnostic counters. */
interface RawBingNewsParseResult {
	results: RawBingNewsResult[];
	stats: BingNewsParseStats;
}

/**
 * Extracts article cards from the Bing NEWS vertical DOM
 * (div.news-card.newsitem blocks). Deliberately SYNCHRONOUS (like
 * extractBingSerp): pure DOM read path — the page.evaluate contract stays
 * promise-shaped.
 */
function extractBingNewsSerpImpl(): RawBingNewsParseResult {
	/** Collision-free text smoothing (INSIDE the function: page.evaluate
	 * serializes only this function, no module-scope helpers). */
	function normText(text: string | null | undefined): string {
		return (text || "").replace(/\s+/g, " ").trim();
	}

	/**
	 * Time-like aria-label detection: relative freshness („Vor 5 Stunden",
	 * „Vor einem Tag") or absolute date („24.11.2026"). Source-logo labels
	 * („Nachrichten suchen auf …") and generic ones („Werbung:") stay out.
	 */
	function isTimeLabel(label: string): boolean {
		return /^Vor\s/.test(label) || /^\d{1,2}\.\s*\d{1,2}\.\s*\d{4}$/.test(label);
	}

	/**
	 * Freshness string of a card: the first span[aria-label] whose
	 * aria-label is time-like wins (aria-label carries the full form);
	 * otherwise the textContent of the first span[aria-label] with a short
	 * non-empty text (abbreviated form, e. g. „5 Std."). Null if neither.
	 */
	function readPublishedAgo(card: ElementLike): string | null {
		const spans = card.querySelectorAll("span[aria-label]");
		for (const span of spans) {
			const label = span.getAttribute("aria-label") || "";
			if (isTimeLabel(label)) return normText(label);
		}
		for (const span of spans) {
			const text = normText(span.textContent);
			if (text && text.length <= 20) return text;
		}
		return null;
	}

	/**
	 * Plaintext target URL from a card data-url/href: http(s) only,
	 * Bing-internal links discarded (the NEWS vertical serves plaintext
	 * URLs — no ck/a decoding like the WEB vertical — but Bing-internal
	 * cards, e. g. topic entries, stay defensively filtered out).
	 */
	function resolveCardUrl(rawHref: string | null): string | null {
		const raw = rawHref || "";
		if (!raw) return null;
		let url: URL;
		try {
			url = new URL(raw, "https://www.bing.com/");
		} catch {
			return null;
		}
		if (!/^https?:/i.test(url.href)) return null;
		if (/(^|\.)bing\.com$/i.test(url.hostname)) return null;
		return url.toString();
	}

	const blocks = document.querySelectorAll("div.news-card.newsitem");
	const stats: BingNewsParseStats = {
		entries: blocks.length,
		// Canary: do .news-card blocks appear at all? All missing (WEB
		// vertical served, challenge shell, layout drift) → "drift".
		canary: blocks.length > 0 ? "ok" : "drift",
	};

	const results: RawBingNewsResult[] = [];
	const seenUrls = new Set<string>();
	for (const block of blocks) {
		// Cap: the news vertical delivers more cards than needed —
		// the first 20 are enough (literal, no module-scope constant:
		// tsx-__name trap, module doc above).
		if (results.length >= 20) break;
		const titleAnchor = block.querySelector("a.title");
		const anchorHref = titleAnchor ? titleAnchor.getAttribute("href") : null;
		const url = resolveCardUrl(
			block.getAttribute("data-url") || anchorHref,
		);
		const title =
			normText(block.getAttribute("data-title")) ||
			normText(titleAnchor ? titleAnchor.textContent : "");
		// Drop empty title AND url (a card without either is unusable).
		if (!title && !url) continue;
		if (!url) continue;
		if (seenUrls.has(url)) continue;
		seenUrls.add(url);
		results.push({
			title,
			url,
			source: normText(block.getAttribute("data-author")) || null,
			publishedAgo: readPublishedAgo(block),
		});
	}
	return { results, stats };
}

// ---------------------------------------------------------------------------
// Export: scrubbed, typed kernel (pattern from src/bingDom.ts) —
// tsx-__name scrub + new-Function rebuild, so the export can go
// directly to page.evaluate() (self-contained browser source text).
// ---------------------------------------------------------------------------

// Node-side import (top-level, never in the kernel body): shared
// __name scrub, SSOT src/domKernel.ts.
import { scrubKernel } from "./domKernel.js";
import type { BingNewsParseResult } from "./types.js";

/**
 * Bing NEWS-vertical extraction kernel: { results, stats } from one
 * page.evaluate round trip (news runner, s2). Eagerly built + cleaned
 * (see module doc: __name trap, scrubKernel from domKernel.ts).
 */
export const extractBingNewsSerp: () => Promise<BingNewsParseResult> =
	scrubKernel<() => Promise<BingNewsParseResult>>(extractBingNewsSerpImpl.toString());