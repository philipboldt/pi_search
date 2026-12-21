import {
	newPage,
	handleConsentPage,
	warmUpProfile,
	scheduleIdleClose,
	withBrowserLock,
	getBrowserContext,
	brokerWasCold,
	profileHasHistory,
} from "./browser.js";
import { extractAiOverviewFromDom } from "./parser.js";
import { throttleSearch } from "./rateLimit.js";
import { humanScroll, humanPause, humanType } from "./human.js";
import { detectCaptchaPrompt, resolveCaptchaPrompt } from "./captcha.js";
import { GoogleSearchError } from "./errors.js";
import { saveSnapshot } from "./persist.js";
import { searchLog } from "./log.js";
import { makeStep } from "./runtime.js";

const GOOGLE_HOME = "https://www.google.com/";
const SEARCH_BOX = 'textarea[name="q"]';

/**
 * Query only the Google AI summary (AI Overview) for a prompt.
 * Returns the cleaned-up summary text.
 *
 * engine dispatch (B2, plan-bing-ddg-ai.md): pi_ai_search can additionally
 * run DuckDuckGo (`engine: "duckduckgo"`) — the dispatch deliberately
 * lives in the extension layer (.pi/extensions/pi-search.ts), so this
 * module stays Google-pure; the DDG flank (DuckAssist + Duck.ai chat
 * fallback) comes from src/ddgAi.ts (duckDuckGoAiSearch).
 *
 * Same anti-detection strategy as googleSearch: warmup,
 * start page instead of direct URL, human typing into the search field.
 */
export async function googleAiSearch(
	prompt: string,
	options: AiSearchOptions = {},
): Promise<string> {
	// Serial against parallel tool calls (shared browser context).
	return withBrowserLock(() => googleAiSearchUnlocked(prompt, options));
}

/** Options of the AI search (mirrors SearchOptions, without result count). */
interface AiSearchOptions {
	language?: string;
	signal?: AbortSignal;
	onProgress?: (message: string) => void;
}

async function googleAiSearchUnlocked(
	prompt: string,
	options: AiSearchOptions,
): Promise<string> {
	const trimmed = prompt.trim();
	if (!trimmed) throw new GoogleSearchError("Prompt darf nicht leer sein.");

	const hl = options.language ?? "de";
	/** Report a step + check abort (S5/V5: step factory from runtime.ts). */
	const step = makeStep({ onProgress: options.onProgress, signal: options.signal });

	// Rate limit only on cold start AND fresh profile (S3/L9): as in
	// search.ts – establish the connection first, then profile gate,
	// and throttleSearch() only if the profile really is fresh.
	await getBrowserContext();
	if (brokerWasCold()) {
		const fresh = !(await profileHasHistory());
		if (fresh) {
			step("Rate-Limit…");
			searchLog("[rate-limit] Cold + Frischprofil (keine Historie-Cookies) – Throttle 8–25 s");
			await throttleSearch();
		} else {
			searchLog("[rate-limit] Cold-Start, aber Historie-Cookie im Profil – Throttle übersprungen");
		}
	}
	step("Profil aufwarmsen…");
	await warmUpProfile();
	step("Seite laden & Query eintippen…");

	const page = await newPage();
	try {
		// Load start page + type in the query (like googleSearch.goToResultsPage).
		await page.goto(GOOGLE_HOME, { waitUntil: "domcontentloaded" });
		await handleConsentPage(page);

		const box = page.locator(SEARCH_BOX).first();
		const boxVisible = await box.isVisible({ timeout: 8_000 }).catch(() => false);
		if (boxVisible) {
			await humanPause(400, 1_200);
			await humanType(page, SEARCH_BOX, trimmed);
			await humanPause(200, 600);
			await page.keyboard.press("Enter");
			await page.waitForURL(/\/search\?/, { timeout: 15_000 }).catch(() => {});
		}
		if (!page.url().includes("/search")) {
			const url = `https://www.google.com/search?q=${encodeURIComponent(trimmed)}&hl=${encodeURIComponent(hl)}`;
			await page.goto(url, { waitUntil: "domcontentloaded" });
			await handleConsentPage(page);
		}

		// Detect captcha early and solve it humanly.
		if (await detectCaptchaPrompt(page)) {
			await resolveCaptchaPrompt(page);
			await page.waitForSelector("#search, #rso", { timeout: 15_000 }).catch(() => {});
		}

		await page.waitForSelector("#search, #rso", { timeout: 20_000 });
		// AI Overview loads with delay; some patience and another attempt.
		// Human reading phase: scroll naturally with random pauses.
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
		// Save snapshot for offline analysis (must never flip).
		void saveSnapshot(trimmed, await page.content());
		return summary;
	} finally {
		await page.close().catch(() => {});
		scheduleIdleClose();
	}
}