/**
 * Solve a Google challenge (captcha) like a human.
 *
 * Google shows the /sorry page with a reCAPTCHA challenge on
 * "ungewöhnlichem Datenverkehr". A normal human clicks the
 * "Ich bin kein Roboter" checkbox here — depending on IP/behavior that
 * can solve the challenge. We try it with a human mouse approach and
 * pauses; only when it doesn't work after several attempts do we abort.
 */
import { type Page } from "playwright";
import { humanApproachAndClick, humanPause } from "./human.js";
import { CaptchaError } from "./errors.js";

/** URL is a captcha/bot challenge (/sorry/ or captcha parameter). */
export function isCaptchaUrl(url: string): boolean {
	return /google\.[a-z.]+\/(sorry\/|.*captcha)/i.test(url) || /[?&]captcha/i.test(url);
}

/**
 * Detect a challenge prompt: /sorry URL, reCAPTCHA frame or
 * "Ich bin kein Roboter" text on the page.
 */
export async function detectCaptchaPrompt(page: Page): Promise<boolean> {
	if (isCaptchaUrl(page.url())) return true;
	const recaptchaFrame = page.locator('iframe[src*="recaptcha"]');
	return await recaptchaFrame.isVisible().catch(() => false);
}

/**
 * Human resolution: click the "Ich bin kein Roboter" checkbox,
 * with a pause, then wait for the URL change. Several attempts with
 * pauses. On success (URL out of /sorry/) return; otherwise CaptchaError.
 */
export async function resolveCaptchaPrompt(page: Page): Promise<void> {
	const attempts = 2 + Math.floor(Math.random() * 2); // 2–3 attempts
	for (let i = 0; i < attempts; i++) {
		await humanPause(1500, 3000); // like a human reading the task
		const clicked = await clickNotRobotCheckbox(page);
		if (!clicked) continue; // no checkbox found → next attempt
		// After the click: wait for the redirect (results page instead of /sorry/)
		await page.waitForTimeout(2_000);
		if (!isCaptchaUrl(page.url())) return; // challenge solved
	}
	throw new CaptchaError(
		"Captcha nach menschlichen Versuchen nicht gelöst – Abbruch.",
	);
}

/**
 * Try to click the "Ich bin kein Roboter" checkbox: text selector on
 * the main page or checkbox in the reCAPTCHA frame.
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
	// Checkbox in the reCAPTCHA frame (iframe with "recaptcha" in src)
	const iframe = page.locator('iframe[src*="recaptcha"]');
	if (await iframe.isVisible().catch(() => false)) {
		const frame = page.frameLocator('iframe[src*="recaptcha"]');
		const loc = frame.locator('input[type="checkbox"], label').first();
		if (await loc.isVisible().catch(() => false)) {
			// Human mouse approach in the frame, like on the main page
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