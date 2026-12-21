/**
 * SERP interaction (L2/L3, pulled out of search.ts): counting results,
 * readiness poll, scroll fastpath for lazy loading and the
 * renderability check of the (direct) results page.
 */
import { humanScroll } from "./human.js";
import type { Page } from "playwright";

/**
 * Result counter (DRY, L2): selector congruent with the readiness poll
 * and the scroll loop — counts the h3 result anchors in the SERP.
 */
async function countResultsIn(page: Page): Promise<number> {
	return page.evaluate(
		() =>
			document.querySelectorAll(
				'a[href] h3, a[href] [role="heading"][aria-level="3"]',
			).length,
	);
}

/** Readiness thresholds (L2): poll grid, early-exit threshold, cap. */
const SERP_POLL_INTERVAL_MS = 150;
const SERP_READY_MIN_HITS = 3;
/** Natural cap of the readiness poll (L4: capped against remaining budget). */
export const SERP_READY_CAP_MS = 4_000;

/**
 * Readiness poll (L2) instead of fixed wait: counts the h3 results every
 * ~150 ms and exits early as soon as the count ≥ SERP_READY_MIN_HITS is
 * stable over two consecutive probes. Cap ~4 s (then continue as
 * before — the extraction retry catches unslothiness).
 *
 * @param capMs cap of the poll (L4: natural SERP_READY_CAP_MS or
 *         the remaining budget of the deadline, whichever is smaller).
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
 * Scroll fastpath thresholds (L2): round cap + early-exit threshold.
 * Exported for the constants tests (test/search-quality.test.ts).
 * Q1 (plan-search-quality): cap 3→5 (more slots want to be scrolled)
 * and fastpath threshold 10→15 (the early exit only kicks in when
 * really much is there — otherwise 10 results at 20 wanted slots
 * can cut off too early).
 */
export const SCROLL_MAX_ROUNDS = 5;
export const SCROLL_FAST_PATH_MIN_HITS = 15;

/**
 * Scroll loop for lazy-loaded results (fastpath, L2): scrolls
 * on until the result count stays stable. From SCROLL_FAST_PATH_MIN_HITS
 * results ONE stable round suffices, otherwise two; round cap
 * SCROLL_MAX_ROUNDS (5), wait window per round 300–600 ms
 * (before 700–1900).
 *
 * @param remaining L4 deadline check: per round the remaining
 *         budget is queried; if it is ≤ 0, the loop breaks off.
 */
export async function scrollUntilResultsStabilize(
	page: Page,
	remaining: () => number,
): Promise<void> {
	let lastCount = await countResultsIn(page);
	let stableRounds = 0;
	for (let round = 0; round < SCROLL_MAX_ROUNDS; round++) {
		// Deadline (L4): no further scroll rounds.
		if (remaining() <= 0) return;
		// From SCROLL_FAST_PATH_MIN_HITS results on, the SERP is usually
		// fully rendered.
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

/** Thresholds of the SERP renderability check (L3): poll grid + cap. */
const SERP_RENDER_POLL_MS = 150;
const SERP_RENDER_CAP_MS = 2_000;

/**
 * Renderability check (L3): was a SERP rendered on the (direct) page
 * at all? Polls up to ~2 s cap for h3 result anchors OR
 * yuRUbf result blocks. true = SERP there (direct URL succeeded);
 * false = nothing renderable (consent/interstitial page → human fallback).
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