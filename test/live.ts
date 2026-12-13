/**
 * Live-Smoke-Test: echte Suche gegen google.com (oeffnet sichtbaren Chrome).
 * Nicht Teil von `npm test` – bewusst manuell gestartet: npm run test:live
 */
import { googleSearch, registerShutdownHooks } from "../src/search.js";

registerShutdownHooks();

const query = process.argv[2] ?? "Playwright Browser Automation";

try {
	const response = await googleSearch(query, { numResults: 10 });
	console.log(JSON.stringify(response, null, 2));
	if (!response.aiSummary) {
		console.error("\nHINWEIS: Keine KI-Zusammenfassung gefunden.");
	}
	process.exit(0);
} catch (err) {
	console.error("Fehler:", err instanceof Error ? err.message : err);
	process.exit(1);
}
