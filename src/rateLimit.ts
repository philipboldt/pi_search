/**
 * Einfaches Rate-Limit: minimale Wartezeit zwischen zwei Suchen,
 * damit nicht im Minutentakt angefragt wird.
 */
const MIN_INTERVAL_MS = 5_000;

let lastSearchAt = 0;

export async function throttleSearch(): Promise<void> {
	const now = Date.now();
	const waitMs = lastSearchAt + MIN_INTERVAL_MS - now;
	if (waitMs > 0) {
		await new Promise((resolve) => setTimeout(resolve, waitMs));
	}
	lastSearchAt = Date.now();
}
