/**
 * Menschliche Anmutung des Browsers.
 *
 * Ziel: Der Chrome erscheint wie ein normaler, menschlicher Besucher –
 * kein aggressives Stealth-Spoofing, sondern:
 *  - zufällige, stabile Viewport-Größen im üblichen Desktop-Bereich
 *  - kurze, zufällige Lese-Pausen (keine starr-Fixzeiten)
 *  - natürliche Scroll-Animation (sanft, schrittweise, mit Pausen)
 *  - menschliche Maus-Approach vor Klicks (zufällige Steps, Pause, dann Klick)
 */
import { type Page } from "playwright";

/**
 * Zufällige, menschliche Viewport-Größen im üblichen Desktop-Bereich
 * (1280–1920 Breite, 720–1080 Höhe).
 */
export function pickHumanViewport(): { width: number; height: number } {
	const width = 1280 + Math.floor(Math.random() * 640); // 1280–1920
	const height = 720 + Math.floor(Math.random() * 360); // 720–1080
	return { width, height };
}

/**
 * Kurze, zufällige Pause – wie eine menschliche Lese-Phase.
 * @param minMs untere Grenze der Wartezeit
 * @param maxMs obere Grenze der Wartezeit
 */
export async function humanPause(minMs = 300, maxMs = 900): Promise<void> {
	const ms = minMs + Math.floor(Math.random() * (maxMs - minMs));
	await new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Natürliche Scroll-Animation: sanft, schrittweise mit Pausen,
 * wie ein manusia beim Lesen einer Seite.
 */
export async function humanScroll(page: Page): Promise<void> {
	const steps = 2 + Math.floor(Math.random() * 3); // 2–4 Schritte
	for (let i = 0; i < steps; i++) {
		const y = 300 + Math.floor(Math.random() * 500); // zufällige Scroll-Distanz
		await page.evaluate((delta) => window.scrollBy(0, delta), y);
		await humanPause();
	}
}

/**
 * Menschliche Maus-Approach vor einem Klick:
 * Zufällige Step-Anzahl, Pause am Ziel, dann der eigentliche Klick.
 */
export async function humanApproachAndClick(page: Page, selector: string): Promise<void> {
	await humanPause();
	const locator = page.locator(selector).first();
	const box = await locator.boundingBox().catch(() => null);
	if (box) {
		// Zufällige Anzahl von Maus-Steps (8–13) zur natürlichen Bewegung.
		const steps = 8 + Math.floor(Math.random() * 6);
		await page.mouse.move(
			box.x + box.width / 2,
			box.y + box.height / 2,
			{ steps },
		);
		await humanPause();
	}
	await locator.click();
}