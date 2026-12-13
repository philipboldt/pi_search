/**
 * Google-Prüfaufforderung (Captcha) menschlich lösen.
 *
 * Google zeigt bei "ungewöhnlichem Datenverkehr" die /sorry-Seite mit
 * einer reCAPTCHA-Prüfung. Ein normaler Mensch klickt hier die
 * "Ich bin kein Roboter"-Checkbox – das kann (jenach nach IP/Verhalten)
 * die Prüfung lösen. Wir versuchen es mit menschlicher Maus-Approach und
 * Pausen; erst wenn es nach mehreren Versuchen nicht geht, brechen wir ab.
 */
import { type Page } from "playwright";
import { humanApproachAndClick, humanPause } from "./human.js";
import { CaptchaError } from "./errors.js";

/** URL ist eine Captcha-/Bot-Prüfaufforderung (/sorry/ oder captcha-Parameter). */
export function isCaptchaUrl(url: string): boolean {
	return /google\.[a-z.]+\/(sorry\/|.*captcha)/i.test(url) || /[?&]captcha/i.test(url);
}

/**
 * Prüfaufforderung erkennen: /sorry-URL, reCAPTCHA-Frame oder
 * "Ich bin kein Roboter"-Text auf der Seite.
 */
export async function detectCaptchaPrompt(page: Page): Promise<boolean> {
	if (isCaptchaUrl(page.url())) return true;
	const recaptchaFrame = page.locator('iframe[src*="recaptcha"]');
	return await recaptchaFrame.isVisible().catch(() => false);
}

/**
 * Menschliche Lösung: Auf die "Ich bin kein Roboter"-Checkbox klicken,
 * mit Pause, dann auf URL-Änderung warten. Mehrere Versuche mit Pausen.
 * Bei Erfolg (URL raus aus /sorry/) zurück; sonst CaptchaError.
 */
export async function resolveCaptchaPrompt(page: Page): Promise<void> {
	const attempts = 2 + Math.floor(Math.random() * 2); // 2–3 Versuche
	for (let i = 0; i < attempts; i++) {
		await humanPause(1500, 3000); // wie ein Mensch, der die Aufgabe liest
		const clicked = await clickNotRobotCheckbox(page);
		if (!clicked) continue; // keine Checkbox gefunden → nächster Versuch
		// Nach dem Klick: Redirect abwarten (Ergebnisseite statt /sorry/)
		await page.waitForTimeout(2_000);
		if (!isCaptchaUrl(page.url())) return; // Prüfung gelöst
	}
	throw new CaptchaError(
		"Captcha nach menschlichen Versuchen nicht gelöst – Abbruch.",
	);
}

/**
 * Versuche, die "Ich bin kein Roboter"-Checkbox zu klicken:
 * Text-Selector auf der Hauptseite oder Checkbox im reCAPTCHA-Frame.
 */
async function clickNotRobotCheckbox(page: Page): Promise<boolean> {
	const pageSelectors = [
		"text=Ich bin kein Roboter",
		"text=I'm not a robot",
		"#captcha",
	];
	for (const sel of pageSelectors) {
		const loc = page.locator(sel).first();
		if (await loc.isVisible().catch(() => false)) {
			await humanApproachAndClick(page, sel);
			return true;
		}
	}
	// Checkbox im reCAPTCHA-Frame (iframe mit "recaptcha" im src)
	const iframe = page.locator('iframe[src*="recaptcha"]');
	if (await iframe.isVisible().catch(() => false)) {
		const frame = page.frameLocator('iframe[src*="recaptcha"]');
		const loc = frame.locator('input[type="checkbox"], label').first();
		if (await loc.isVisible().catch(() => false)) {
			// Menschliche Maus-Approach im Frame wie auf der Hauptseite
			await humanPause();
			const box = await loc.boundingBox().catch(() => null);
			if (box) {
				const steps = 8 + Math.floor(Math.random() * 6);
				await page.mouse.move(
					box.x + box.width / 2,
					box.y + box.height / 2,
					{ steps },
				);
				await humanPause();
			}
			await loc.click();
			return true;
		}
	}
	return false;
}