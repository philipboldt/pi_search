/**
 * Q3-Live-Smoke (plan-search-quality.md): „Bosch News" mit
 * timeRange: "day" → frische Treffer ohne Legacy-Artikel-Dominanz.
 *
 *   npx tsx tools/smoke-q3-freshness.ts [query]
 *
 * Nicht Teil von npm test (braucht echten Browser + Google-Besuch,
 * cacheTtlMs: 0 erzwingt den frischen Lauf). Bewertung: Google trägt
 * tbs=qdr:d auf BEIDEN Navigations-Pfaden; die Frische der Top-Treffer
 * wird hier stichprobenartig über Datums-Hinweise in Titel/Snippet
 * sowie die URL-Domains plausibilisiert.
 */
import { googleSearch } from "../src/search.js";

const query = process.argv[2] ?? "Bosch News";

console.log(`Q3-Smoke: „${query}" mit timeRange: "day" (cacheTtlMs: 0)\n`);
const response = await googleSearch(query, {
	timeRange: "day",
	cacheTtlMs: 0,
	numResults: 10,
	onProgress: (msg) => console.error(`  … ${msg}`),
});

console.log(`Status: ${response.status?.level ?? "ok"}` +
	(response.status?.notes.length ? ` (${response.status.notes.join("; ")})` : ""));
console.log(`Treffer: ${response.results.length}\n`);

/** Datums-Hinweise im Text (Heute/Gestern, Datums Formate, Monatsnamen). */
const DATE_RE =
	/\b(\d{1,2}\.\s?\d{1,2}\.\s?\.?\d{2,4}|heute|gestern|vor\s?\d+\s?(Minuten?|Stunden?|Tagen?))\b/i;

for (const r of response.results) {
	const dateHit = `${r.title} ${r.snippet}`.match(DATE_RE)?.[0];
	console.log(
		`${r.position}. ${r.title}${r.resolvedVia ? ` [${r.resolvedVia}]` : ""}\n` +
		`   ${r.url}\n` +
		`   Snippet: ${r.snippet.slice(0, 120)}${r.snippet.length > 120 ? "…" : ""}` +
		(dateHit ? `\n   Datums-Hinweis: „${dateHit}"` : ""),
	);
}