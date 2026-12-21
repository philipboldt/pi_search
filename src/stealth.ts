import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import type { LaunchOptions } from "playwright";
import { config } from "./config.js";
import { pickHumanViewport } from "./human.js";

/**
  * Combined launch/context options (launchPersistentContext accepts
  * both in one object; extraHTTPHeaders is thereby a context option).
 */
export interface StealthOptions extends Partial<LaunchOptions> {
	args: string[];
	ignoreDefaultArgs: string[];
	extraHTTPHeaders: Record<string, string>;
	/**
	  * Context option (not typed in Playwright's LaunchOptions, but accepted by
	  * launchPersistentContext): UA override without a „HeadlessChrome"
	  * token, set ONLY in the headless branch (see sharedLaunchOptions).
	  * Playwright derives the client-hint metadata (sec-ch-ua) from it.
	 */
	userAgent?: string;
}

/**
  * Anti-detection basics (modeled on the evasion modules of
  * puppeteer-extra-plugin-stealth / playwright-stealth, adapted for
  * Playwright + Google):
 *
  *  - navigator.webdriver (CDP automation-controlled flag)  -> undefined
  *  - window.chrome emulation (runtime, csi, loadTimes, app)
  *  - navigator.languages (matching the DE locale)
  *  - navigator.vendor ("Google Inc.")
  *  - navigator.plugins (5 entries instead of empty list)
  *  - Permissions API (consistent notification queries)
  *  - iframe.contentWindow (cross-origin error like real Chrome)
  *  - Launch flags: --enable-automation out, --disable-blink-features in,
  *    DevToolsPrivacyUI + srgb color profile explicitly in
  *  - Accept-Language header consistent with the locale (consistency check)
  *  - Headless (default, GOOGLESEARCH_HEADLESS=0 switches to headed): UA-
  *    override without „HeadlessChrome" token + --window-size (see
  *    sharedLaunchOptions, H1 §4 P0/P2)
 *
  * No aggressive spoofing (WebGL/GPU/media codecs stay real, since the
  * browser is a visible, real Chrome on real hardware — there the
  * reporting is correct anyway).
 */

/** Launch args that start Chrome „ungefärbt" (both modes). */
const stealthLaunchArgs: string[] = [
	// Removes the Blink feature flag that sets navigator.webdriver to true.
	"--disable-blink-features=AutomationControlled",
	// No „Chrome is being tested" dialog / first run.
	"--no-first-run",
	"--no-default-browser-check",
	// German Chrome locale like a normal DE user.
	"--lang=de-DE",
	// Suppresses Google's „Allow remote debugging?" dialog/infobar
	// (Chrome ≥138): our broker hangs --remote-debugging-port on itself
	// (webaio-learned from the raw spawn).
	"--disable-features=DevToolsPrivacyUI",
	// Deterministic color values (canvas fingerprint consistency). Playwright
	// 1.66+ already ships the flag itself — explicit like webaio, so it
	// doesn't lose the fallback path (older Playwright-Chromium builds).
	"--force-color-profile=srgb",
];

// ---------------------------------------------------------------------------
// Chrome major detection (model: webaio bin/launch.mjs getChromeVersion)
// ---------------------------------------------------------------------------

/** Versioned Chrome subdirectory, e.g. „159.0.8154.58". */
const CHROME_VERSION_DIR_RE = /^\d{1,10}\.\d{1,10}\.\d{1,10}\.\d{1,10}$/;

/** Memoized major cache (null: not determinable; undefined: not yet). */
let chromeMajorCache: string | null | undefined;

/**
  * Major version of the installed real Chrome (without starting it).
 *
  * Primary path (webaio getChromeVersion): versioned subdirectory in the
  * Chrome application folder — Chrome always creates exactly one there
  * (update leftovers can leave older dirs → take the highest).
  * Fallback: `chrome --version` via execFileSync (macOS/Linux, where Chrome is
  * a CLI process; no shell string → no injection). null, if neither
  * folder scan nor --version works (then Playwright-Chromium
  * fallback without real Chrome → „136" like webaio).
 */
function getChromeMajor(): string | null {
	if (chromeMajorCache !== undefined) return chromeMajorCache;
	chromeMajorCache = detectChromeMajor();
	return chromeMajorCache;
}

function detectChromeMajor(): string | null {
		// Primary: versioned subdirectory (Windows install paths).
	const appDirs =
		process.platform === "win32"
			? [
					"C:/Program Files/Google/Chrome/Application",
					"C:/Program Files (x86)/Google/Chrome/Application",
			]
			: [];
	for (const appDir of appDirs) {
		let entries: string[];
		try {
			entries = fs.readdirSync(appDir);
		} catch {
			continue; // folder missing – try the next candidate
		}
		const versions = entries.filter((e) => CHROME_VERSION_DIR_RE.test(e));
		if (versions.length === 0) continue;
			// Highest version directory (newest update wins).
		const latest = versions.sort(compareVersionsDesc)[0];
			// noUncheckedIndexedAccess: the length check narrows no element.
		if (latest === undefined) continue;
		const major = latest.split(".")[0];
		if (major) return major;
	}

		// Fallback: `chrome --version` (macOS/Linux; execFileSync without shell).
	const candidates =
		process.platform === "darwin"
			? [
					"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
					"/Applications/Chromium.app/Contents/MacOS/Chromium",
			]
			: [
					"/usr/bin/google-chrome",
					"/usr/bin/google-chrome-stable",
					"/usr/bin/chromium-browser",
					"/usr/bin/chromium",
					"/snap/bin/chromium",
			];
	for (const chromePath of candidates) {
		if (!fs.existsSync(chromePath)) continue;
		try {
			const out = execFileSync(chromePath, ["--version"], {
				encoding: "utf8",
				timeout: 5_000,
			}).trim();
			const major = out.match(/(\d{1,10})\.\d{1,10}\.\d{1,10}/)?.[1];
			if (major !== undefined) return major;
		} catch {
					// binary not executable – try the next candidate
		}
	}
	return null;
}

/** Sort two dotted version strings numerically per segment, descending. */
function compareVersionsDesc(a: string, b: string): number {
	const pa = a.split(".").map(Number);
	const pb = b.split(".").map(Number);
	for (let i = 0; i < 4; i++) {
		if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pb[i] ?? 0) - (pa[i] ?? 0);
	}
	return 0;
}

/**
  * Platform token in the UA string per launch platform: the UA must not
  * contradict the platform of the launch args (navigator.platform reports
  * Win32 on Windows hosts → Windows UA; webaio hardcodes Windows, we derive
  * it so a Linux/macOS host doesn't get a foreign-platform UA).
 */
function uaPlatformToken(): string {
	switch (process.platform) {
		case "win32":
			return "Windows NT 10.0; Win64; x64";
		case "darwin":
			return "Macintosh; Intel Mac OS X 10_15_7";
		default:
			return "X11; Linux x86_64";
	}
}

/**
  * Headless UA without „HeadlessChrome" token (webaio style): headless Chrome
  * writes the token into navigator.userAgent AND into the HTTP header — the
  * cheapest detection check ever (Intoli/Arcjet). Major from the
  * Chrome installation folder (getChromeMajor), fallback „136".
 *
  * Sets sharedLaunchOptions() as Playwright CONTEXT option `userAgent`
  * (not as a raw --user-agent flag): Playwright derives the
  * userAgentMetadata from it → sec-ch-ua follows automatically (no
  * UA↔client-hint contradictions, H1 §4 P0).
 */
export function headlessUserAgent(): string {
	const major = getChromeMajor() ?? "136";
	return `Mozilla/5.0 (${uaPlatformToken()}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
}

/**
  * Standard launch options (viewport comes from the caller).
  * extraHTTPHeaders: Accept-Language must match the locale/navigator.languages
  * — header-vs-JS mismatches are a classic consistency check.
 */
function stealthLaunchOptions(): StealthOptions {
	return {
		args: stealthLaunchArgs,
		ignoreDefaultArgs: ["--enable-automation"],
		extraHTTPHeaders: {
			"Accept-Language": "de-DE,de;q=0.9,en-US;q=0.8,en;q=0.7",
		},
	};
}

/**
  * Common launch options for the CDP broker (daemon, tools/broker.ts)
  * AND the local launchPersistentContext fallback (browser.ts): Chrome
  * (default headless=new; GOOGLESEARCH_HEADLESS=0 switches back to
  * headed), human viewport size, DE locale, stealth args/headers. The daemon
  * only adds --remote-debugging-port; browser.ts/daemon choose the browser
  * channel themselves (real Chrome first, then Playwright-Chromium as fallback).
 *
  * Headless source: config.headless (parsed from process.env at module
  * load — see src/config.ts). Option `opts.headless` overrides it:
  * needed because tools/broker.ts reads the --headed/--headless flags only
  * AFTER module load (earlier the flag anchored in process.env and
  * sharedLaunchOptions read the env at call time).
 *
  * Headless hardening (H2, headless branch only):
  *  - UA override as context option (headlessUserAgent): removes the
  *    „HeadlessChrome" token from navigator.userAgent AND HTTP header;
  *    Playwright derives the client-hint metadata from it (sec-ch-ua).
  *    In headed mode the default UA is correct anyway → no override.
  *  - --window-size=1920,1080: sets viewport AND window geometry
  *    (headless=new); webaio style. H1 §4 P2: in headed mode the
  *    window manager delivers a plausible delta anyway → headed stays unchanged.
 */
export function sharedLaunchOptions(opts?: {
		/** Explicit headless override (e.g. daemon flag --headed/--headless). */
	headless?: boolean;
}): StealthOptions & {
		/** Decided launch mode (tools/broker.ts logs it). */
	headless: boolean;
	viewport: { width: number; height: number };
	locale: string;
} {
	// Headless is the default (H3 validation: production-ready); opt-out via
	// GOOGLESEARCH_HEADLESS=0/false (config.headless) resp. `broker -- --headed`.
	const headless = opts?.headless ?? config.headless;
	// satisfies: the inferred base shape must fulfill the full launch/context
	// interface before it flows into both return branches
	// (R7: type sharpness for the spread in the headless branch).
	const base = {
		headless,
		viewport: pickHumanViewport(),
		locale: "de-DE",
		...stealthLaunchOptions(),
	} satisfies StealthOptions & {
		headless: boolean;
		viewport: { width: number; height: number };
		locale: string;
	};
	if (!headless) return base;
	return {
		...base,
		userAgent: headlessUserAgent(),
		args: [...base.args, "--window-size=1920,1080"],
	};
}

/**
  * Init script (runs before every page script): patches the fingerprint
  * points Google checks. Pure JS, so context.addInitScript() can
  * serialize it cleanly.
 */
export const stealthInitScript = `(() => {
	// 1) navigator.webdriver -> undefined (the most important single-bit
	//    check; real Chrome without automation delivers undefined, not false)
	Object.defineProperty(navigator, "webdriver", {
		get: () => undefined,
		configurable: true,
	});

	// 2) window.chrome emulation: always present on real Chrome
	//    (runtime, csi, loadTimes, app). Missing = automated context.
	if (!window.chrome) {
		window.chrome = {};
	}
	if (!window.chrome.runtime) {
		window.chrome.runtime = {};
	}
	if (!window.chrome.csi) {
			// csi(): load-time measurement like in real Chrome
		window.chrome.csi = () => ({
			onloadT: String(Date.now()),
			startE: Math.round(performance.now()),
			pageT: String(Math.round(performance.now())),
			e: "chrome",
		});
	}
	if (!window.chrome.loadTimes) {
		window.chrome.loadTimes = () => ({
			commitLoad: () => performance.now() / 1000,
			requestTime: () => performance.now() / 1000,
			startLoadTime: () => performance.now() / 1000,
			wasFetchedViaServiceWorker: () => false,
			wasNpnNegotiated: () => true,
			npnNegotiatedProtocol: () => "h2",
			wasAlternateProtocolAvailable: () => false,
			connectionInfo: () => "h2",
		});
	}

	// 3) Languages: an empty/non-German list would stand out with DE locale
	Object.defineProperty(navigator, "languages", {
		get: () => ["de-DE", "de", "en-US", "en"],
		configurable: true,
	});

	// 4) Vendor: every Chromium reports "Google Inc." – keep consistent
	Object.defineProperty(navigator, "vendor", {
		get: () => "Google Inc.",
		configurable: true,
	});

	// 5) Plugins: normal Chrome reports 5 PDF plugin entries,
	//    automation Chrome reports an empty list.
	const mkPlugin = (name, filename, description) => {
		const plugin = { name, filename, description, length: 2 };
		plugin[0] = { type: "application/pdf", suffixes: "pdf", description };
		plugin[1] = { type: "text/pdf", suffixes: "pdf", description };
		return plugin;
	};
	const plugins = [
		mkPlugin("Chrome PDF Viewer", "internal-pdf-viewer", "Portable Document Format"),
		mkPlugin("Chromium PDF Viewer", "internal-pdf-viewer", "Portable Document Format"),
		mkPlugin("Microsoft Edge PDF Viewer", "internal-pdf-viewer", "Portable Document Format"),
		mkPlugin("JetBrains PDF Viewer", "internal-pdf-viewer", "Portable Document Format"),
		mkPlugin("PDF Viewer", "internal-pdf-viewer", "Portable Document Format"),
	];
	Object.defineProperty(navigator, "plugins", {
		get: () => plugins,
		configurable: true,
	});

	// 6) Permissions API: make notifications query consistent
	//    (automation delivers inconsistent states here).
	try {
		const originalQuery = window.navigator.permissions.query.bind(window.navigator.permissions);
		window.navigator.permissions.query = (parameters) =>
			parameters.name === "notifications"
				? Promise.resolve({ state: Notification.permission })
				: originalQuery(parameters);
	} catch {
			// permissions not available – doesn't matter
	}

	// 7) iframe.contentWindow: cross-origin access throws a specific
	//    SecurityError in Playwright; on real Chrome the contentWindow
	//    getter is always there. Fix prototype getters.
	try {
		const contentWindowDescriptor = Object.getOwnPropertyDescriptor(
			window.HTMLIFrameElement.prototype,
			"contentWindow",
		);
		if (contentWindowDescriptor && contentWindowDescriptor.get) {
			Object.defineProperty(window.HTMLIFrameElement.prototype, "contentWindow", {
				...contentWindowDescriptor,
				get() {
					try {
						return contentWindowDescriptor.get.call(this);
					} catch {
						return null;
					}
				},
			});
		}
	} catch {
			// getter not patchable – doesn't matter
	}
})();`;