/**
 * URL normalization (R6, plan-r6-r8.md): canonical dedupe key across
 * SERP pages (pagination) — shared with the later consensus ranking
 * (R8).
 *
 * Normalization:
 *  - host lowercased, „www." trimmed, scheme dropped
 *    (http/https is irrelevant for dedupe),
 *  - trailing slash on the path removed,
 *  - path + query kept (different query = different target page).
 *
 * `""` (URL-less rescues, resolvedVia: "title") and unparseable URLs
 * return null — they do NOT count toward the dedupe counter and are
 * always kept (pattern like dedupe.ts domainOf()).
 * Browser/playwright-free — unit-testable (test/pagination.test.ts).
 */
export function canonicalUrl(url: string): string | null {
	if (!url) return null;
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		return null;
	}
	const host = parsed.hostname.toLowerCase().replace(/^www\./, "");
	const path = parsed.pathname.replace(/\/+$/, "");
	return `${host}${path}${parsed.search}`;
}