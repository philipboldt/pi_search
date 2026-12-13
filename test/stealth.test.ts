import { test } from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright";
import { stealthInitScript } from "../src/stealth.js";

/**
 * Programmatische Stealth-Verifikation (Checkliste: webdriver, plugins,
 * languages, vendor, chrome-APIs). Läuft headless gegen about:blank –
 * prüft, dass das Init-Script alle Automation-Marker entfernt.
 */

interface Fingerprint {
	webdriver: unknown;
	pluginsLength: number;
	languages: string[];
	vendor: string;
	hasChrome: boolean;
	hasChromeRuntime: boolean;
	hasChromeCsi: boolean;
	hasChromeLoadTimes: boolean;
}

async function readFingerprint(page: import("playwright").Page): Promise<Fingerprint> {
	return page.evaluate(() => {
		const w = window as unknown as Record<string, any>;
		return {
			webdriver: w.navigator.webdriver,
			pluginsLength: w.navigator.plugins.length,
			languages: [...w.navigator.languages],
			vendor: w.navigator.vendor,
			hasChrome: "chrome" in w,
			hasChromeRuntime: !!w.chrome?.runtime,
			hasChromeCsi: !!w.chrome?.csi,
			hasChromeLoadTimes: !!w.chrome?.loadTimes,
		};
	});
}

test("Stealth: Init-Script patcht alle Automation-Marker", async (t) => {
	const browser = await chromium.launch({ headless: true });
	const context = await browser.newContext();
	t.after(() => browser.close());

	// Gleiches Init-Script wie im persistenten Context.
	await context.addInitScript(stealthInitScript);
	const page = await context.newPage();
	await page.goto("about:blank");

	const fp = await readFingerprint(page);

	// Checkliste:
	assert.equal(fp.webdriver, undefined, "navigator.webdriver muss undefined sein");
	assert.ok(fp.pluginsLength > 0, "navigator.plugins.length muss > 0 sein");
	assert.ok(fp.languages.length > 0, "navigator.languages darf nicht leer sein");
	assert.equal(fp.vendor, "Google Inc.", "navigator.vendor muss 'Google Inc.' sein");
	assert.ok(fp.hasChrome, "window.chrome muss existieren");
	assert.ok(fp.hasChromeRuntime, "chrome.runtime muss existieren");
	assert.ok(fp.hasChromeCsi, "chrome.csi muss existieren");
	assert.ok(fp.hasChromeLoadTimes, "chrome.loadTimes muss existieren");
});

test("Stealth: chrome.csi/loadTimes liefern plausible Werte", async (t) => {
	const browser = await chromium.launch({ headless: true });
	const context = await browser.newContext();
	t.after(() => browser.close());
	await context.addInitScript(stealthInitScript);
	const page = await context.newPage();
	await page.goto("about:blank");

	const values = await page.evaluate(() => {
		const w = window as unknown as Record<string, any>;
		// Functions müssen INNERHALB von evaluate aufgerufen werden
		// (page.evaluate serialisiert das Ergebnis als JSON).
		return {
			csi: w.chrome.csi(),
			npnNegotiatedProtocol: w.chrome.loadTimes().npnNegotiatedProtocol(),
			connectionInfo: w.chrome.loadTimes().connectionInfo(),
		};
	});
	assert.ok(values.csi && values.csi.e === "chrome", "csi().e muss 'chrome' sein");
	assert.equal(values.npnNegotiatedProtocol, "h2", "loadTimes: Protocol h2");
	assert.equal(values.connectionInfo, "h2", "loadTimes: connectionInfo h2");
});