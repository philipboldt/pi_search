/**
 * Live-Smoke s3 (Bing-Retry): qs=ns-Retry-Pfad gegen Bing (Broker-Path,
 * keine route-Interception). Query „Elon Musk News" (timeRange week) — die
 * s1-Filler-Query. Beleg: qsNsRetry-Status + Top-Titel + Notes.
 *
 *   npx tsx tools/smoke-bing-retry.ts [query] [timeRange]
 *
 * Nicht Teil von npm test (braucht echten Browser). Defaults: „Elon Musk News" week; hardcoded-Filler-Queries aus s1:
 * „Elon Musk Tesla Aktie" / „elon musk spacex fusion" (base = 5/5 filler).
 */
import { newPage, scheduleIdleClose } from "../src/browser.js";
import { runBingSerp } from "../src/bing.js";
import { bingDegradeNotes } from "../src/search.js";
import type { TimeRange } from "../src/types.js";

const query = process.argv[2] ?? "Elon Musk News";
const timeRange = (process.argv[3] ?? "week") as TimeRange;

const page = await newPage();
try {
	const res = await runBingSerp(page, { query, timeRange });
	console.log(`query: „${query}" (${timeRange})`);
	console.log(`qsNsRetry: ${res.qsNsRetry}  canary: ${res.canary}  wallMs: ${res.wallMs}`);
	res.results.slice(0, 5).forEach((r, i) => {
		console.log(`  ${i + 1}. ${r.title}\n     ${r.url}`);
	});
	console.log(`notes: ${JSON.stringify(bingDegradeNotes(query, res, res.qsNsRetry))}`);
	scheduleIdleClose();
} finally {
	process.exit(0);
}