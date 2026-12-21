import { test } from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright";
import { headlessUserAgent, sharedLaunchOptions, stealthInitScript } from "../src/stealth.js";
import { config } from "../src/config.js";

/**
 * Programmatic stealth verification (checklist: webdriver, plugins,
 * languages, vendor, chrome APIs). Runs headless against about:blank –
 * checks that the init script removes all automation markers.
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
		// Narrow structural cast instead of Record<string, any>: the evaluate
		// callbacks get type-stripped and serialized, so they only need correct
		// types node-side (no-unsafe-* would otherwise fire on any member access).
		const w = window as unknown as {
			navigator: {
				webdriver?: unknown;
				plugins: { length: number };
				languages: string[];
				vendor: string;
			};
			chrome?: { runtime?: unknown; csi?: unknown; loadTimes?: unknown };
		};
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

	// Same init script as in the persistent context.
	await context.addInitScript(stealthInitScript);
	const page = await context.newPage();
	await page.goto("about:blank");

	const fp = await readFingerprint(page);

	// Checklist:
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
		const w = window as unknown as {
			chrome: {
				csi(): { e: string };
				loadTimes(): {
					npnNegotiatedProtocol(): string;
					connectionInfo(): string;
				};
			};
		};
		// Functions must be called INSIDE evaluate
		// (page.evaluate serializes the result as JSON).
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

// ---------------------------------------------------------------------------
// H2: headless hardening (UA override, window-size, common flags)
// ---------------------------------------------------------------------------
// Since R2, sharedLaunchOptions() reads the mode from config.headless (parsed
// at module load); env-reload tests belong in test/config.test.ts.
// Here the override parameter opts.headless counts (daemon flag path).

test("Stealth H2: Default folgt config.headless — Headless: UA-Override + window-size", () => {
	const opts = sharedLaunchOptions();
	assert.equal(opts.headless, config.headless, "Default muss aus der Config kommen");
	if (config.headless) {
		assert.ok(opts.userAgent, "userAgent-Context-Option muss gesetzt sein");
		assert.ok(
			!opts.userAgent.includes("HeadlessChrome"),
			"UA darf keinen 'HeadlessChrome'-Token enthalten",
		);
		assert.ok(
			opts.args.includes("--window-size=1920,1080"),
			"headless bekommt --window-size=1920,1080",
		);
	}
});

test("Stealth H2: headless → UA-Override + window-size; headed (Opt-out) → beides weg", () => {
	const headless = sharedLaunchOptions({ headless: true });
	assert.equal(headless.headless, true);
	assert.ok(headless.userAgent, "userAgent-Context-Option muss gesetzt sein");
	assert.ok(
		!headless.userAgent.includes("HeadlessChrome"),
		"UA darf keinen 'HeadlessChrome'-Token enthalten",
	);
	assert.ok(
		headless.args.includes("--window-size=1920,1080"),
		"headless bekommt --window-size=1920,1080",
	);

	// Opt-out like GOOGLESEARCH_HEADLESS=0 (parity with the old env pattern)
	const headed = sharedLaunchOptions({ headless: false });
	assert.equal(headed.headless, false, "headed muss false sein");
	assert.equal(headed.userAgent, undefined, "headed: kein UA-Override");
	assert.ok(
		!headed.args.includes("--window-size=1920,1080"),
		"headed: kein window-size (Fensterränder vom Window-Manager)",
	);
});

test("Stealth H2: DevToolsPrivacyUI + srgb in beiden Modi", () => {
	for (const headless of [true, false]) {
		const { args } = sharedLaunchOptions({ headless });
		assert.ok(args.includes("--disable-features=DevToolsPrivacyUI"), "DevToolsPrivacyUI fehlt");
		assert.ok(args.includes("--force-color-profile=srgb"), "srgb-Color-Profil fehlt");
	}
});

test("Stealth H2: headlessUserAgent major-kompatibel (Install-Ordner oder Fallback 136)", () => {
	const ua = headlessUserAgent();
	const m = ua.match(/Chrome\/(\d{1,10})\.0\.0\.0/);
	assert.ok(m, "UA muss Chrome/<major>.0.0.0 enthalten");
	const major = Number(m[1]);
	// Install folder finds 159 (this host); fallback would be 136.
	assert.ok(major === 136 || major >= 100, `Major unplausibel: ${major}`);
});