/**
 * Domain-Dedupe (Q1, plan-search-quality.md): Monokultur-Bremsung der
 * Ergebnisliste — pro Domain maximal MAX_PER_DOMAIN Treffer.
 *
 * Ort der Anwendung: das MAPPING in src/search.ts (assembleResults),
 * nicht der Browser-Kernel. Begründung:
 *  - die finale Domain ist erst nach der Goto-Phase 1 (resolveGoto.ts)
 *    bekannt — parserDom.ts liefert für /goto-Treffer teils nur die
 *    cite-Brotkrume oder gar nichts (url: "");
 *  - node-seitig gibt es die Kernel-Einschränkungen (keine Imports,
 *    Serialisierungsfestigkeit) nicht → reines, browserfreies Modul,
 *    direkt unit-testbar;
 *  - der Dedupe läuft VOR dem numResults-Slice: Duplicates verdrängen
 *    keine Slots, die overflowing Rest rutscht nach hinten (Reihenfolge
 *    der besten Treffer bleibt stabil).
 */

/** Maximale Treffer pro Domain in der Ergebnisliste (bester = erster). */
export const MAX_PER_DOMAIN = 2;

/**
 * Registrable Domain einer URL (kleingeschrieben, "www." abgeschnitten).
 * Leere URLs (URL-lose Rettungen, resolvedVia: "title") und
 * nicht parsebare URLs liefern null — sie zählen NICHT in den
 * Domain-Counter und bleiben immer erhalten.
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
 * Domain-Dedupe mit stabiler Reihenfolge: die ersten MAX_PER_DOMAIN
 * Treffer pro Domain bleiben in ihrer Originalposition (bester = erster);
 * weitere Treffer derselben Domain rutschen HINTER die Primärliste
 * (overflow), statt nach vorn verdrängt zu werden. Treffer ohne
 * Domain (url: "") bleiben immer in der Primärliste.
 *
 * @param results     Liste mit mindestens `url`-Feld (strukturell).
 * @param maxPerDomain Cap pro Domain (Standard: MAX_PER_DOMAIN).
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