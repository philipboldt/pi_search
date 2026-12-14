import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import type { LaunchOptions } from "playwright";
import { config } from "./config.js";
import { pickHumanViewport } from "./human.js";

/**
 * Kombinierte Launch-/Context-Optionen (launchPersistentContext akzeptiert
 * beide in einem Objekt; extraHTTPHeaders ist dabei eine Context-Option).
 */
export interface StealthOptions extends Partial<LaunchOptions> {
	args: string[];
	ignoreDefaultArgs: string[];
	extraHTTPHeaders: Record<string, string>;
	/**
	 * Context-Option (nicht in Playwrights LaunchOptions typisiert, aber von
	 * launchPersistentContext akzeptiert): UA-Override ohne „HeadlessChrome"-
	 * Token, NUR im Headless-Zweig gesetzt (s. sharedLaunchOptions). Playwright
	 * leitet die Client-Hint-Metadata (sec-ch-ua) daraus ab.
	 */
	userAgent?: string;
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
 *  - Launch-Flags: --enable-automation raus, --disable-blink-features rein,
 *    DevToolsPrivacyUI + srgb-Color-Profil explizit rein
 *  - Accept-Language-Header konsistent zur Locale (Consistency-Check)
 *  - Headless (Default, GOOGLESEARCH_HEADLESS=0 schaltet auf headed): UA-
 *    Override ohne „HeadlessChrome"-Token + --window-size (s.
 *    sharedLaunchOptions, H1 §4 P0/P2)
 *
 * Kein aggressives Spoofing (WebGL/GPU/Media-Codecs bleiben echt, da der
 * Browser ein sichtbarer, realer Chrome auf echter Hardware ist – dort
 * stimmt das Reporting ohnehin).
 */

/** Launch-Args, die den Chrome „ungefärbt" starten (beide Modi). */
const stealthLaunchArgs: string[] = [
	// Entfernt das Blink-Feature-Flag, das navigator.webdriver auf true setzt.
	"--disable-blink-features=AutomationControlled",
	// Kein „Chrome wird getestet"-Dialog / First-Run.
	"--no-first-run",
	"--no-default-browser-check",
	// Deutsche Chrome-Locale wie bei einem normalen DE-Nutzer.
	"--lang=de-DE",
	// Unterdrückt Googles „Remote debugging erlauben?"-Dialog/Infobar
	// (Chrome ≥138): unser Broker hängt --remote-debugging-port selbst dran
	// (webaio-Learned aus dem Raw-Spawn).
	"--disable-features=DevToolsPrivacyUI",
	// Deterministische Farbwerte (Canvas-Fingerprint-Konsistenz). Playwright
	// 1.66+ fährt das Flag bereits selbst mit – explizit wie webaio, damit
	// es den Fallback-Pfad (Playwright-Chromium älterer Builds) nicht verliert.
	"--force-color-profile=srgb",
];

// ---------------------------------------------------------------------------
// Chrome-Major-Ermittlung (Vorbild webaio bin/launch.mjs getChromeVersion)
// ---------------------------------------------------------------------------

/** Versioniertes Chrome-Subverzeichnis, z. B. „159.0.8154.58". */
const CHROME_VERSION_DIR_RE = /^\d{1,10}\.\d{1,10}\.\d{1,10}\.\d{1,10}$/;

/** Memoisierter Major-Cache (null: nicht ermittelbar; undefined: noch nicht). */
let chromeMajorCache: string | null | undefined;

/**
 * Major-Version des installierten echten Chrome (ohne ihn zu starten).
 *
 * Primärweg (webaio getChromeVersion): versioniertes Subverzeichnis im
 * Chrome-Application-Ordner – Chrome legt dort immer genau eines an
 * (Update-Reste können ältere dirs hinterlassen → höchstes nehmen).
 * Fallback: `chrome --version` per execFileSync (macOS/Linux, wo Chrome ein
 * CLI-Prozess ist; kein Shell-String → keine Injection). null, wenn weder
 * Ordner-Lesart noch --version funktionieren (dann Playwright-Chromium-
 * Fallback ohne echtes Chrome → „136" wie webaio).
 */
function getChromeMajor(): string | null {
	if (chromeMajorCache !== undefined) return chromeMajorCache;
	chromeMajorCache = detectChromeMajor();
	return chromeMajorCache;
}

function detectChromeMajor(): string | null {
	// Primär: versioniertes Subverzeichnis (Windows-Installationspfade).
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
			continue; // Ordner fehlt – nächsten Kandidaten versuchen
		}
		const versions = entries.filter((e) => CHROME_VERSION_DIR_RE.test(e));
		if (versions.length === 0) continue;
		// Höchstes Version-Verzeichnis (neuestes Update gewinnt).
		const latest = versions.sort(compareVersionsDesc)[0];
		// noUncheckedIndexedAccess: der Length-Check narrowed kein Element.
		if (latest === undefined) continue;
		const major = latest.split(".")[0];
		if (major) return major;
	}

	// Fallback: `chrome --version` (macOS/Linux; execFileSync ohne Shell).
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
			// Binary nicht ausführbar – nächsten Kandidaten versuchen
		}
	}
	return null;
}

/** Zwei Dotted-Version-Strings numerisch pro Segment absteigend sortieren. */
function compareVersionsDesc(a: string, b: string): number {
	const pa = a.split(".").map(Number);
	const pb = b.split(".").map(Number);
	for (let i = 0; i < 4; i++) {
		if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pb[i] ?? 0) - (pa[i] ?? 0);
	}
	return 0;
}

/**
 * Plattform-Token im UA-String je nach Launch-Plattform: der UA darf nicht
 * der Plattform der Launch-Args widersprechen (navigator.platform meldet
 * Win32 auf Windows-Hosts → Windows-UA; webaio hardcodet Windows, wir leiten
 * ab, damit ein Linux/macOS-Host keinen Fremd-Plattform-UA bekommt).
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
 * Headless-UA ohne „HeadlessChrome"-Token (webaio-Bauart): Headless-Chrome
 * schreibt den Token in navigator.userAgent UND in den HTTP-Header – der
 * billigste Detection-Check überhaupt (Intoli/Arcjet). Major aus dem
 * Chrome-Installationsordner (getChromeMajor), Fallback „136".
 *
 * Setzt sharedLaunchOptions() als Playwright-CONTEXT-Option `userAgent`
 * (nicht als rohes --user-agent-Flag): Playwright leitet daraus die
 * userAgentMetadata ab → sec-ch-ua zieht automatisch nach (keine
 * UA↔Client-Hint-Widersprüche, H1 §4 P0).
 */
export function headlessUserAgent(): string {
	const major = getChromeMajor() ?? "136";
	return `Mozilla/5.0 (${uaPlatformToken()}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
}

/**
 * Standard-Launch-Optionen (viewport kommt vom Caller).
 * extraHTTPHeaders: Accept-Language muss zur Locale/navigator.languages
 * passen – Header-vs-JS-Mismatches sind ein klassischer Consistency-Check.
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
 * Gemeinsame Launch-Optionen für den CDP-Broker (Daemon, tools/broker.ts)
 * UND den lokalen launchPersistentContext-Fallback (browser.ts): Chrome
 * (Standard headless=new; GOOGLESEARCH_HEADLESS=0 schaltet auf headed
 * zurück), menschliche Viewport-Größe, DE-Locale, Stealth-Args/Headers. Der Daemon hängt nur den
 * --remote-debugging-port dazu; browser.ts/Daemon wählen den Browser-Channel
 * selbst (erst echtes Chrome, dann Playwright-Chromium als Fallback).
 *
 * Headless-Quelle: config.headless (beim Modul-Load aus process.env
 * geparst – s. src/config.ts). Option `opts.headless` überschreibt das:
 * nötig, weil tools/broker.ts die --headed/--headless-Flags erst NACH
 * dem Modul-Load liest (früher verankerte das Flag in process.env und
 * sharedLaunchOptions las die Env zur Aufrufzeit).
 *
 * Headless-Härtung (H2, nur im Headless-Zweig):
 *  - UA-Override als Context-Option (headlessUserAgent): entfernt den
 *    „HeadlessChrome"-Token aus navigator.userAgent UND HTTP-Header;
 *    Playwright leitet die Client-Hint-Metadata daraus ab (sec-ch-ua).
 *    Im Headed-Modus stimmt der Default-UA ohnehin → kein Override.
 *  - --window-size=1920,1080: setzt Viewport UND Fenster-Geometrie
 *    (headless=new); webaio-Bauart. H1 §4 P2: im Headed-Modus liefert der
 *    Window-Manager eh plausibles Delta →headed bleibt unverändert.
 */
export function sharedLaunchOptions(opts?: {
	/** Expliziter Headless-Override (z. B. Daemon-Flag --headed/--headless). */
	headless?: boolean;
}): StealthOptions & {
	/** Entschiedener Launch-Modus (tools/broker.ts loggt ihn). */
	headless: boolean;
	viewport: { width: number; height: number };
	locale: string;
} {
	// Headless ist Default (H3-Validierung: produktionsreif); Opt-out via
	// GOOGLESEARCH_HEADLESS=0/false (config.headless) bzw. `broker -- --headed`.
	const headless = opts?.headless ?? config.headless;
	// satisfies: die inferierte Basis-Form muss die volle Launch-/Context-
	// Schnittstelle erfüllen, bevor sie in beide Rückgabe-Zweige fließt
	// (R7: Typ-Schärfe für den Spread in den Headless-Zweig).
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