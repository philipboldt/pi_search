/**
 * H3-Mischbetrieb-Probe (wegwerfbar): eine Einzel-Suche am Broker, der über
 * GOOGLESEARCH_CDP_PORT ausgewählt wird (9333 = headed-Hauptbroker,
 * 9334 = headless-Zweitbroker). Misst Wall-Time + Status, damit der
 * Mischbetrieb (kein Fenster, geteilte Host-Ressourcen) gegen den
 * Einzelbetrieb verglichen werden kann.
 *
 *   GOOGLESEARCH_CDP_PORT=9334 npx tsx test-artifacts/h3-mixed-search.ts "Query"
 */
import { googleSearch, registerShutdownHooks } from "../src/search.js";

registerShutdownHooks();

const query = process.argv[2];
if (!query) {
	console.error("Usage: h3-mixed-search.ts <query>");
	process.exit(2);
}
const port = process.env.GOOGLESEARCH_CDP_PORT ?? "(default)";
const mode = port === "9334" ? "headless" : "headed";

const t0 = Date.now();
const res = await googleSearch(query, { cacheTtlMs: 0, numResults: 3 });
const wall = Date.now() - t0;
console.log(
	`[mixed ${mode} port ${port}] «${query}» ${res.results.length} Treffer, ` +
		`Wall ${(wall / 1000).toFixed(1)} s, Status ${res.status?.level ?? "ok"}` +
		(res.status?.notes?.length ? ` (${res.status.notes.join("; ")})` : ""),
);
process.exit(0);