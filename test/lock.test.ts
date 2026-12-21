import { test } from "node:test";
import assert from "node:assert/strict";
import { withBrowserLock } from "../src/browser.js";

/**
 * Regression for the parallel race of 2026-12-13: Pi executes tool calls
 * in parallel; two concurrent googleSearch() calls shared the same Chrome
 * context → empty SERP parsing. withBrowserLock() serializes all search
 * runs.
 */

test("withBrowserLock serialisiert überlappende Aufrufe", async () => {
	let active = 0;
	let maxActive = 0;

	const task = (id: number) => async () => {
		active++;
		maxActive = Math.max(maxActive, active);
		await new Promise((resolve) => setTimeout(resolve, 40 - id * 10)); // staggered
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
	// Not async arrows (require-await): without an await in the body the async
	// keyword would be pure noise — Promise.reject/resolve express it explicitly.
	const failing = withBrowserLock(() => Promise.reject(new Error("kaputt")));
	const after = withBrowserLock(() => Promise.resolve("danach"));

	await assert.rejects(failing, /kaputt/);
	assert.equal(await after, "danach");
});