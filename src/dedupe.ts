/**
 * Domain dedupe (Q1, plan-search-quality.md): monoculture brake on the
 * result list — at most MAX_PER_DOMAIN results per domain.
 *
 * Place of application: the MAPPING in src/search.ts (assembleResults),
 * not the browser kernel. Rationale:
 *  - the final domain is only known after goto phase 1 (resolveGoto.ts)
 *    — parserDom.ts delivers for /goto results sometimes only the
 *    cite breadcrumb or nothing at all (url: "");
 *  - node-side there are no kernel restrictions (no imports,
 *    serialization safety) → pure, browser-free module, directly
 *    unit-testable;
 *  - the dedupe runs BEFORE the numResults slice: duplicates don't
 *    push out slots, the overflowing rest slides to the back (order of
 *    the best results stays stable).
 */

/** Max results per domain in the result list (best = first). */
export const MAX_PER_DOMAIN = 2;

/**
 * Registrable domain of a URL (lowercased, "www." trimmed).
 * Empty URLs (URL-less rescues, resolvedVia: "title") and unparseable
 * URLs return null — they do NOT count toward the domain counter and
 * are always kept.
 */
export function domainOf(url: string): string | null {
	if (!url) return null;
	try {
		const host = new URL(url).hostname.toLowerCase();
		return host.startsWith("www.") ? host.slice(4) : host;
	} catch {
		return null;
	}
}

/**
 * Domain dedupe with stable order: the first MAX_PER_DOMAIN results
 * per domain stay in their original position (best = first); further
 * results of the same domain slide BEHIND the primary list (overflow)
 * instead of being pushed to the front. Results without a domain
 * (url: "") always stay in the primary list.
 *
 * @param results     List with at least a `url` field (structural).
 * @param maxPerDomain Cap per domain (default: MAX_PER_DOMAIN).
 */
export function applyDomainDedupe<T extends { url: string }>(
	results: T[],
	maxPerDomain: number = MAX_PER_DOMAIN,
): T[] {
	const counts = new Map<string, number>();
	const primary: T[] = [];
	const overflow: T[] = [];
	for (const r of results) {
		const domain = domainOf(r.url);
		if (domain === null) {
			primary.push(r);
			continue;
		}
		const seen = counts.get(domain) ?? 0;
		if (seen < maxPerDomain) {
			counts.set(domain, seen + 1);
			primary.push(r);
		} else {
			overflow.push(r);
		}
	}
	return [...primary, ...overflow];
}