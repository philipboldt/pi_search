/**
 * Menschliche Anmutung des Browsers.
 *
 * Ziel: Der Chrome erscheint wie ein normaler, menschlicher Besucher –
 * kein aggressives Stealth-Spoofing, sondern:
 *  - zufällige, stabile Viewport-Größen im üblichen Desktop-Bereich
 *  - kurze, zufällige Lese-Pausen (keine starr-Fixzeiten)
 *  - natürliche Scroll-Animation (sanft, schrittweise, mit Pausen)
 *  - menschliche Maus-Approach vor Klicks (zufällige Steps, Pause, dann Klick)
 *  - natürliches Tippen Zeichen für Zeichen (mit Denk-Pausen)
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
 * Natürliche Scroll-Animation mit Beschleunigung/Abbremsung:
 * große erste Schritte, dann feiner wird's, mit Pausen dazwischen.
 * (Der alte lineare Scroll war ein Bot-Muster.)
 */
export async function humanScroll(page: Page): Promise<void> {
	const steps = 3 + Math.floor(Math.random() * 4); // 3–6 Schritte
	for (let i = 0; i < steps; i++) {
		// Erste Schritte größer, letzte kleiner – wie ein Mausrad-Rinnen.
		const decay = 1 - i / (steps + 1);
		const y = Math.round((250 + Math.random() * 550) * decay);
		if (y > 0) {
			// Kleines Ease: erst ein kleiner Overshoot, dann der Rest.
			const first = Math.round(y * (0.6 + Math.random() * 0.3));
			await page.evaluate((d) => window.scrollBy(0, d), first);
			await humanPause(40, 120);
			if (y - first > 10) {
				await page.evaluate((d) => window.scrollBy(0, d), y - first);
			}
		}
		await humanPause(150, 700);
	}
}

/**
 * Menschliches Tippen: Maus-Approach auf das Feld (RoH-Maus-Klick –
 * Overlays auf der Seite, z. B. Google-Promo-Divs, blockieren
 * Playwrights Actionability-Klick; ein Mensch klickt einfach drauf),
 * dann Zeichen für Zeichen mit zufälligen Tastgeschwindigkeiten
 * (60–220 ms) und gelegentlichen kurzen Denk-Pausen.
 */
export async function humanType(page: Page, selector: string, text: string): Promise<void> {
	const locator = page.locator(selector).first();

	// Fokus per RoH-Maus-Klick auf die Feld-Mitte (wie ein Mensch).
	const box = await locator.boundingBox().catch(() => null);
	if (box) {
		const steps = 8 + Math.floor(Math.random() * 6);
		await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps });
		await humanPause(80, 250);
		await page.mouse.down();
		await humanPause(40, 130);
		await page.mouse.up();
	} else {
		// Kein Bounding-Box (z. B. overlay): focus + force-Klick als Fallback.
		await locator.focus().catch(() => locator.click({ force: true }));
	}
	await humanPause(120, 400); // kurze Pause nach dem Fokus-Klick

	for (const char of text) {
		await page.keyboard.type(char);
		let ms = 60 + Math.floor(Math.random() * 160); // 60–220 ms pro Zeichen
		// Gelegentliche Denk-Pause (ca. 12 % der Zeichen, 150–500 ms).
		if (Math.random() < 0.12) {
			ms += 150 + Math.floor(Math.random() * 350);
		}
		await new Promise((resolve) => setTimeout(resolve, ms));
	}
}

/**
 * Menschliche Maus-Approach + Klick auf ein Element:
 * scrollIntoView, Maus mit zufälligen Steps + leichtem Jitter zum Ziel,
 * dann RoH-Maus-Klick (down/up an den Koordinaten – Overlays blockieren
 * sonst Playwrights Actionability-Check, ein Mensch klickt einfach).
 */
export async function humanApproachAndClick(page: Page, selector: string): Promise<void> {
	await humanPause();
	const locator = page.locator(selector).first();
	// Button kann im Modal unterhalb des Viewports liegen → erst reinscrollen.
	await locator.scrollIntoViewIfNeeded().catch(() => {});
	const box = await locator.boundingBox().catch(() => null);
	if (box) {
		// Zielpunkt mit kleinem Jitter (±2 px) – Menschen treffen nie exakt die Mitte.
		const jitter = () => (Math.random() - 0.5) * 4;
		const steps = 8 + Math.floor(Math.random() * 6);
		await page.mouse.move(
			box.x + box.width / 2 + jitter(),
			box.y + box.height / 2 + jitter(),
			{ steps },
		);
		await humanPause(60, 220);
		await page.mouse.down();
		await humanPause(40, 130);
		await page.mouse.up();
		return;
	}
	// Kein Bounding-Box: force-Klick als Fallback.
	await locator.click({ force: true }).catch(() => {});
}