/**
 * Q3 live smoke (plan-search-quality.md): „Bosch News" with
 * timeRange: "day" → fresh results without legacy-article dominance.
 *
 *   npx tsx tools/smoke-q3-freshness.ts [query]
 *
 * Not part of npm test (needs a real browser + Google visit,
 * cacheTtlMs: 0 forces the fresh run). Assessment: Google carries
 * tbs=qdr:d on BOTH navigation paths; the freshness of the top results
 * is sanity-checked here spotwise via date hints in title/snippet
 * as well as the URL domains.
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

/** Date hints in the text (today/yesterday, date formats, month names). */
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