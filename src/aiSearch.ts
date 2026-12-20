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
 * Nur die Google-KI-Zusammenfassung (AI Overview) für einen Prompt abfragen.
 * Gibt den bereinigten Zusammenfassungstext zurück.
 *
 * engine-Dispatch (B2, plan-bing-ddg-ai.md): pi_ai_search kann zusätzlich
 * DuckDuckGo fahren (`engine: "duckduckgo"`) — der Dispatch liegt bewusst
 * in der Extension-Schicht (.pi/extensions/pi-search.ts), damit dieses
 * Modul Google-rein bleibt; die DDG-Flanke (DuckAssist + Duck.ai-Chat-
 * Fallback) kommt aus src/ddgAi.ts (duckDuckGoAiSearch).
 *
 * Gleiche Anti-Erkennungs-Strategie wie googleSearch: Warmup,
 * Startseite statt Direkt-URL, menschliches Tippen ins Suchfeld.
 */
export async function googleAiSearch(
	prompt: string,
	options: AiSearchOptions = {},
): Promise<string> {
	// Seriell gegen parallele Tool-Calls (geteilter Browser-Context).
	return withBrowserLock(() => googleAiSearchUnlocked(prompt, options));
}

/** Optionen der KI-Suche (spiegelt SearchOptions, ohne Treffer-Zahl). */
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
	/** Schritt melden + Abbruch prüfen (S5/V5: step-Factory aus runtime.ts). */
	const step = makeStep({ onProgress: options.onProgress, signal: options.signal });

	// Rate-Limit nur bei Cold-Start UND Frischprofil (S3/L9): wie in
	// search.ts – Verbindung zuerst aufbauen, dann Profil-Gate,
	// und throttleSearch() nur wenn das Profil wirklich frisch ist.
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
		// Startseite laden + Query eintippen (wie googleSearch.goToResultsPage).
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

		// Captcha früh erkennen und menschlich lösen.
		if (await detectCaptchaPrompt(page)) {
			await resolveCaptchaPrompt(page);
			await page.waitForSelector("#search, #rso", { timeout: 15_000 }).catch(() => {});
		}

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
		// Snapshot zur Offline-Analyse speichern (darf nie kippen).
		void saveSnapshot(trimmed, await page.content());
		return summary;
	} finally {
		await page.close().catch(() => {});
		scheduleIdleClose();
	}
}