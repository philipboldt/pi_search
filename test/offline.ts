/**
 * Offline-Parser-Test gegen gespeicherte SERP-Snapshots (.cache/google/).
 * Kein Google-Besuch, kein sichtbarer Browser – headless setContent.
 *
 *   npm run test:offline              # neuester Snapshot (alle Queries)
 *   npx tsx test/offline.ts "query"   #Snapshot einer bestimmten Query
 */
import { chromium } from "playwright";
import * as fs from "node:fs/promises";
import { latestSnapshotHtml } from "../src/persist.js";
import { extractSerpFromDom } from "../src/parser.js";

const query = process.argv[2];
const snapshot = await latestSnapshotHtml(query);
if (!snapshot) {
	console.error("Kein Snapshot gefunden. Erst einmal `npm run test:live` ausführen.");
	process.exit(1);
}

console.log(`Snapshot: ${snapshot}\n`);
const html = await fs.readFile(snapshot, "utf8");

const browser = await chromium.launch({ headless: true });
try {
	const page = await browser.newPage();
	await page.setContent(html);

	// Kombi-Extraktion (L5): Treffer + AI-Overview in einem evaluate
	// (deckungsgleich zum Live-Pfad in src/search.ts).
	const { results, stats, aiSummary } = await page.evaluate(extractSerpFromDom);

	console.log(`Treffer: ${results.length}`);
	console.log(
		`Diagnose: entries=${stats.entries} dropped=${stats.dropped} ` +
			`gotoPending=${stats.gotoPending} canary=${stats.canary}` +
			(stats.gotoPending > 0 ? " (werden node-seitig via resolveGoto.ts aufgelöst)" : ""),
	);
	for (const [i, r] of results.slice(0, 10).entries()) {
		console.log(
			`  ${i + 1}. ${r.title} [${r.resolvedVia}]\n     ${r.url}\n     ${(r.snippet || "").slice(0, 100)}…`,
		);
	}
	console.log(`\nAI Overview: ${aiSummary ? aiSummary.slice(0, 300) + "…" : "(keine)"}`);
} finally {
	await browser.close();
}