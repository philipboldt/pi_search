/**
 * Human feel of the browser.
 *
 * Goal: the Chrome appears like a normal, human visitor –
 * no aggressive stealth spoofing, but rather:
 *  - random, stable viewport sizes in the usual desktop range
 *  - short, random reading pauses (no rigid fixed times)
 *  - natural scroll animation (gentle, stepwise, with pauses)
 *  - human mouse approach before clicks (random steps, pause, then click)
 *  - natural typing character by character (with thinking pauses)
 */
import { type Page } from "playwright";

/**
 * Random, human viewport sizes in the usual desktop range
 * (1280–1920 width, 720–1080 height).
 */
export function pickHumanViewport(): { width: number; height: number } {
	const width = 1280 + Math.floor(Math.random() * 640);  // 1280–1920
	const height = 720 + Math.floor(Math.random() * 360);  // 720–1080
	return { width, height };
}

/**
 * Short, random pause – like a human reading phase.
 * @param minMs lower bound of the wait time
 * @param maxMs upper bound of the wait time
 */
export async function humanPause(minMs = 300, maxMs = 900): Promise<void> {
	const ms = minMs + Math.floor(Math.random() * (maxMs - minMs));
	await new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Natural scroll animation with acceleration/deceleration:
 * big first steps, then finer, with pauses in between.
 * (The old linear scroll was a bot pattern.)
 */
export async function humanScroll(page: Page): Promise<void> {
	const steps = 3 + Math.floor(Math.random() * 4);  // 3–6 steps
	for (let i = 0; i < steps; i++) {
		// First steps bigger, last ones smaller – like a mouse-wheel groove.
		const decay = 1 - i / (steps + 1);
		const y = Math.round((250 + Math.random() * 550) * decay);
		if (y > 0) {
			// Small ease: first a small overshoot, then the rest.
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
 * Human typing: mouse approach onto the field (RoH mouse click –
 * overlays on the page, e. g. Google promo divs, block
 * Playwright's actionability click; a human just clicks on it),
 * then character by character with random key speeds
 * (60–220 ms) and occasional short thinking pauses.
 */
export async function humanType(page: Page, selector: string, text: string): Promise<void> {
	const locator = page.locator(selector).first();

	// Focus via RoH mouse click onto the field center (like a human).
	const box = await locator.boundingBox().catch(() => null);
	if (box) {
		const steps = 8 + Math.floor(Math.random() * 6);
		await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps });
		await humanPause(80, 250);
		await page.mouse.down();
		await humanPause(40, 130);
		await page.mouse.up();
	} else {
		// No bounding box (e. g. overlay): focus + force click as fallback.
		await locator.focus().catch(() => locator.click({ force: true }));
	}
	await humanPause(120, 400);  // short pause after the focus click

	for (const char of text) {
		await page.keyboard.type(char);
		let ms = 60 + Math.floor(Math.random() * 160);  // 60–220 ms per character
		// Occasional thinking pause (ca. 12 % of the characters, 150–500 ms).
		if (Math.random() < 0.12) {
			ms += 150 + Math.floor(Math.random() * 350);
		}
		await new Promise((resolve) => setTimeout(resolve, ms));
	}
}

/**
 * Human mouse approach + click on an element:
 * scrollIntoView, mouse with random steps + slight jitter to the target,
 * then RoH mouse click (down/up at the coordinates – overlays otherwise
 * block Playwright's actionability check; a human just clicks).
 */
export async function humanApproachAndClick(page: Page, selector: string): Promise<void> {
	await humanPause();
	const locator = page.locator(selector).first();
	// Button may lie in the modal below the viewport → scroll into it first.
	await locator.scrollIntoViewIfNeeded().catch(() => {});
	const box = await locator.boundingBox().catch(() => null);
	if (box) {
		// Target point with small jitter (±2 px) – humans never hit the center exactly.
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
	// No bounding box: force click as fallback.
	await locator.click({ force: true }).catch(() => {});
}