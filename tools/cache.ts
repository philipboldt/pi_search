/**
 * Cache-CLI: Status und Zurücksetzen des Google-Such-Caches.
 *
 *   npm run cache:list            – alle gecachten Queries anzeigen
 *   npm run cache:clear           – Cache komplett löschen (LRU füllt neu auf)
 *
 * Der Cache liegt unter .cache/google/ (max. 100 Queries, LRU).
 */
import { cacheStats, clearCache } from "../src/persist.js";

const cmd = process.argv[2] ?? "list";

if (cmd === "clear") {
	const removed = await clearCache();
	console.log(`Cache zurückgesetzt: ${removed} Query-Slugs gelöscht (.cache/google).`);
} else if (cmd === "list") {
	const stats = await cacheStats();
	if (stats.length === 0) {
		console.log("Cache ist leer (0 Queries).");
		process.exit(0);
	}
	console.log(`${stats.length} gecachte Queries (max. 100, LRU):\n`);
	for (const s of stats) {
		const age =
			s.maxAgeMs === null
				? "kein JSON"
				: s.maxAgeMs < 60_000
					? `${Math.round(s.maxAgeMs / 1000)} s alt`
					: s.maxAgeMs < 3_600_000
						? `${Math.round(s.maxAgeMs / 60_000)} min alt`
						: `${(s.maxAgeMs / 3_600_000).toFixed(1)} h alt`;
		console.log(`  ${s.slug.padEnd(45)} ${String(s.snapshots).padStart(2)} Snapshots  ${age}`);
	}
} else {
	console.log("Verwendung: tsx tools/cache.ts [list|clear]");
	process.exit(1);
}