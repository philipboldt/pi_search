import { getBrowserContext } from "./browser.js";

/**
 * Node-seitige Auflösung von google.com/goto?url=CAES…-Redirects.
 *
 * Warum NICHT im Page-Kontext (page.evaluate + fetch)?
 *  Der /goto-Redirect endet auf einer FREMDEN Domain ohne CORS-Header ->
 *  der In-Page-Fetch stirbt an "TypeError: Failed to fetch", obwohl der
 *  302-Kettenschritt klappt (diagnostiziert 2026-12-13).
 *  Node-fetch kennt kein CORS und liefert res.url = finales Ziel.
 *
 * Warum MIT Browser-Cookies?
 *  Ohne Session-Cookie antwortet /goto mit 200 + Interstitial-HTML
 *  ("Verifying your request"-Spinner) statt 302. Mit den Cookies des
 *  persistenten Chrome-Profils kommt der saubere Redirect durch.
 *
 * Zwei Phasen (diagnostiziert 2026-12-13, Diagnose 7):
 *  Phase 1 — sofortiger Node-fetch (4 parallel, 1 Versuch): reife Tokens
 *    antworten in <2 s mit 302.
 *  Phase 2 — verzögerter Re-Fetch für die Strandighter: frische CAES-Tokens
 *    „reifen" erst ~60 s nach Ausstellung — vorher antworten sie (Cookie hin
 *    oder her, Browser-Navigation hin oder her) auf jeden Fall mit dem
 *    200-Interstitial. Messwerte: t+0 s -> Interstitial, t+60 s -> 302.
 *    Deshalb: ab t+30 s alle 10 s pollen, Stopp bei Erfolg oder t+90 s
 *    (Reifezeit-Spanne im Feld: 60 s bis ~15 min; der Rest fällt in
 *    search.ts auf den cite-Brotkrumen-Fallback zurück).
 *
 * Abbruch: optionaler AbortSignal (Pi-Tool-Esc) — die Poll-Wartezeiten
 * sind signalbar, ein Abbruch liefert die bisher aufgelösten Tokens.
 *
 * Dedupe: identische CAES-Tokens (kommen mehrfach auf einer SERP vor)
 * werden nur einmal aufgelöst.
 */

const MAX_PARALLEL = 4;
const TIMEOUT_MS = 8_000;
/** Erster Re-Fetch-Versuch: so viele ms nach Phase-1-Start. */
const PHASE2_FIRST_DELAY_MS = 30_000;
/** Abstand zweier Re-Fetch-Runden. */
const PHASE2_RETRY_INTERVAL_MS = 10_000;
/** Spätester Stopp: so viele ms nach Phase-1-Start. */
const PHASE2_DEADLINE_MS = 90_000;
const USER_AGENT =
	"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

/** Cookie-Header der laufenden Browser-Session (google.com-Domain). */
async function googleCookieHeader(): Promise<string> {
	try {
		const context = await getBrowserContext();
		const cookies = await context.cookies("https://www.google.com");
		return cookies.map((c) => `${c.name}=${c.value}`).join("; ");
	} catch {
		return ""; // Browser noch nicht da -> ohne Cookies versuchen
	}
}

/** Node-fetch (kennt kein CORS, res.url = finales Ziel). */
async function fetchResolve(href: string, cookie: string): Promise<string | null> {
	try {
		const res = await fetch(href, {
			redirect: "follow",
			signal: AbortSignal.timeout(TIMEOUT_MS),
			headers: {
				...(cookie ? { cookie } : {}),
				"user-agent": USER_AGENT,
			},
		});
		const finalUrl = new URL(res.url);
		if (!/^https?:/i.test(finalUrl.protocol)) return null;
		// Noch auf google.com? -> Interstitial/Weiterleitung ohne Ziel.
		if (/google\./i.test(finalUrl.hostname)) return null;
		return finalUrl.toString();
	} catch {
		return null;
	}
}

/** map mit begrenzter Parallelität. */
async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
	const out = new Array<R>(items.length);
	let next = 0;
	async function worker(): Promise<void> {
		while (next < items.length) {
			const i = next++;
			out[i] = await fn(items[i]);
		}
	}
	await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
	return out;
}

/** Signal-fähiger Sleep: löst früh ab (abgebrochen) statt der vollen Dauer. */
function sleep(ms: number, signal?: AbortSignal): Promise<"done" | "aborted"> {
	if (signal?.aborted) return Promise.resolve("aborted");
	return new Promise((resolve) => {
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve("done");
		}, ms);
		function onAbort(): void {
			clearTimeout(timer);
			resolve("aborted");
		}
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

/** Ein Re-Fetch-Round über alle offenen Tokens (frische Cookies inklusive). */
async function reFetchRound(
	pending: string[],
	resolved: Map<string, string>,
	cookie: string,
): Promise<string[]> {
	const freshCookie = cookie || (await googleCookieHeader());
	const results = await mapLimit(pending, MAX_PARALLEL, (href) => fetchResolve(href, freshCookie));
	const stillPending: string[] = [];
	pending.forEach((href, i) => {
		if (results[i]) resolved.set(href, results[i] as string);
		else stillPending.push(href);
	});
	return stillPending;
}

/**
 * Alle /goto-hrefs auflösen (Dedupe, max. 4 parallel).
 * Phase 1: sofortiger Node-fetch. Phase 2: verzögerter Re-Fetch-Poll für
 * die Tokens, deren CAES-Blob noch nicht „reif" ist (interne Google-
 * Verifizierung, ~60 s Reifezeit).
 * @returns Map href -> finale Ziel-URL (nur erfolgreiche Einträge;
 *          der Rest fällt in search.ts auf den cite-Fallback zurück).
 */
export async function resolveGotoTargets(
	hrefs: string[],
	signal?: AbortSignal,
): Promise<Map<string, string>> {
	const unique = [...new Set(hrefs)];
	if (unique.length === 0) return new Map();

	const cookie = await googleCookieHeader();
	const resolved = new Map<string, string>();

	// Phase 1: günstiger Node-fetch-Durchlauf (fängt reife Tokens in <2 s).
	const first = await mapLimit(unique, MAX_PARALLEL, (href) => fetchResolve(href, cookie));
	let pending: string[] = [];
	unique.forEach((href, i) => {
		if (first[i]) resolved.set(href, first[i] as string);
		else pending.push(href);
	});
	if (pending.length === 0) return resolved;

	// Phase 2: Token-Reifezeit abwarten. Ab t+30 s in 10-s-Runden re-fetchen,
	// Stopp, sobald alles aufgelöst ist oder die Deadline greift.
	const startedAt = Date.now();
	let delay = PHASE2_FIRST_DELAY_MS;
	while (pending.length > 0 && Date.now() - startedAt < PHASE2_DEADLINE_MS) {
		const outcome = await sleep(delay, signal);
		if (outcome === "aborted") return resolved;
		delay = PHASE2_RETRY_INTERVAL_MS;
		const deadlineLeft = PHASE2_DEADLINE_MS - (Date.now() - startedAt);
		if (deadlineLeft <= 0) break;
		pending = await reFetchRound(pending, resolved, cookie);
	}

	return resolved;
}