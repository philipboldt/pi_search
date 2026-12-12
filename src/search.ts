import * as path from "node:path";
import { newPage, handleConsentPage, scheduleIdleClose, closeBrowser } from "./browser.js";
import { extractResultsFromDom, extractAiOverviewFromDom } from "./parser.js";
import { throttleSearch } from "./rateLimit.js";
import { humanScroll, humanPause } from "./human.js";
import { CaptchaError, GoogleSearchError } from "./errors.js";
import type { SearchOptions, SearchResponse, SearchResult } from "./types.js";

/**
 * Google-Websuche: liefert die besten Treffer (Standard 5) als JSON-Struktur
 * UND die Zusammenfassung aus der Google-KI-Suche (AI Overview).
 */
export async function googleSearch(
	query: string,
	options: SearchOptions = {},
): Promise<SearchResponse> {
	const trimmed = query.trim();
	if (!trimmed) throw new GoogleSearchError("Query darf nicht leer sein.");

	const numResults = Math.min(Math.max(options.numResults ?? 5, 1), 10);
	const hl = options.language ?? "de";

	await throttleSearch();

	const page = await newPage();
	try {
		const url = `https://www.google.com/search?q=${encodeURIComponent(trimmed)}&hl=${encodeURIComponent(hl)}&num=20`;
		await page.goto(url, { waitUntil: "domcontentloaded" });
		await handleConsentPage(page);
		assertNoCaptcha(page.url());

		await page.waitForSelector("#search, #rso", { timeout: 20_000 });
		// Kurze Ruhezeit, damit die KI-Zusammenfassung nachladen kann.
		await page.waitForTimeout(2_500);
		// Menschliche Lese-Phase: natürlich scrollen mit zufälligen Pausen.
		await humanScroll(page);
		await humanPause();

		const rawResults = await page.evaluate(extractResultsFromDom);
		const results: SearchResult[] = rawResults.slice(0, numResults).map((r, i) => ({
			position: i + 1,
			title: r.title,
			url: r.url,
			snippet: r.snippet,
		}));

		if (results.length === 0) {
			throw new GoogleSearchError("Keine Suchtreffer gefunden (DOM-Struktur geändert?).");
		}

		const aiSummary = await page.evaluate(extractAiOverviewFromDom);

		return {
			query: trimmed,
			results,
			aiSummary,
			searchedAt: new Date().toISOString(),
			source: "google",
		};
	} catch (err) {
		// Diagnose: Screenshot + URL bei Fehler speichern (kein Bypass, nur Analyse).
		try {
			const fs = await import("node:fs");
			const dir = path.resolve(process.cwd(), "test-artifacts");
			fs.mkdirSync(dir, { recursive: true });
			const stamp = new Date().toISOString().replace(/[:.]/g, "-");
			await page.screenshot({ path: path.join(dir, `error-${stamp}.png`), fullPage: false });
			fs.writeFileSync(path.join(dir, `error-${stamp}.txt`), `URL: ${page.url()}\nFehler: ${err instanceof Error ? err.message : String(err)}`);
			console.error(`[diagnose] Screenshot + URL in test-artifacts/ gespeichert (error-${stamp}.png)`);
		} catch {
			// Diagnose darf den Originalfehler nie verdecken
		}
		throw err;
	} finally {
		await page.close().catch(() => {});
		scheduleIdleClose();
	}
}

/** Captcha-Erkennung: bei Prüfaufforderung abbrechen, niemals umgehen. */
export function assertNoCaptcha(url: string): void {
	if (/google\.[a-z.]+\/sorry\//i.test(url) || /[?&]captcha/i.test(url)) {
		throw new CaptchaError();
	}
}

/** processes sauberes Beenden: Browser bei Prozessende schließen. */
export function registerShutdownHooks(): void {
	const cleanup = () => void closeBrowser();
	process.once("beforeExit", cleanup);
	process.once("SIGINT", () => {
		cleanup();
		process.exit(130);
	});
}
