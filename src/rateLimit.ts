/**
 * Rate-Limit mit zufälligem Abstand zwischen zwei Suchen (8–25 Sekunden).
 * Ein starrer 5-S-Intervall ist ein mechanisches Muster; ein Mensch googelt
 * in unregelmäßigen Abständen.
 *
 * Seit S3 nur noch bei COLD-START aufgerufen (Broker-Spawn oder Local-
 * Launch-Fallback, gesteuert via brokerWasCold() in state.ts — Re-Export
 * über browser.ts). Seit L9
 * zusätzlich am Profil-Gate (profileHasHistory() in browser.ts): der
 * Throttle greift nur bei Cold-Start UND Frischprofil (keine der
 * Historie-Cookies NID/ENID/SOCS/AEC im Profil) – ein Cold-Broker im
 * selben persistenten Profil mit Historie läuft ohne Throttle.
 * Warme Broker-Suchen laufen ohne Throttle – der Parallel-Runner (S7)
 * ersetzt das Limit dort durch einen ~1,5-s-Stagger.
 */
const MIN_INTERVAL_MS = 8_000;
const MAX_INTERVAL_MS = 25_000;

let lastSearchAt = 0;

export async function throttleSearch(): Promise<void> {
	const now = Date.now();
	const interval = MIN_INTERVAL_MS + Math.floor(Math.random() * (MAX_INTERVAL_MS - MIN_INTERVAL_MS));
	const waitMs = lastSearchAt + interval - now;
	if (waitMs > 0) {
		await new Promise((resolve) => setTimeout(resolve, waitMs));
	}
	lastSearchAt = Date.now();
}