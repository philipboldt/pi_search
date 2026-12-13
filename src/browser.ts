import { chromium, type BrowserContext, type Page } from "playwright";
import { pickHumanViewport, humanApproachAndClick, humanScroll, humanPause } from "./human.js";
import { PROFILE_DIR } from "./paths.js";
import { GoogleSearchError } from "./errors.js";
import { stealthInitScript, stealthLaunchOptions } from "./stealth.js";
import { isCaptchaUrl } from "./captcha.js";
import { CaptchaError } from "./errors.js";

/**
 * Browser-Verwaltung: ein sichtbarer (nicht headless) Chrome mit eigenem
 * persistenten Profil. Der Browser bleibt zwischen Suchen offen und wird
 * nach Inaktivität automatisch geschlossen.
 *
 * Anti-Erkennung:
 *  - Stealth-Launch-Args + Init-Script (navigator.webdriver etc.)
 *  - Warmup: ein frisches Profil landet zuerst auf der google-Startseite
 *    (Homepage-Besuch, Scroll, Consent) statt direkt auf /search –
 *    genau wie ein echter Nutzer beim ersten Mal.
 */

const IDLE_CLOSE_MS = 5 * 60_000; // 5 Minuten Inaktivität
const GOOGLE_HOME = "https://www.google.com/";

let context: BrowserContext | null = null;
let idleTimer: NodeJS.Timeout | null = null;

async function launchContext(): Promise<BrowserContext> {
	// Echter Chrome, eigenes Profil für persistente Cookies/Consent.
	// Standard sichtbar (menschlichste Anmutung); GOOGLESEARCH_HEADLESS=1
	// schaltet auf headless=new um (Experiment/Server-Betrieb).
	// Zufällige, menschliche Viewport-Größe statt null (starr 1280x720).
	const headless = ["1", "true"].includes(process.env.GOOGLESEARCH_HEADLESS ?? "");
	const viewport = pickHumanViewport();
	const base = {
		headless,
		viewport,
		locale: "de-DE",
		...stealthLaunchOptions(),
	};

	/** Init-Script + Context fertig stellen. */
	async function finish(ctx: BrowserContext): Promise<BrowserContext> {
		// Stealth-Init-Script gilt für alle (zukünftigen) Seiten.
		await ctx.addInitScript(stealthInitScript);
		return ctx;
	}

	// Profil-Lock: hält ein anderes Chrome dieselbe .profile (z. B. ein
	// CLI-Start während der Extension-Chrome läuft), scheitert der Launch
	// sofort („Wird in einer aktuellen Browsersitzung geöffnet") –
	// einmal kurz warten und erneut versuchen.
	for (let attempt = 0; ; attempt++) {
		try {
			return await finish(
				await chromium.launchPersistentContext(PROFILE_DIR, { ...base, channel: "chrome" }),
			);
		} catch {
			if (attempt === 0) {
				await new Promise((resolve) => setTimeout(resolve, 5_000));
				continue;
			}
			// Fallback auf Playwright-Chromium, falls kein echtes Chrome installiert ist
			// oder es weiterhin gesperrt ist.
			try {
				return await finish(await chromium.launchPersistentContext(PROFILE_DIR, base));
			} catch {
				throw new GoogleSearchError(
					`Chrome konnte nicht gestartet werden – Profil vermutlich gesperrt ` +
						`(${PROFILE_DIR}). Läuft noch ein Chrome mit diesem Profil?`,
				);
			}
		}
	}
}

/** Holt (oder erzeugt) die Browser-Context-Singleton. */
export async function getBrowserContext(): Promise<BrowserContext> {
	if (!context) {
		context = await launchContext();
	}
	touchIdleClose();
	return context;
}

/** Neue Seite im bestehenden Browser öffnen. */
export async function newPage(): Promise<Page> {
	const ctx = await getBrowserContext();
	const page = await ctx.newPage();
	page.setDefaultTimeout(30_000);
	return page;
}

/**
 * Warmup: Frisches Profil (kein NID-Cookie) zuerst auf der google-Startseite
 * vorbeibringen – Homepage laden, kurz lesen, Consent bestätigen, Fenster zu.
 * Erst danach beginnt die erste echte Suche. Ein direkter Sprung auf
 * /search mit Cold-Profil ist das stärkste Bot-Signal; ein Homepage-
 * Besuch vorher ist es nicht.
 */
export async function warmUpProfile(): Promise<void> {
	const ctx = await getBrowserContext();

	// Cookie-Check: NID = Google-Session-Cookie. Fehlt es, sind wir „frisch".
	const hasNid = (await ctx.cookies("https://www.google.com")).some((c) => c.name === "NID");
	if (hasNid) return;

	const page = await newPage();
	try {
		await page.goto(GOOGLE_HOME, { waitUntil: "domcontentloaded" });
		await handleConsentPage(page);
		assertNoCaptchaUrl(page.url());
		// Kurze Lese-Phase, wie ein Mensch der kurz auf der Startseite steht.
		await humanPause(800, 2_000);
		await humanScroll(page);
		await humanPause(500, 1_500);
	} finally {
		await page.close().catch(() => {});
	}
}

/**
 * Cookie-/Consent-Banner erkennen und standgemäß bestätigen
 * (ein Klick wie bei einem normalen Besucher, kein Umgehen).
 *
 * Zwei Fälle:
 *  A) Klassischer Redirect auf consent.google.com
 *  B) Consent-MODAL direkt auf google.com ("Bevor Sie zu Google
 *     weitergehen") – Button liegt unten im Dialog, URL bleibt google.com.
 */
const CONSENT_REJECT_SELECTORS = [
	'button[aria-label*="ablehnen" i]',
	'button[aria-label*="reject" i]',
	'button:has-text("Alle ablehnen")',
	'button:has-text("Reject all")',
];
const CONSENT_ACCEPT_SELECTORS = [
	'button[aria-label*="akzeptieren" i]',
	'button[aria-label*="accept" i]',
	'button:has-text("Alle akzeptieren")',
	'button:has-text("Accept all")',
];

export async function handleConsentPage(page: Page): Promise<void> {
	const isConsentDomain = page.url().includes("consent.google.com");

	// Reject-Buttons zuerst (wie ein Besucher, der trackt), dann Accept als Fallback.
	const selectors = [...CONSENT_REJECT_SELECTORS, ...CONSENT_ACCEPT_SELECTORS];
	for (const sel of selectors) {
		const btn = page.locator(sel).first();
		if (!(await btn.isVisible().catch(() => false))) continue;

		// Menschliche Maus-Approach: scrollIntoView, Steps, Jitter, RoH-Klick.
		await humanApproachAndClick(page, sel);

		// Nach dem Klick: Redirect/Reload abwarten und prüfen, ob das
		// Banner weg ist (ein zweiter Klick darf nicht passieren).
		await page
			.waitForLoadState("domcontentloaded", { timeout: 10_000 })
			.catch(() => {});
		await page.waitForTimeout(500);

		if (isConsentDomain) {
			// Redirect-Flow: Google sollte zurück auf google.com geleitet haben.
			if (!page.url().includes("consent.google.com")) return;
		}
		// Modal-Flow: Button sollte jetzt weg sein; wenn nicht, nächste Wahl.
		if (!(await btn.isVisible().catch(() => false))) return;
	}
}

/** Captcha-URL-Erkennung (geteilt zwischen search.ts, aiSearch.ts, Warmup). */
export function assertNoCaptchaUrl(url: string): void {
	if (isCaptchaUrl(url)) {
		throw new CaptchaError();
	}
}

function touchIdleClose(): void {
	if (idleTimer) clearTimeout(idleTimer);
	idleTimer = setTimeout(() => void closeBrowser(), IDLE_CLOSE_MS);
	idleTimer.unref?.();
}

/** Schließt den Browser sofort (z. B. am Prozessende). */
export async function closeBrowser(): Promise<void> {
	if (idleTimer) {
		clearTimeout(idleTimer);
		idleTimer = null;
	}
	if (context) {
		const ctx = context;
		context = null;
		try {
			await ctx.close();
		} catch {
			// bereits geschlossen
		}
	}
}

/** Nach jeder Suche: Inaktivitäts-Timer neu starten. */
export function scheduleIdleClose(): void {
	touchIdleClose();
}

/**
 * Globale Serialisierung von Suchläufen: Pi führt Tool-Calls aus einer
 * Assistant-Nachricht standardmäßig PARALLEL aus. Zwei gleichzeitige
 * googleSearch()-Aufrufe teilen sich hier denselben Browser/Context
 * (Warmup, Consent, Tippen würden sich gegenseitig stören – Symptom war
 * ein leer parsendes SERP). Alle Suchaufrufe laufen deshalb über
 * eine Promise-Chain hintereinander weg.
 */
let lockChain: Promise<unknown> = Promise.resolve();
export function withBrowserLock<T>(fn: () => Promise<T>): Promise<T> {
	const run = lockChain.then(fn, fn);
	lockChain = run.catch(() => undefined);
	return run;
}
