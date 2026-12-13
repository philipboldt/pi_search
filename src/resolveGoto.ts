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
 * Zwei Phasen (diagnostiziert 2026-12-13):
 *  Phase 1 — Node-fetch (4 parallel, 1 Versuch): manche Tokens antworten
 *    sofort mit 302; die Antwort ist in <2 s da.
 *  Phase 2 — Browser-Navigation: frische Tokens (und nachweislich die
 *    meisten) antworten erst mit dem 200-Interstitial, das sich per
 *    reinem HTTP nie "abmelden" lässt. Eine echte Seite im Chrome-Profil
 *    (JS läuft, sieht aus wie ein Klick) löst den Interstitial ab und
 *    landet auf dem Ziel. Dedupe + max. 4 parallele Seiten.
 *
 * Dedupe: identische CAES-Tokens (kommen mehrfach auf einer SERP vor)
 * werden nur einmal aufgelöst.
 */

const MAX_PARALLEL = 4;
const TIMEOUT_MS = 8_000;
/** Max. Wartezeit auf Auszug aus dem /goto-Interstitial (Phase 2). */
const NAV_TIMEOUT_MS = 15_000;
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

/** Phase 1: Node-fetch (kennt kein CORS, res.url = finales Ziel). */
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

/**
 * Phase 2: echte Seite im Chrome-Profil auf /goto navigieren.
 * Der Interstitial ("Verifying your request") hat JS, das die Prüfung
 * abschließt — eine Node-fetch sieht das nie. Wartet, bis die URL
 * nicht mehr auf /goto steht (max. NAV_TIMEOUT_MS).
 */
async function navigateResolve(href: string): Promise<string | null> {
	let page;
	try {
		const context = await getBrowserContext();
		page = await context.newPage();
		await page.setViewportSize({ width: 1280, height: 900 });
		await page.goto(href, { waitUntil: "domcontentloaded", timeout: NAV_TIMEOUT_MS + 5_000 });
		const deadline = Date.now() + NAV_TIMEOUT_MS;
		while (Date.now() < deadline) {
			const url = page.url();
			if (!url.includes("/goto")) {
				const finalUrl = new URL(url);
				if (!/^https?:/i.test(finalUrl.protocol)) return null;
				if (/google\./i.test(finalUrl.hostname)) return null;
				return finalUrl.toString();
			}
			await page.waitForTimeout(400);
		}
		return null;
	} catch {
		return null;
	} finally {
		await page?.close().catch(() => {});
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

/**
 * Alle /goto-hrefs auflösen (Dedupe, max. 4 parallel).
 * Phase 1 (Node-fetch) zuerst; was beim Interstitial strandet, läuft in
 * Phase 2 durch echte Chrome-Seiten.
 * @returns Map href -> finale Ziel-URL (nur erfolgreiche Einträge).
 */
export async function resolveGotoTargets(hrefs: string[]): Promise<Map<string, string>> {
	const unique = [...new Set(hrefs)];
	if (unique.length === 0) return new Map();

	const cookie = await googleCookieHeader();
	const resolved = new Map<string, string>();

	// Phase 1: günstiger Node-fetch-Durchlauf.
	const first = await mapLimit(unique, MAX_PARALLEL, (href) => fetchResolve(href, cookie));
	const pending: string[] = [];
	unique.forEach((href, i) => {
		if (first[i]) resolved.set(href, first[i] as string);
		else pending.push(href);
	});

	// Phase 2: Browser-Navigation für die Interstitial-Strandighter.
	if (pending.length > 0) {
		const second = await mapLimit(pending, MAX_PARALLEL, (href) => navigateResolve(href));
		pending.forEach((href, i) => {
			if (second[i]) resolved.set(href, second[i] as string);
		});
	}

	return resolved;
}