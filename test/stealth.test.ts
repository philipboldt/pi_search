import { test } from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright";
import { headlessUserAgent, sharedLaunchOptions, stealthInitScript } from "../src/stealth.js";
import { config } from "../src/config.js";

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
		// Schmaler Struktur-Cast statt Record<string, any>: die Evaluate-Callbacks
		// werden typgestrippt und serialisiert, brauchen also nur korrekte Typen
		// node-seitig (no-unsafe-* sonst über jedes any-Member-access).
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
		const w = window as unknown as {
			chrome: {
				csi(): { e: string };
				loadTimes(): {
					npnNegotiatedProtocol(): string;
					connectionInfo(): string;
				};
			};
		};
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
// Seit R2 liest sharedLaunchOptions() den Modus aus config.headless (beim
// Modul-Load geparst); Env-Reload-Tests gehören in test/config.test.ts.
// Hier zählt der Override-Parameter opts.headless (Daemon-Flag-Pfad).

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

	// Opt-out wie GOOGLESEARCH_HEADLESS=0 (parity zum alten Env-Muster)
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
	// Installationsordner findet 159 (dieser Host); Fallback wäre 136.
	assert.ok(major === 136 || major >= 100, `Major unplausibel: ${major}`);
});