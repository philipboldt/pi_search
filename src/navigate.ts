/**
 * Navigation to the results page (L3, pulled out of search.ts):
 * stealth modes, direct URL vs. human path (start page + typing),
 * direct navigation as fallback and the captcha recovery ladder.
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
// Q3 query filter: timeRange → tbs, region → gl (plan-search-quality.md).
// Pure functions (browser-free) → unit-testable in test/query-filters.test.ts.
// ---------------------------------------------------------------------------

/**
 * Filter parameters that the navigation layer carries onto the SERP URL
 * on both paths (direct URL AND home-path redirect).
 */
export interface SearchFilters {
	/** Time filter → Google `tbs` parameter (qdr:d|w|m|y). */
	timeRange?: TimeRange;
	/** Region parameter `gl`; default: derived from hl (de→DE). */
	gl?: string;
}

/** timeRange → Google `tbs` value (Q3). Unknown values → undefined. */
const TBS_BY_TIME_RANGE: Record<TimeRange, string> = {
	day: "qdr:d",
	week: "qdr:w",
	month: "qdr:m",
	year: "qdr:y",
};

/**
 * Mapping time filter → `tbs` parameter. Lookup via Record: a
 * runtime unknown (e. g. "fortnight" from raw input) yields
 * undefined → the caller attaches NO tbs parameter.
 */
export function timeRangeToTbs(timeRange: TimeRange | undefined): string | undefined {
	if (timeRange === undefined) return undefined;
	return TBS_BY_TIME_RANGE[timeRange];
}

/**
 * hl → gl default (Q3): hl usually already carries the region
 * ("pt-BR" → BR, "zh-TW" → TW); otherwise the language code itself is
 * the region code in uppercase ("de" → DE, per the plan mapping).
 * Unknown gl values are tolerated by Google — no abort path.
 */
export function glFromHl(hl: string): string {
	const parts = hl.split("-");
	const region = parts.length > 1 ? parts[1] : parts[0];
	const upper = (region ?? "").toUpperCase();
	return upper === "" ? "DE" : upper;
}

/**
 * Build the SERP direct URL (Q3): q/hl/num as before, plus `gl`
 * (default derived from hl) and optionally `tbs` from timeRange.
 * Deliberately google.com + parameters instead of a domain switch to
 * google.de (consent/redirect risk) — rationale at SearchOptions.gl.
 *
 * R6 pagination: `start > 0` carries the Google `?start=` parameter
 * (stride 10: start ∈ {10, 20} — src/pagination.ts PAGE_STRIDE).
 * start 0/missing = page 1 (default behavior unchanged).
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
 * Arrival on the results page (L3): depending on the stealth mode
 *  - balanced (default): direct URL as the FIRST attempt; the human path
 *    is only fallback if the direct URL delivered nothing renderable.
 *  - human: exactly the old path (start page + typing).
 * Q3: filters (tbs/gl) are carried on BOTH paths — direct URL
 * via building, home path via checking/appending after the Enter redirect.
 */
export async function goToResultsPage(
	page: Page,
	query: string,
	hl: string,
	stealth: StealthMode = "balanced",
	filters: SearchFilters = {},
): Promise<void> {
	if (stealth === "balanced") {
		// Primary path: direct URL (goToResultsViaUrl handles consent already
		// on the SERP page). Renderable? Then done — otherwise fallback below.
		await goToResultsViaUrl(page, query, hl, filters);
		if (await serpRendered(page)) return;
		// Direct URL delivered nothing renderable (consent/interstitial
		// page without SERP): search like a human on the start page.
	}
	await goToResultsViaHome(page, query, hl, filters);
}

/**
 * Human path (old code path): load start page, accept consent,
 * find the search field and type the query in humanly + Enter. Fallback
 * to direct URL if no search field / strange redirect. Q3: after
 * the Enter redirect the filter parameters tbs/gl may not yet be
 * in the URL → check/append (ensureFilterParams).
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
		// Short „landing proximity" pause, then like a human: mouse approach + typing.
		await humanPause(400, 1_200);
		await humanType(page, SEARCH_BOX, query);
		await humanPause(200, 600);  // short pause before Enter
		await page.keyboard.press("Enter");
		await page.waitForURL(/\/search\?/, { timeout: 15_000 }).catch(() => {});
		// In case Google stayed on the start page anyway: fallback.
		if (!page.url().includes("/search")) {
			await goToResultsViaUrl(page, query, hl, filters);
		} else {
			// Q3: check/append tbs/gl in the redirect URL (only if
			// something is missing — otherwise no second navigation).
			await ensureFilterParams(page, hl, filters);
		}
	} else {
		await goToResultsViaUrl(page, query, hl, filters);
	}
}

/** Fallback/secondary: direct navigation to the results page. */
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
 * Q3 home path: the Enter redirect carries q (and Google's own parameters),
 * but usually not our filters tbs/gl. Missing parameters are
 * appended; if everything was already there, the second navigation
 * is omitted (stealth: the human path stays untouched as long as Google
 * itself changed nothing).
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
 * Captcha detection + recovery ladder:
 *  1. Check early (URL OR reCAPTCHA frame on the page)
 *  2. Try a human checkbox solution (captcha.ts)
 *  3. One restart of the search on a fresh page (Q3: carries the
 *     filters tbs/gl of the original search back along)
 *  4. Only then CaptchaError
 */
export async function assertNoCaptchaPage(page: Page, filters: SearchFilters = {}): Promise<void> {
	if (!(await detectCaptchaPrompt(page))) return;

	// Attempt 1: human solution on this page.
	try {
		await resolveCaptchaPrompt(page);
		await page.waitForSelector("#search, #rso", { timeout: 15_000 }).catch(() => {});
		if (!(await detectCaptchaPrompt(page))) return;
	} catch {
		// CaptchaError from resolveCaptchaPrompt -> restart attempt below
	}

	// Attempt 2: open the page again and repeat the search (once).
	await humanPause(2_000, 4_000);  // like a human thinking for a moment
	const query = new URL(page.url()).searchParams.get("q");
	if (query) {
		await goToResultsViaUrl(page, query, "de", filters);
		if (!(await detectCaptchaPrompt(page))) {
			try {
				await resolveCaptchaPrompt(page);
			} catch {
				// passed through below
			}
		}
	}

	if (await detectCaptchaPrompt(page)) {
		throw new CaptchaError(
			"Google-Prüfung auch nach menschlichem Klick + Neustart nicht gelöst.",
		);
	}
}