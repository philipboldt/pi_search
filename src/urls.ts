/**
 * URL-Normalisierung (R6, plan-r6-r8.md): kanonischer Dedupe-Schlüssel
 * über SERP-Seiten hinweg (Pagination) — geteilt mit dem späteren
 * Consensus-Ranking (R8).
 *
 * Normalisierung:
 *  - Host klein, „www." abgeschnitten, Schema weggelassen
 *    (http/https ist für Dedupe irrelevant),
 *  - Trailing-Slash am Pfad weg,
 *  - Pfad + Query bleiben erhalten (unterschiedliche Query =
 *    unterschiedliche Zielseite).
 *
 * `""` (URL-lose Rettungen, resolvedVia: "title") und nicht parsebare
 * URLs liefern null — sie zählen NICHT in den Dedupe-Counter und
 * bleiben immer erhalten (Muster wie dedupe.ts domainOf()).
 * Browser-/playwright-frei — unit-testbar (test/pagination.test.ts).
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