import { test } from "node:test";
import assert from "node:assert/strict";
import { withBrowserLock } from "../src/browser.js";

/**
 * Regression für den Parallel-Race vom 2026-12-13: Pi führt Tool-Calls
 * parallel aus; zwei gleichzeitige googleSearch()-Aufrufe teilten sich
 * denselben Chrome-Context → leeres SERP-Parsing. withBrowserLock()
 * serialisiert alle Suchläufe.
 */

test("withBrowserLock serialisiert überlappende Aufrufe", async () => {
	let active = 0;
	let maxActive = 0;

	const task = (id: number) => async () => {
		active++;
		maxActive = Math.max(maxActive, active);
		await new Promise((resolve) => setTimeout(resolve, 40 - id * 10)); // gestaffelt
		active--;
		return id;
	};

	const results = await Promise.all([
		withBrowserLock(task(1)),
		withBrowserLock(task(2)),
		withBrowserLock(task(3)),
	]);

	assert.deepEqual(results, [1, 2, 3]);
	assert.equal(maxActive, 1, "nie zwei Tasks gleichzeitig");
});

test("withBrowserLock gibt Fehler durch und blockiert die Chain nicht", async () => {
	// Nicht async-Pfeile (require-await): ohne await im Rümpfe wäre das async-
	// Keyword reines Rauschen — Promise.reject/resolve drücken es explizit aus.
	const failing = withBrowserLock(() => Promise.reject(new Error("kaputt")));
	const after = withBrowserLock(() => Promise.resolve("danach"));

	await assert.rejects(failing, /kaputt/);
	assert.equal(await after, "danach");
});