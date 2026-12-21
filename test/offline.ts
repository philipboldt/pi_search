/**
 * Offline parser test against stored SERP snapshots (.cache/google/).
 * No Google visit, no visible browser – headless setContent.
 *
 *   npm run test:offline              # newest snapshot (all queries)
 *   npx tsx test/offline.ts "query"   # snapshot of a specific query
 */
import { chromium } from "playwright";
import * as fs from "node:fs/promises";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { latestSnapshotHtml } from "../src/persist.js";
import { extractSerpFromDom } from "../src/parser.js";

const query = process.argv[2];
let snapshot = await latestSnapshotHtml(query);
if (!snapshot) {
	// Fresh checkout (CI): no .cache snapshots — fall back to the
	// committed live-SERP fixture so the offline lane stays runnable.
	// ESM-safe (no __dirname under top-level await in ESM).
	const fixture = fileURLToPath(new URL("fixtures/google-live-serp.html", import.meta.url));
	if (existsSync(fixture)) snapshot = fixture;
}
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

	// Combined extraction (L5): results + AI overview in a single evaluate
	// (identical coverage to the live path in src/search.ts).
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