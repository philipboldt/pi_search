/**
 * Deferred-Job-Registry (S6/S8, aus search.ts herausgezogen): alle
 * laufenden Hintergrund-Jobs (resolveDeferred + Snapshot-Upgrade).
 * Runner awaiten waitForDeferredResolutions() am Ende (S7). Best-effort:
 * der Job stirbt mit dem Prozess (die setTimeout-Timer der Runden-Logik
 * halten den Event-Loop zwar offen, aber beforeExit/SIGINT dürfen nicht
 * endlos warten — einprocess-Exit verwirft offene Upgrades).
 *
 * Re-Export in search.ts (export { waitForDeferredResolutions,
 * getDeferredStats } from "./deferred.js") hält die bestehenden Importe
 * von test/live.ts, tools/* und der Extension kompatibel.
 */
import { searchLog } from "./log.js";
import { upgradeSnapshot } from "./persist.js";
import {
	resolveDeferred,
	ABORTED_HELD_FALLBACK_MS,
	type PendingGoto,
} from "./resolveGoto.js";

const deferredJobs = new Set<Promise<void>>();

/** Job in der Registry sammeln und bei Abschluss wieder entfernen. */
function registerDeferredJob(job: Promise<void>): void {
	deferredJobs.add(job);
	void job.finally(() => deferredJobs.delete(job));
}

/**
 * Wartet (best-effort) auf alle laufenden Deferred-Jobs. Der Runner
 * (tools/validate-bundesliga.ts, test/live.ts) awaitet das am Ende, damit
 * Cache-Upgrades abgeschlossen sind, bevor der Prozess endet.
 */
export async function waitForDeferredResolutions(): Promise<void> {
	await Promise.allSettled([...deferredJobs]);
}

/**
 * Deferred-Statistik (S8): Zähler zur Registry — wie viele /goto-Tokens
 * deferred wurden und wie viele davon der Hintergrund-Job nachträglich
 * aufgelöst hat. Kumulativ über den Prozess; Runner snapshoten davor/
 * danach und rechnen die Differenz (funktioniert auch bei parallelen
 * Suchen, wo ein Reset die Zähler gegenseitig löschen würde).
 */
const deferredStats = { deferred: 0, resolved: 0 };

/** Deferred-Zahlen für Runner/Smoke-Test (Kopie der kumulativen Zähler). */
export function getDeferredStats(): { deferred: number; resolved: number } {
	return { ...deferredStats };
}

/**
 * Fallback-Pending-Liste (L4): /goto-Tokens, deren Phase-1-Frage gar
 * nicht erst gestellt wurde, weil das Deadline-Budget vor der Goto-
 * Phase schon weg war. Frische Tokens werden typischerweise 42–87 s
 * gehalten (Diagnose 10) — ABORTED_HELD_FALLBACK_MS ist der mittlere
 * Wert; die Runden-Logik von resolveDeferred() fragt nach und
 * korrigiert via deklariertem Delay. Abgebrochene Tokens zählen als
 * pending, nie als „nicht auflösbar".
 */
export function abortedGotoPending(hrefs: string[]): PendingGoto[] {
	return [...new Set(hrefs)].map((href) => ({
		href,
		dueAt: Date.now() + ABORTED_HELD_FALLBACK_MS,
	}));
}

/**
 * Startet einen Hintergrund-Job pro Pending-Set: resolveDeferred() läuft
 * die Runden-Logik (Reife/Slack/Mop-Up, Budget 400 s) non-blocking ab;
 * jeder Erfolg wandert per onResolved in die resolutions-Map. Läuft der
 * Job durch (oder wirft er), wird upgradeSnapshot(jsonPath, resolutions)
 * aufgerufen — der Cache-JSON bekommt die Deep-Links für nächste
 * Cache-Hits (loadCachedResponse liefert dann goto-URLs zurück).
 *
 * `initial` = die Phase-1-Auflösungen: upgradeSnapshot() zählt die
 * „nicht auflösbar"-Notes über ALLE gotoHrefs im Snapshot-JSON — ohne
 * Phase-1-Map würden schon in Phase 1 gelöste Treffer fälschlich als
 * offen mitgezählt. Die Map wird hier nur gelesen/ergänzt (eigene Kopie).
 *
 * Darf die Suche NIEMALS kippen: jeder Fehler wird nur geloggt.
 * Das Signal der Suche wird durchgereicht (Esc/Stagger-Abbruch killt
 * den Job mit — dokumentierte Best-effort-Semantik).
 */
export function startDeferredResolution(
	pending: PendingGoto[],
	snapshot: { htmlPath: string; jsonPath: string } | null,
	initial: Map<string, string>,
	signal?: AbortSignal,
): void {
	const resolutions = new Map(initial);
	// Statistik (S8): Tokens zählen, sobald der Job anläuft; resolved zählt
	// jeden Erfolg der Runden-Logik live mit.
	deferredStats.deferred += pending.length;
	const job = (async () => {
		try {
			await resolveDeferred(pending, {
				onResolved: (href, link) => {
					resolutions.set(href, link);
					deferredStats.resolved += 1;
				},
				// exactOptionalPropertyTypes: kein explizites undefined.
				...(signal !== undefined ? { signal } : {}),
			});
			if (resolutions.size > 0 && snapshot) {
				const upgraded = await upgradeSnapshot(snapshot.jsonPath, resolutions);
				searchLog(
					`[goto] deferred upgrade: ${upgraded?.upgraded ?? "?"} Result(s) im Cache-JSON nachgerüstet`,
				);
			}
		} catch (err) {
			searchLog(
				`[goto] deferred job fehlgeschlagen: ${err instanceof Error ? err.message : String(err)}`,
			);
		}
	})();
	registerDeferredJob(job);
}