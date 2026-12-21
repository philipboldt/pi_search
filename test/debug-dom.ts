/**
 * DOM diagnosis: dumps the SERP structure so the parser can be adapted to
 * the current Google DOM.
 *
 * Offline-first: uses the newest stored snapshot from .cache/google/
 * (headless, no Google visit). With --live I force a real visit.
 *
 *   npx tsx test/debug-dom.ts ["query"] [--live]
 */
import { chromium } from "playwright";
import { newPage, handleConsentPage, closeBrowser } from "../src/browser.js";
import { latestSnapshotHtml, saveSnapshot } from "../src/persist.js";

const args = process.argv.slice(2);
const live = args.includes("--live");
const query = args.find((a) => !a.startsWith("--")) ?? "Playwright Browser Automation";

/** Structure diagnosis of a SERP page (runs inside page.evaluate). */
function diagnose() {
	const anchors = [...document.querySelectorAll("a[href]")];
	const withH3 = anchors.filter((a) => a.querySelector("h3"));
	const l3 = [...document.querySelectorAll('[role="heading"][aria-level="3"]')];
	const sample = anchors
		.filter((a) => /wikipedia|github|playwright/i.test(a.getAttribute("href") || ""))
		.slice(0, 4)
		.map((a) => ({
			href: (a.getAttribute("href") || "").slice(0, 120),
			hasH3: !!a.querySelector("h3"),
			html: a.outerHTML.slice(0, 250),
		}));
	return {
		url: location.href.slice(0, 100),
		anchorCount: anchors.length,
		h3Count: document.querySelectorAll("h3").length,
		aWithH3: withH3.length,
		roleHeadingL3: l3.length,
		l3Sample: l3.slice(0, 3).map((e) => e.outerHTML.slice(0, 200)),
		rso: !!document.querySelector("#rso"),
		search: !!document.querySelector("#search"),
		sample,
	};
}

if (!live) {
	const snapshot = await latestSnapshotHtml(query);
	if (snapshot) {
		console.log(`[offline] Snapshot: ${snapshot}`);
		const browser = await chromium.launch({ headless: true });
		const page = await browser.newPage();
		await page.setContent(await (await import("node:fs/promises")).readFile(snapshot, "utf8"));
		console.log(JSON.stringify(await page.evaluate(diagnose), null, 2));
		await browser.close();
		process.exit(0);
	}
	console.log("[offline] Kein Snapshot gefunden – live-Besuch…");
}

const page = await newPage();
try {
	const url = `https://www.google.com/search?q=${encodeURIComponent(query)}&hl=de&num=20`;
	await page.goto(url, { waitUntil: "domcontentloaded" });
	await handleConsentPage(page);
	await page.waitForSelector("#search, #rso", { timeout: 20_000 }).catch(() => {});
	await page.waitForTimeout(3_000);
	// Save the live visit as a snapshot → further iteration works offline.
	void (await saveSnapshot(query, await page.content()));
	console.log(JSON.stringify(await page.evaluate(diagnose), null, 2));
} finally {
	await page.close().catch(() => {});
	await closeBrowser();
}