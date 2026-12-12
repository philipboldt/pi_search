import { newPage, handleConsentPage, scheduleIdleClose } from "./browser.js";
import { extractAiOverviewFromDom } from "./parser.js";
import { throttleSearch } from "./rateLimit.js";
import { humanScroll, humanPause } from "./human.js";
import { assertNoCaptcha } from "./search.js";
import { GoogleSearchError } from "./errors.js";

/**
 * Nur die Google-KI-Zusammenfassung (AI Overview) für einen Prompt abfragen.
 * Gibt den bereinigten Zusammenfassungstext zurück.
 */
export async function googleAiSearch(
	prompt: string,
	options: { language?: string } = {},
): Promise<string> {
	const trimmed = prompt.trim();
	if (!trimmed) throw new GoogleSearchError("Prompt darf nicht leer sein.");

	const hl = options.language ?? "de";

	await throttleSearch();

	const page = await newPage();
	try {
		const url = `https://www.google.com/search?q=${encodeURIComponent(trimmed)}&hl=${encodeURIComponent(hl)}`;
		await page.goto(url, { waitUntil: "domcontentloaded" });
		await handleConsentPage(page);
		assertNoCaptcha(page.url());

		await page.waitForSelector("#search, #rso", { timeout: 20_000 });
		// AI Overview lädt verzögert; etwas Geduld und erneuter Versuch.
		// Menschliche Lese-Phase: natürlich scrollen mit zufälligen Pausen.
		await humanScroll(page);
		await humanPause();
		await page.waitForTimeout(4_000);

		let summary = await page.evaluate(extractAiOverviewFromDom);
		if (!summary) {
			await page.waitForTimeout(4_000);
			summary = await page.evaluate(extractAiOverviewFromDom);
		}
		if (!summary) {
			throw new GoogleSearchError(
				"Keine KI-Zusammenfassung auf der Seite gefunden (nicht jede Query hat eine AI Overview).",
			);
		}
		return summary;
	} finally {
		await page.close().catch(() => {});
		scheduleIdleClose();
	}
}
