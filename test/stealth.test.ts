import { test } from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright";
import { headlessUserAgent, sharedLaunchOptions, stealthInitScript } from "../src/stealth.js";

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

// ---------------------------------------------------------------------------
// H2: Headless-Härtung (UA-Override, window-size, Common-Flags)
// ---------------------------------------------------------------------------

/** GOOGLESEARCH_HEADLESS temporär setzen/resetzen (Env-Restore). */
function withHeadlessEnv(value: string | undefined, fn: () => void): void {
	const saved = process.env.GOOGLESEARCH_HEADLESS;
	try {
		if (value === undefined) delete process.env.GOOGLESEARCH_HEADLESS;
		else process.env.GOOGLESEARCH_HEADLESS = value;
		fn();
	} finally {
		if (saved === undefined) delete process.env.GOOGLESEARCH_HEADLESS;
		else process.env.GOOGLESEARCH_HEADLESS = saved;
	}
}

test("Stealth H2: Headless bekommt UA-Override ohne 'HeadlessChrome' + window-size", () => {
	withHeadlessEnv("1", () => {
		const opts = sharedLaunchOptions();
		assert.equal(opts.headless, true, "headless muss true sein");
		assert.ok(opts.userAgent, "userAgent-Context-Option muss gesetzt sein");
		assert.ok(
			!opts.userAgent!.includes("HeadlessChrome"),
			"UA darf keinen 'HeadlessChrome'-Token enthalten",
		);
		assert.match(
			opts.userAgent!,
			/AppleWebKit\/537\.36 \(KHTML, like Gecko\) Chrome\/\d{1,3}\.0\.0\.0 Safari\/537\.36$/,
			"UA-Format wie webaio (Chrome/<major>.0.0.0)",
		);
		assert.ok(
			opts.args.includes("--window-size=1920,1080"),
			"headless bekommt --window-size=1920,1080",
		);
	});
});

test("Stealth H2: Headed bleibt UA-frei (kein Override nötig)", () => {
	withHeadlessEnv(undefined, () => {
		const opts = sharedLaunchOptions();
		assert.equal(opts.headless, false, "headless muss false sein");
		assert.equal(opts.userAgent, undefined, "headed: kein UA-Override");
		assert.ok(
			!opts.args.includes("--window-size=1920,1080"),
			"headed: kein window-size (Fensterränder vom Window-Manager)",
		);
	});
});

test("Stealth H2: DevToolsPrivacyUI + srgb in beiden Modi", () => {
	for (const headless of ["1", undefined]) {
		withHeadlessEnv(headless, () => {
			const { args } = sharedLaunchOptions();
			assert.ok(args.includes("--disable-features=DevToolsPrivacyUI"), "DevToolsPrivacyUI fehlt");
			assert.ok(args.includes("--force-color-profile=srgb"), "srgb-Color-Profil fehlt");
		});
	}
});

test("Stealth H2: headlessUserAgent major-kompatibel (Install-Ordner oder Fallback 136)", () => {
	const ua = headlessUserAgent();
	const m = ua.match(/Chrome\/(\d{1,10})\.0\.0\.0/);
	assert.ok(m, "UA muss Chrome/<major>.0.0.0 enthalten");
	const major = Number(m[1]);
	// Installationsordner findet 159 (dieser Host); Fallback wäre 136.
	assert.ok(major === 136 || major >= 100, `Major unplausibel: ${major}`);
});