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
import type { StealthMode, TimeRange } from "./types.js";

const GOOGLE_HOME = "https://www.google.com/";
const SEARCH_BOX = 'textarea[name="q"]';

// ---------------------------------------------------------------------------
// Q3-Query-Filter: timeRange → tbs, Region → gl (plan-search-quality.md).
// Reine Funktionen (browserfrei) → unit-testbar in test/query-filters.test.ts.
// ---------------------------------------------------------------------------

/**
 * Filter-Parameter, die der Navigations-Layer auf beiden Pfaden
 * (Direkt-URL UND Home-Pfad-Weiterleitung) an die SERP-URL trägt.
 */
export interface SearchFilters {
	/** Zeitfilter → Google `tbs`-Parameter (qdr:d|w|m|y). */
	timeRange?: TimeRange;
	/** Regions-Parameter `gl`; Default: aus hl abgeleitet (de→DE). */
	gl?: string;
}

/** timeRange → Google-`tbs`-Wert (Q3). Unbekannte Werte → undefined. */
const TBS_BY_TIME_RANGE: Record<TimeRange, string> = {
	day: "qdr:d",
	week: "qdr:w",
	month: "qdr:m",
	year: "qdr:y",
};

/**
 * Mapping Zeitfilter → `tbs`-Parameter. Lookup über Record: ein
 * Laufzeit-Unbekanntes (z. B. "fortnight" aus roheinput) ergibt
 * undefined → der Aufrufer hängt KEINEN tbs-Parameter an.
 */
export function timeRangeToTbs(timeRange: TimeRange | undefined): string | undefined {
	if (timeRange === undefined) return undefined;
	return TBS_BY_TIME_RANGE[timeRange];
}

/**
 * hl → gl-Default (Q3): hl trägt die Region meist schon mit
 * ("pt-BR" → BR, "zh-TW" → TW); sonst ist der Sprachcode selbst der
 * Regionen-Code in Großbuchstaben ("de" → DE, laut Plan-Mapping).
 * Unbekannte gl-Werte ignoriert Google kulant — kein Abbruchpfad.
 */
export function glFromHl(hl: string): string {
	const parts = hl.split("-");
	const region = parts.length > 1 ? parts[1] : parts[0];
	const upper = (region ?? "").toUpperCase();
	return upper === "" ? "DE" : upper;
}

/**
 * SERP-Direkt-URL bauen (Q3): q/hl/num wie bisher, zusätzlich `gl`
 * (Default aus hl abgeleitet) und optional `tbs` aus timeRange.
 * Bewusst google.com + Parameter statt Domain-Umbau auf google.de
 * (Consent-/Redirect-Risiko) — Begründung am SearchOptions.gl.
 *
 * R6-Pagination: `start > 0` trägt den Google-`?start=`-Parameter
 * (Stride 10: start ∈ {10, 20} — src/pagination.ts PAGE_STRIDE).
 * start 0/fehlend = Seite 1 (Default-Verhalten unverändert).
 */
export function buildSearchUrl(
	query: string,
	hl: string,
	filters: SearchFilters = {},
	start = 0,
): string {
	const params = new URLSearchParams({
		q: query,
		hl,
		num: "20",
		gl: filters.gl ?? glFromHl(hl),
	});
	const tbs = timeRangeToTbs(filters.timeRange);
	if (tbs !== undefined) params.set("tbs", tbs);
	if (start > 0) params.set("start", String(start));
	return `https://www.google.com/search?${params.toString()}`;
}

/**
 * Ankunft auf der Ergebnis-Seite (L3): je nach Stealth-Modus
 *  - balanced (Default): Direkt-URL als ERSTEN Versuch; der Human-Pfad
 *    ist nur Fallback, wenn die Direkt-URL nichts Renderbares geliefert hat.
 *  - human: exakt alter Pfad (Startseite + Tippen).
 * Q3: filters (tbs/gl) werden auf BEIDEN Pfaden getragen — Direkt-URL
 * per Bau, Home-Pfad per Prüfen/Anhängen nach dem Enter-Redirect.
 */
export async function goToResultsPage(
	page: Page,
	query: string,
	hl: string,
	stealth: StealthMode = "balanced",
	filters: SearchFilters = {},
): Promise<void> {
	if (stealth === "balanced") {
		// Primärpfad: Direkt-URL (goToResultsViaUrl behandelt Consent schon
		// auf der SERP-Seite). Renderbar? Dann fertig — sonst Fallback unten.
		await goToResultsViaUrl(page, query, hl, filters);
		if (await serpRendered(page)) return;
		// Direkt-URL hat nichts Renderbares geliefert (Consent-/Interstitial-
		// Seite ohne SERP): wie ein Mensch auf der Startseite suchen.
	}
	await goToResultsViaHome(page, query, hl, filters);
}

/**
 * Human-Pfad (alter Codepfad): Startseite laden, Consent bestätigen,
 * Suchfeld finden und Query menschlich eintippen + Enter. Fallback auf
 * Direkt-URL, falls kein Suchfeld / seltsame Weiterleitung. Q3: nach
 * dem Enter-Redirect tragen die Filter-Parameter tbs/gl ggf. noch nicht
 * in der URL → prüfen/anhängen (ensureFilterParams).
 */
async function goToResultsViaHome(
	page: Page,
	query: string,
	hl: string,
	filters: SearchFilters,
): Promise<void> {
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
			await goToResultsViaUrl(page, query, hl, filters);
		} else {
			// Q3: tbs/gl in der Redirect-URL prüfen/anhängen (nur wenn
			// etwas fehlt — sonst keine zweite Navigation).
			await ensureFilterParams(page, hl, filters);
		}
	} else {
		await goToResultsViaUrl(page, query, hl, filters);
	}
}

/** Fallback/neben Primary: Direkt-Navigation auf die Ergebnis-Seite. */
async function goToResultsViaUrl(
	page: Page,
	query: string,
	hl: string,
	filters: SearchFilters = {},
): Promise<void> {
	const url = buildSearchUrl(query, hl, filters);
	await page.goto(url, { waitUntil: "domcontentloaded" });
	await handleConsentPage(page);
}

/**
 * Q3-Home-Pfad: Der Enter-Redirect trägt q (und Google-eigene Parameter),
 * aber i. A. nicht unsere Filter tbs/gl. Fehlende Parameter werden
 * angehängt; war alles schon vorhanden, entfällt die zweite Navigation
 * (Stealth: der Human-Pfad bleibt unberührt, solange Google selbst
 * nichts umgestellt hat).
 */
async function ensureFilterParams(
	page: Page,
	hl: string,
	filters: SearchFilters,
): Promise<void> {
	const target = new URL(page.url());
	let changed = false;
	const gl = filters.gl ?? glFromHl(hl);
	if (target.searchParams.get("gl") !== gl) {
		target.searchParams.set("gl", gl);
		changed = true;
	}
	const tbs = timeRangeToTbs(filters.timeRange);
	if (tbs !== undefined && target.searchParams.get("tbs") !== tbs) {
		target.searchParams.set("tbs", tbs);
		changed = true;
	}
	if (changed) {
		await page.goto(target.toString(), { waitUntil: "domcontentloaded" });
	}
}

/**
 * Captcha-Erkennung + Recovery-Ladder:
 *  1. Früh prüfen (URL ODER reCAPTCHA-Frame auf der Seite)
 *  2. Menschliche Checkbox-Lösung versuchen (captcha.ts)
 *  3. Ein Neustart der Suche auf frischer Seite (Q3: trägt die
 *     Filter tbs/gl der ursprünglichen Suche mit wieder zurück)
 *  4. Erst dann CaptchaError
 */
export async function assertNoCaptchaPage(page: Page, filters: SearchFilters = {}): Promise<void> {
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
		await goToResultsViaUrl(page, query, "de", filters);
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