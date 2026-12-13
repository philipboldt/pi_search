/**
 * Rate-Limit mit zufälligem Abstand zwischen zwei Suchen (8–25 Sekunden).
 * Ein starrer 5-S-Intervall ist ein mechanisches Muster; ein Mensch googelt
 * in unregelmäßigen Abständen.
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