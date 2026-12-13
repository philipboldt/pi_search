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
 * Warum MEHRERE Versuche mit Backoff?
 *  Frisch ergangene CAES-Tokens antworten zunächst (cookies hin oder her)
 *  mit dem 200-Interstitial; nach kurzer Zeitspanne (Sekunden) liefert
 *  derselbe Token den 302 (empirisch 2026-12-13: sofort 25× 200, Minuten
 *  später 4× 302). Deshalb: bis zu 3 Versuche mit 2,5 s / 5 s Wartezeit,
 *  solange /goto weiter auf google.com stehen bleibt.
 *
 * Dedupe: identische CAES-Tokens (kommen mehrfach auf einer SERP vor)
 * werden nur einmal aufgelöst.
 */

const MAX_PARALLEL = 4;
const TIMEOUT_MS = 8_000;
const ATTEMPTS = 3;
/** Wartezeiten vor Versuch 2 / 3 (Interstitial-Abklingzeit). */
const RETRY_DELAYS_MS = [2_500, 5_000];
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

/** Einzelnen /goto-Redirect auflösen (bis ATTEMPTS Versuche mit Backoff). */
async function resolveOne(href: string, cookie: string): Promise<string | null> {
	for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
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
			if (!/^https?:/i.test(finalUrl.protocol)) continue;
			// Noch auf google.com? -> Interstitial (200) oder Weiterleitung
			// ohne Ziel: Token evtl. noch nicht verifiziert -> kurz warten.
			if (/google\./i.test(finalUrl.hostname)) {
				if (attempt < ATTEMPTS - 1) {
					await new Promise((r) => setTimeout(r, RETRY_DELAYS_MS[attempt]));
				}
				continue;
			}
			return finalUrl.toString();
		} catch {
			if (attempt === 0) await new Promise((r) => setTimeout(r, 800));
		}
	}
	return null;
}

/**
 * Alle /goto-hrefs parallel auflösen (max. 4 gleichzeitig, dedupliziert).
 * @returns Map href -> finale Ziel-URL (nur erfolgreiche Einträge).
 */
export async function resolveGotoTargets(hrefs: string[]): Promise<Map<string, string>> {
	const unique = [...new Set(hrefs)];
	if (unique.length === 0) return new Map();
	const cookie = await googleCookieHeader();
	const resolved = new Map<string, string>();

	let next = 0;
	async function worker(): Promise<void> {
		while (next < unique.length) {
			const href = unique[next++];
			const target = await resolveOne(href, cookie);
			if (target) resolved.set(href, target);
		}
	}
	await Promise.all(
		Array.from({ length: Math.min(MAX_PARALLEL, unique.length) }, worker),
	);
	return resolved;
}