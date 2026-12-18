/**
 * SERP-Interaktion (L2/L3, aus search.ts herausgezogen): Treffer-Zählen,
 * Readiness-Poll, Scroll-Fastpath für Lazy-Loading und der
 * Renderbarkeits-Check der (Direkt-)Ergebnis-Seite.
 */
import { humanScroll } from "./human.js";
import type { Page } from "playwright";

/**
 * Treffer-Zähler (DRY, L2): deckungsgleicher Selektor für Readiness-Poll
 * und Scroll-Schleife — zählt die h3-Treffer-Anker im SERP.
 */
async function countResultsIn(page: Page): Promise<number> {
	return page.evaluate(
		() =>
			document.querySelectorAll(
				'a[href] h3, a[href] [role="heading"][aria-level="3"]',
			).length,
	);
}

/** Readiness-Schwellen (L2): Poll-Raster, Early-Exit-Schwelle, Cap. */
const SERP_POLL_INTERVAL_MS = 150;
const SERP_READY_MIN_HITS = 3;
/** Natürliches Cap des Readiness-Polls (L4: wird gegen Rest-Budget gecappt). */
export const SERP_READY_CAP_MS = 4_000;

/**
 * Readiness-Poll (L2) statt Fix-Wait: zählt die h3-Treffer alle ~150 ms
 * und exited früh, sobald der Count ≥ SERP_READY_MIN_HITS über zwei
 * aufeinanderfolgenden Proben stabil ist. Cap ~4 s (Dann weiter wie
 * bisher — der Extraction-Retry fängt Unsauberkeit auf).
 *
 * @param capMs Cap des Polls (L4: natürliches SERP_READY_CAP_MS oder
 *         das Rest-Budget der Deadline, was kleiner ist).
 */
export async function waitForSerpReadiness(page: Page, capMs: number): Promise<void> {
	const deadline = Date.now() + capMs;
	let lastCount = -1;
	while (Date.now() < deadline) {
		const count = await countResultsIn(page);
		if (count >= SERP_READY_MIN_HITS && count === lastCount) return;
		lastCount = count;
		await page.waitForTimeout(SERP_POLL_INTERVAL_MS);
	}
}

/**
 * Scroll-Fastpath-Schwellen (L2): Runden-Cap + Early-Exit-Schwelle.
 * Exportiert für die Konstanten-Tests (test/search-quality.test.ts).
 * Q1 (plan-search-quality): Cap 3→5 (mehr Slots wollen gescrollt werden)
 * und Fastpath-Schwelle 10→15 (der Early-Exit greift erst, wenn wirklich
 * viel da ist — sonst können 10 Treffer bei 20 gewollten slots zu früh
 * abschneiden).
 */
export const SCROLL_MAX_ROUNDS = 5;
export const SCROLL_FAST_PATH_MIN_HITS = 15;

/**
 * Scroll-Schleife für Lazy-Loaded Results (Fastpath, L2): scrollt
 * weiter, bis die Treffer-Zahl stabil bleibt. Ab SCROLL_FAST_PATH_MIN_HITS
 * Treffern genügt EINE stabile Runde, sonst zwei; Runden-Cap
 * SCROLL_MAX_ROUNDS (5), Warte-Fenster pro Runde 300–600 ms
 * (vorher 700–1900).
 *
 * @param remaining L4-Deadline-Check: pro Runde wird das restliche
 *         Budget abgefragt; ist es ≤ 0, bricht die Schleife ab.
 */
export async function scrollUntilResultsStabilize(
	page: Page,
	remaining: () => number,
): Promise<void> {
	let lastCount = await countResultsIn(page);
	let stableRounds = 0;
	for (let round = 0; round < SCROLL_MAX_ROUNDS; round++) {
		// Deadline (L4): keine weiteren Scroll-Runden mehr.
		if (remaining() <= 0) return;
		// Ab SCROLL_FAST_PATH_MIN_HITS Treffern ist der SERP i. d. R.
		// komplett gerendert.
		const requiredStable = lastCount >= SCROLL_FAST_PATH_MIN_HITS ? 1 : 2;
		await humanScroll(page);
		await page.waitForTimeout(300 + Math.floor(Math.random() * 300));
		const count = await countResultsIn(page);
		if (count === lastCount) {
			stableRounds++;
			if (stableRounds >= requiredStable) return;
		} else {
			stableRounds = 0;
			lastCount = count;
		}
	}
}

/** Schwellen des SERP-Renderbarkeits-Checks (L3): Poll-Raster + Cap. */
const SERP_RENDER_POLL_MS = 150;
const SERP_RENDER_CAP_MS = 2_000;

/**
 * Renderbarkeits-Check (L3): wurde auf der (Direkt-)Seite überhaupt ein
 * SERP gerendert? Pollt bis ~2 s Cap auf h3-Treffer-Anker ODER
 * yuRUbf-Trefferblöcke. true = SERP da (Direkt-URL erfolgreich);
 * false = nichts Renderbares (Consent-/Interstitial-Seite → Human-Fallback).
 */
export async function serpRendered(page: Page): Promise<boolean> {
	const deadline = Date.now() + SERP_RENDER_CAP_MS;
	while (Date.now() < deadline) {
		const rendered = await page.evaluate(
			() =>
				document.querySelectorAll(
					'a[href] h3, a[href] [role="heading"][aria-level="3"], div.yuRUbf',
				).length,
		);
		if (rendered > 0) return true;
		await page.waitForTimeout(SERP_RENDER_POLL_MS);
	}
	return false;
}