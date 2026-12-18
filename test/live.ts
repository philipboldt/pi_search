/**
 * Live-Smoke-Test: echte Suche gegen google.com (oeffnet sichtbaren Chrome).
 * Nicht Teil von `npm test` – bewusst manuell gestartet: npm run test:live
 *
 * Report (S8): Wall-Time der Suche („Suchdauer: X,X s") + Deferred-Info
 * (wie viele /goto-Tokens deferred waren und davon nachträglich aufgelöst).
 */
import { googleSearch } from "../src/search.js";
import {
	registerShutdownHooks,
	waitForDeferredResolutions,
	getDeferredStats,
} from "../src/lifecycle.js";

registerShutdownHooks();

const query = process.argv[2] ?? "Playwright Browser Automation";

/** ms → „X,X s" (deutsch mit Komma als Dezimaltrenner). */
function formatDuration(ms: number): string {
	return `${(ms / 1000).toFixed(1).replace(".", ",")} s`;
}

try {
	// Deferred-Zähler snapshoten, damit der Report auch nach mehrfachen
	// Läufen dieselben (diese Suche bezogenen) Differenzen liefert.
	const statsBefore = getDeferredStats();

	const startedAt = Date.now();
	const response = await googleSearch(query, { numResults: 10 });
	const wallMs = Date.now() - startedAt;

	console.log(JSON.stringify(response, null, 2));

	// Deferred-Info (S8): erst alle Hintergrund-Jobs abwarten, dann die
	// Differenz der Registry-Zähler melden.
	await waitForDeferredResolutions();
	const statsAfter = getDeferredStats();
	const deferred = statsAfter.deferred - statsBefore.deferred;
	const resolvedDeferred = statsAfter.resolved - statsBefore.resolved;
	if (deferred > 0) {
		console.log(
			`\nDeferred: ${deferred} /goto-Token deferred, davon ${resolvedDeferred} nachträglich aufgelöst.`,
		);
	} else {
		console.log("\nDeferred: keine /goto-Token deferred (alle in Phase 1 aufgelöst).");
	}
	console.log(`Suchdauer: ${formatDuration(wallMs)}`);

	// Phasen-Breakdown (L1-Profiling): nur ausgeben, wenn die Suche
	// Timings mitgeliefert hat (cacheTtlMs-Default-Läufe: ja; alte Cache-
	// Snapshots: nein → dann schweigt dieser Block).
	if (response.phaseTimings && response.phaseTimings.length > 0) {
		console.log(
			`Phasen: ${response.phaseTimings
				.map((p) => `${p.name} ${formatDuration(p.ms)}`)
				.join(", ")}`,
		);
	}

	if (!response.aiSummary) {
		console.error("\nHINWEIS: Keine KI-Zusammenfassung gefunden.");
	}
	// Canary-Screening: Selector-Drift sofort visible machen, nicht erst
	// wenn die Bundesliga-Validierung Tage später ausrastet.
	const canaryNote = response.status?.notes.find((n) => n.startsWith("Selector-Drift"));
	if (canaryNote) {
		console.error(`\n⚠ CANARY: ${canaryNote}`);
	}
	process.exit(0);
} catch (err) {
	console.error("Fehler:", err instanceof Error ? err.message : err);
	process.exit(1);
}