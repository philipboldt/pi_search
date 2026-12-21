/**
 * Rate limit with a random gap between two searches (8–25 seconds).
 * A rigid 5-s interval is a mechanical pattern; a human googles at
 * irregular intervals.
 *
 * Since S3 only called on COLD-START (broker spawn or local-launch
 * fallback, controlled via brokerWasCold() in state.ts — re-exported
 * via browser.ts). Since L9 also at the profile gate
 * (profileHasHistory() in browser.ts): the throttle only kicks in on
 * cold start AND fresh profile (none of the history cookies
 * NID/ENID/SOCS/AEC in the profile) – a cold broker in the same
 * persistent profile with history runs without throttle. Warm broker
 * searches run without throttle – the parallel runner (S7) replaces
 * the limit there with a ~1.5-s stagger.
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