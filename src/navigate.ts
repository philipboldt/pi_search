/**
 * Navigation zur Ergebnis-Seite (L3, aus search.ts herausgezogen):
 * Stealth-Modi, Direkt-URL vs. Human-Pfad (Startseite + Tippen),
 * Direkt-Navigation als Fallback und der Captcha-Recovery-Ladder.
 */
import { handleConsentPage } from "./browser.js";
import { detectCaptchaPrompt, resolveCaptchaPrompt } from "./captcha.js";
import { CaptchaError } from "./errors.js";
import { humanPause, humanType } from "./human.js";
import { serpRendered } from "./serp.js";
import type { Page } from "playwright";
import type { StealthMode } from "./types.js";

const GOOGLE_HOME = "https://www.google.com/";
const SEARCH_BOX = 'textarea[name="q"]';

/**
 * Ankunft auf der Ergebnis-Seite (L3): je nach Stealth-Modus
 *  - balanced (Default): Direkt-URL als ERSTEN Versuch; der Human-Pfad
 *    ist nur Fallback, wenn die Direkt-URL nichts Renderbares geliefert hat.
 *  - human: exakt alter Pfad (Startseite + Tippen).
 */
export async function goToResultsPage(
	page: Page,
	query: string,
	hl: string,
	stealth: StealthMode = "balanced",
): Promise<void> {
	if (stealth === "balanced") {
		// Primärpfad: Direkt-URL (goToResultsViaUrl behandelt Consent schon
		// auf der SERP-Seite). Renderbar? Dann fertig — sonst Fallback unten.
		await goToResultsViaUrl(page, query, hl);
		if (await serpRendered(page)) return;
		// Direkt-URL hat nichts Renderbares geliefert (Consent-/Interstitial-
		// Seite ohne SERP): wie ein Mensch auf der Startseite suchen.
	}
	await goToResultsViaHome(page, query, hl);
}

/**
 * Human-Pfad (alter Codepfad): Startseite laden, Consent bestätigen,
 * Suchfeld finden und Query menschlich eintippen + Enter. Fallback auf
 * Direkt-URL, falls kein Suchfeld / seltsame Weiterleitung.
 */
async function goToResultsViaHome(page: Page, query: string, hl: string): Promise<void> {
	await page.goto(GOOGLE_HOME, { waitUntil: "domcontentloaded" });
	await handleConsentPage(page);

	const box = page.locator(SEARCH_BOX).first();
	const boxVisible = await box.isVisible({ timeout: 8_000 }).catch(() => false);

	if (boxVisible) {
		// Kurze „Landephähe"-Pause, dann wie ein Mensch: Maus-Approach + Tippen.
		await humanPause(400, 1_200);
		await humanType(page, SEARCH_BOX, query);
		await humanPause(200, 600); // kurze Pause vor Enter
		await page.keyboard.press("Enter");
		await page.waitForURL(/\/search\?/, { timeout: 15_000 }).catch(() => {});
		// Falls Google trotzdem auf der Startseite geblieben ist: Fallback.
		if (!page.url().includes("/search")) {
			await goToResultsViaUrl(page, query, hl);
		}
	} else {
		await goToResultsViaUrl(page, query, hl);
	}
}

/** Fallback/neben Primary: Direkt-Navigation auf die Ergebnis-Seite. */
async function goToResultsViaUrl(page: Page, query: string, hl: string): Promise<void> {
	const url = `https://www.google.com/search?q=${encodeURIComponent(query)}&hl=${encodeURIComponent(hl)}&num=20`;
	await page.goto(url, { waitUntil: "domcontentloaded" });
	await handleConsentPage(page);
}

/**
 * Captcha-Erkennung + Recovery-Ladder:
 *  1. Früh prüfen (URL ODER reCAPTCHA-Frame auf der Seite)
 *  2. Menschliche Checkbox-Lösung versuchen (captcha.ts)
 *  3. Ein Neustart der Suche auf frischer Seite
 *  4. Erst dann CaptchaError
 */
export async function assertNoCaptchaPage(page: Page): Promise<void> {
	if (!(await detectCaptchaPrompt(page))) return;

	// Versuch 1: menschliche Lösung auf dieser Seite.
	try {
		await resolveCaptchaPrompt(page);
		await page.waitForSelector("#search, #rso", { timeout: 15_000 }).catch(() => {});
		if (!(await detectCaptchaPrompt(page))) return;
	} catch {
		// CaptchaError von resolveCaptchaPrompt -> Neustart-Versuch unten
	}

	// Versuch 2: Seite neu aufmachen und die Suche wiederholen (einmalig).
	await humanPause(2_000, 4_000); // wie ein Mensch, der kurz nachdenkt
	const query = new URL(page.url()).searchParams.get("q");
	if (query) {
		await goToResultsViaUrl(page, query, "de");
		if (!(await detectCaptchaPrompt(page))) {
			try {
				await resolveCaptchaPrompt(page);
			} catch {
				// durchgereicht unten
			}
		}
	}

	if (await detectCaptchaPrompt(page)) {
		throw new CaptchaError(
			"Google-Prüfung auch nach menschlichem Klick + Neustart nicht gelöst.",
		);
	}
}