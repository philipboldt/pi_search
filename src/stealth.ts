import type { LaunchOptions } from "playwright";
import { pickHumanViewport } from "./human.js";

/**
 * Kombinierte Launch-/Context-Optionen (launchPersistentContext akzeptiert
 * beide in einem Objekt; extraHTTPHeaders ist dabei eine Context-Option).
 */
export interface StealthOptions extends Partial<LaunchOptions> {
	args: string[];
	ignoreDefaultArgs: string[];
	extraHTTPHeaders: Record<string, string>;
}

/**
 * Anti-Erkennungs-Grundausstattung (angelehnt an die Evasions-Module von
 * puppeteer-extra-plugin-stealth / playwright-stealth, adaptiert für
 * Playwright + Google):
 *
 *  - navigator.webdriver (CDP-Automation-Controlled-Flag)  -> undefined
 *  - window.chrome-Emulation (runtime, csi, loadTimes, app)
 *  - navigator.languages (passend zur DE-Locale)
 *  - navigator.vendor ("Google Inc.")
 *  - navigator.plugins (5 Einträge statt leerer Liste)
 *  - Permissions-API (konsistente Notification-Queries)
 *  - iframe.contentWindow (cross-origin-Fehler wie bei echtem Chrome)
 *  - Launch-Flags: --enable-automation raus, --disable-blink-features rein
 *  - Accept-Language-Header konsistent zur Locale (Consistency-Check)
 *
 * Kein aggressives Spoofing (WebGL/GPU/Media-Codecs bleiben echt, da der
 * Browser ein sichtbarer, realer Chrome auf echter Hardware ist – dort
 * stimmt das Reporting ohnehin).
 */

/** Launch-Args, die den Chrome „ungefärbt" starten. */
export const stealthLaunchArgs: string[] = [
	// Entfernt das Blink-Feature-Flag, das navigator.webdriver auf true setzt.
	"--disable-blink-features=AutomationControlled",
	// Kein „Chrome wird getestet"-Dialog / First-Run.
	"--no-first-run",
	"--no-default-browser-check",
	// Deutsche Chrome-Locale wie bei einem normalen DE-Nutzer.
	"--lang=de-DE",
];

/**
 * Standard-Launch-Optionen (viewport kommt vom Caller).
 * extraHTTPHeaders: Accept-Language muss zur Locale/navigator.languages
 * passen – Header-vs-JS-Mismatches sind ein klassischer Consistency-Check.
 */
export function stealthLaunchOptions(): StealthOptions {
	return {
		args: stealthLaunchArgs,
		ignoreDefaultArgs: ["--enable-automation"],
		extraHTTPHeaders: {
			"Accept-Language": "de-DE,de;q=0.9,en-US;q=0.8,en;q=0.7",
		},
	};
}

/**
 * Gemeinsame Launch-Optionen für den CDP-Broker (Daemon, tools/broker.ts)
 * UND den lokalen launchPersistentContext-Fallback (browser.ts): sichtbarer
 * Chrome (GOOGLESEARCH_HEADLESS=1 schaltet auf headless=new um), menschliche
 * Viewport-Größe, DE-Locale, Stealth-Args/Headers. Der Daemon hängt nur den
 * --remote-debugging-port dazu; browser.ts/Daemon wählen den Browser-Channel
 * selbst (erst echtes Chrome, dann Playwright-Chromium als Fallback).
 */
export function sharedLaunchOptions(): StealthOptions & {
	viewport: { width: number; height: number };
	locale: string;
} {
	const headless = ["1", "true"].includes(process.env.GOOGLESEARCH_HEADLESS ?? "");
	return {
		headless,
		viewport: pickHumanViewport(),
		locale: "de-DE",
		...stealthLaunchOptions(),
	};
}

/**
 * Init-Script (läuft vor jedem Seiten-Script): patcht die Fingerabdruck-
 * Punkte, die Google prüft. Reines JS, damit context.addInitScript() es
 * sauber serialisieren kann.
 */
export const stealthInitScript = `(() => {
	// 1) navigator.webdriver -> undefined (wichtigster Single-Bit-Check;
	//    echter Chrome ohne Automation liefert undefined, nicht false)
	Object.defineProperty(navigator, "webdriver", {
		get: () => undefined,
		configurable: true,
	});

	// 2) window.chrome-Emulation: bei echtem Chrome immer vorhanden
	//    (runtime, csi, loadTimes, app). Fehlend = automatisierter Kontext.
	if (!window.chrome) {
		window.chrome = {};
	}
	if (!window.chrome.runtime) {
		window.chrome.runtime = {};
	}
	if (!window.chrome.csi) {
		// csi(): Ladezeit-Messung wie in echtem Chrome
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

	// 3) Sprachen: leere/nicht-deutsche Liste wäre bei DE-Locale auffällig
	Object.defineProperty(navigator, "languages", {
		get: () => ["de-DE", "de", "en-US", "en"],
		configurable: true,
	});

	// 4) Vendor: jedes Chromium meldet "Google Inc." – konsistent halten
	Object.defineProperty(navigator, "vendor", {
		get: () => "Google Inc.",
		configurable: true,
	});

	// 5) Plugins: normaler Chrome meldet 5 PDF-Plugin-Einträge,
	//    Automation-Chrome meldet eine leere Liste.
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

	// 6) Permissions-API: notifications-Query konsistent machen
	//    (Automation liefert hier inkonsistente States).
	try {
		const originalQuery = window.navigator.permissions.query.bind(window.navigator.permissions);
		window.navigator.permissions.query = (parameters) =>
			parameters.name === "notifications"
				? Promise.resolve({ state: Notification.permission })
				: originalQuery(parameters);
	} catch {
		// permissions nicht verfügbar – egal
	}

	// 7) iframe.contentWindow: cross-origin-Zugriff wirft bei Playwright
	//    einen spezifischen SecurityError; bei echtem Chrome ist der
	//    contentWindow-Getter immer da. Prototype-Getter fixen.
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
		// Getter nicht patchbar – egal
	}
})();`;