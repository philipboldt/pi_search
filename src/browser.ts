import { chromium, type BrowserContext, type Page } from "playwright";
import * as path from "node:path";
import { pickHumanViewport, humanApproachAndClick } from "./human.js";

/**
 * Browser-Verwaltung: ein sichtbarer (nicht headless) Chrome mit eigenem
 * persistenten Profil. Der Browser bleibt zwischen Suchen offen und wird
 * nach Inaktivität automatisch geschlossen.
 */

const PROFILE_DIR = path.resolve(process.cwd(), ".profile");
const IDLE_CLOSE_MS = 5 * 60_000; // 5 Minuten Inaktivität

let context: BrowserContext | null = null;
let idleTimer: NodeJS.Timeout | null = null;

async function launchContext(): Promise<BrowserContext> {
	// Echter Chrome, nicht headless, eigenes Profil für persistente Cookies/Consent.
	// Zufällige, menschliche Viewport-Größe statt null (starr 1280x720).
	const viewport = pickHumanViewport();
	try {
		return await chromium.launchPersistentContext(PROFILE_DIR, {
			channel: "chrome",
			headless: false,
			viewport,
		});
	} catch {
		// Fallback auf Playwright-Chromium, falls kein echtes Chrome installiert ist.
		return await chromium.launchPersistentContext(PROFILE_DIR, {
			headless: false,
			viewport,
		});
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
 * Cookie-/Consent-Seite erkennen und standgemäß bestätigen
 * (ein Klick wie bei einem normalen Besucher, kein Umgehen).
 */
export async function handleConsentPage(page: Page): Promise<void> {
	if (!page.url().includes("consent.google.com")) return;

	const selectors = [
		"button#L2AGLb", // "Alle ablehnen" / "Reject all"
		'button[aria-label*="ablehnen" i]',
		'button[aria-label*="reject" i]',
		"text=Alle ablehnen",
		"text=Reject all",
	];
	for (const sel of selectors) {
		const btn = page.locator(sel).first();
		if (await btn.isVisible().catch(() => false)) {
			// Menschliche Maus-Approach: zufällige Steps, Pause, dann Klick.
			await humanApproachAndClick(page, sel);
			await page.waitForLoadState("domcontentloaded").catch(() => {});
			return;
		}
	}
}
