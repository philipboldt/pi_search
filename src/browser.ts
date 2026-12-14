import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { humanApproachAndClick, humanScroll, humanPause } from "./human.js";
import { PROFILE_DIR } from "./paths.js";
import { GoogleSearchError } from "./errors.js";
import { stealthInitScript, sharedLaunchOptions } from "./stealth.js";
import { isCaptchaUrl } from "./captcha.js";
import { CaptchaError } from "./errors.js";
import { ensureBroker, connectToBrokerBrowser } from "./broker.js";
import { searchLog } from "./log.js";

/**
 * Browser-Verwaltung: ein sichtbarer (nicht headless) Chrome mit eigenem
 * persistenten Profil.
 *
 * Broker-first (S2): Der Chrome gehört dem CDP-Broker-Daemon (tools/broker.ts,
 * src/broker.ts). getBrowserContext() stellt den Broker sicher und verbindet
 * sich per connectOverCDP() heran – jeder Prozess bekommt eine eigene
 * Verbindung, der Browser bleibt warm (18 parallele Suchen im selben
 * Chrome). Ist der Broker nicht erreichbar/spawnbar (Chrome fehlt, Port
 * belegt), greift der alte Pfad: lokaler launchPersistentContext in
 * diesem Prozess.
 *
 * Idle-Close-Semantik:
 *  - Client: closeBrowser()/Idle-Timer => bei CDP-Verbindung DISCONNECT
 *    (browser.close() löst die Verbindung, der Daemon-Browser bleibt warm).
 *  - Daemon: schließt den Browser wirklich (eigener Idle-Close ohne
 *    Client-Pages + SIGTERM/Disconnect-Shutdown).
 *
 * Anti-Erkennung:
 *  - Stealth-Launch-Args + Init-Script (navigator.webdriver etc.; beim
 *    CDP-Pfad PRO CLIENT – connectOverCDP teilt Init-Scripts nicht)
 *  - Warmup: ein frisches Profil landet zuerst auf der google-Startseite
 *    (Homepage-Besuch, Scroll, Consent) statt direkt auf /search –
 *    genau wie ein echter Nutzer beim ersten Mal.
 */

const IDLE_CLOSE_MS = 5 * 60_000; // 5 Minuten Inaktivität
const GOOGLE_HOME = "https://www.google.com/";

let context: BrowserContext | null = null;
/**
 * Browser-Handle, NUR wenn wir über den Broker verbunden sind: sein
 * .close() ist der Client-DISCONNECT (Daemon bleibt laufen). Beim lokalen
 * Fallback gehört der Browser dem eigenen Prozess → ctx.close().
 */
let connectedBrowser: Browser | null = null;
/**
 * Connect-Singleton gegen Race: mehrere gleichzeitige
 * getBrowserContext()-Aufrufe teilen sich EINE connect/launch-Promise,
 * sonst würde mehrfach connectet/gelauncht (gleiche Stil-Idee wie
 * withBrowserLock unten: eine Promise-Chain als Zustandswalze).
 */
let connecting: Promise<BrowserContext> | null = null;
let idleTimer: NodeJS.Timeout | null = null;
/**
 * Cold-Start-Flag (S3): true, wenn der aktuelle Browser frisch aufgesetzt
 * wurde – der Daemon wurde von ensureBroker() gerade erst gespawned
 * (cold:true) oder es griff der Local-Launch-Fallback. Warm = der Broker
 * lief schon, als die Verbindung aufgebaut wurde. Steuert in search.ts /
 * aiSearch.ts, ob throttleSearch() (8–25 s) überhaupt noch läuft: das
 * Rate-Limit schützt nur noch den Cold-Start, nicht jede einzelne Suche.
 */
let coldStart = false;

/**
 * War der aktuelle Browser ein Cold-Start (Broker-Spawn oder Local-
 * Launch-Fallback)? Nach closeBrowser() gilt der Wert als unbekannt
 * (false), bis wieder verbunden/gespawned wurde.
 */
export function brokerWasCold(): boolean {
	return coldStart;
}

/**
 * Fallback-Pfad (alter Codepfad): lokaler launchPersistentContext, wenn der
 * Broker nicht erreichbar/spawnbar ist. Identische Optionen wie der Daemon
 * via sharedLaunchOptions(); Retry bei Profil-Lock, dann Playwright-
 * Chromium statt echtem Chrome.
 */
async function launchContext(): Promise<BrowserContext> {
	// Echter Chrome, eigenes Profil für persistente Cookies/Consent.
	// Standard headless=new (produktionsreif validiert, H3); GOOGLESEARCH-
	// HEADLESS=0 schaltet auf sichtbar zurück (Experiment/Notausgang).
	const base = sharedLaunchOptions();

	/** Init-Script + Context fertig stellen. */
	async function finish(ctx: BrowserContext): Promise<BrowserContext> {
		// Stealth-Init-Script gilt für alle (zukünftigen) Seiten.
		await ctx.addInitScript(stealthInitScript);
		return ctx;
	}

	// Profil-Lock: hält ein anderes Chrome dieselbe .profile (z. B. ein
	// CLI-Start während der Extension-Chrome läuft), scheitert der Launch
	// sofort („Wird in einer aktuellen Browsersitzung geöffnet") –
	// einmal kurz warten und erneut versuchen.
	for (let attempt = 0; ; attempt++) {
		try {
			return await finish(
				await chromium.launchPersistentContext(PROFILE_DIR, { ...base, channel: "chrome" }),
			);
		} catch {
			if (attempt === 0) {
				await new Promise((resolve) => setTimeout(resolve, 5_000));
				continue;
			}
			// Fallback auf Playwright-Chromium, falls kein echtes Chrome installiert ist
			// oder es weiterhin gesperrt ist.
			try {
				return await finish(await chromium.launchPersistentContext(PROFILE_DIR, base));
			} catch {
				throw new GoogleSearchError(
					`Chrome konnte nicht gestartet werden – Profil vermutlich gesperrt ` +
						`(${PROFILE_DIR}). Läuft noch ein Chrome mit diesem Profil?`,
				);
			}
		}
	}
}

/**
 * Verbindungsherstellung: Broker-first – ensureBroker() (spawned ggf. den
 * Daemon) → connectToBrokerBrowser() → BrowserContext. Schlägt der Broker-
 * Pfad fehl (ensureBroker-Timeout, connectOverCDP-Fehler), fällt auf den
 * lokalen launchPersistentContext zurück.
 */
async function acquireContext(): Promise<BrowserContext> {
	try {
		const { url, cold } = await ensureBroker();
		const { browser, context: ctx } = await connectToBrokerBrowser(url);
		connectedBrowser = browser;
		// Cold-Information aus ensureBroker() hier verankern: die Suchaufrufe
		// fragen sie per brokerWasCold() ab, um throttleSearch() zu steuern.
		coldStart = cold;
		return ctx;
	} catch (err) {
		// Broker nicht erreichbar/spawnbar (Chrome fehlt, Port belegt,…):
		// alter Codepfad als Fallback – der lokale Browser gehört dann
		// diesem Prozess und closeBrowser() schließt ihn wirklich.
		searchLog(
			`[browser] CDP-Broker nicht verfügbar – Fallback auf lokalen Launch ` +
				`(${err instanceof Error ? err.message : String(err)})`,
		);
		// Local-Launch = eigener, frischer Browser = ebenfalls Cold-Start.
		coldStart = true;
		return await launchContext();
	}
}

/** Connect/launch-Promise mit Singleton-Schutz + Fehler-Reset. */
function connectOnce(): Promise<BrowserContext> {
	const pending = acquireContext().then(
		(ctx) => {
			context = ctx;
			// Auch bei Erfolg zurücksetzen: sonst hält die resolving-Promise
			// den (ggf. später toten) Context gefangen – nach closeBrowser()
			// (context=null) würde `connecting ?? connectOnce()` ihn einfach
			// wieder ausliefern, obwohl der Daemon-Browser längst gestorben ist.
			connecting = null;
			return ctx;
		},
		(err) => {
			// Chain zurücksetzen, damit ein späterer Aufrufer neu versuchen darf.
			connecting = null;
			throw err;
		},
	);
	connecting = pending;
	return pending;
}

/** Holt (oder erzeugt) die Browser-Context-Singleton (Broker-first). */
export async function getBrowserContext(): Promise<BrowserContext> {
	if (context) {
		// Server-seitiger Tod detection: stirbt der Daemon-Browser (Crash,
		// externer Kill, fremder CDP-Client mit Browser.close), bleibt der
		// gecachte Context trotzdem „gesetzt“ – der erste Zugriff (z. B.
		// ctx.cookies) würde nur werfen. isConnected() ist rein lokal und
		// deckt genau das ab → Singleton verwerfen und neu verbinden.
		if (connectedBrowser && !connectedBrowser.isConnected()) {
			context = null;
			connectedBrowser = null;
		} else {
			touchIdleClose();
			return context;
		}
	}
	// Race-Schutz: alle gleichzeitigen Aufrufer teilen sich dieselbe
	// connect-Promise – genau einmal connecten/launchen.
	const ctx = await (connecting ?? connectOnce());
	touchIdleClose();
	return ctx;
}

/** Neue Seite im bestehenden Browser öffnen. */
export async function newPage(): Promise<Page> {
	const ctx = await getBrowserContext();
	const page = await ctx.newPage();
	page.setDefaultTimeout(30_000);
	return page;
}

/**
 * Historie-Cookies (L9): Belege, dass das Profil Google schon kennt.
 * NID = das klassische Google-Session-Cookie; seit ca. 2025 wird es nach
 * „Alle ablehnen" (unser Consent-Weg) häufig NICHT mehr gesetzt – dann
 * übernimmt __Secure-ENID (ENID = verschlüsseltes NID) diese Rolle. SOCS
 * (gespeicherte Consent-Auswahl) und AEC gehören ebenfalls dazu: alle drei
 * überleben Jahre im persistenten Profil. Ein komplett frisches Profil hat
 * KEINES davon, ein gebrauchtes mindestens eines (NID/ENID sind die
 * eigentlichen Identitäts-Cookies; SOCS/AEC nur als Zusatz-Belege).
 */
const PROFILE_HISTORY_COOKIES = ["NID", "__Secure-ENID", "SOCS", "AEC"];

/**
 * Hat das Profil schon Google-Historie? Cookie-Check gegen google.com
 * (profileHasHistory(), s. o.): vorhanden ⇒ das Profil wurde schon benutzt,
 * fehlt ALLES ⇒ Frischprofil. Aus warmUpProfile() extrahiert (DRY, L9),
 * damit search.ts den Cold-Throttle am Profil-Zustand gaten kann, ohne das
 * ganze Warmup-Ritual auszulösen. Braucht eine laufende Verbindung
 * (getBrowserContext()).
 */
export async function profileHasHistory(): Promise<boolean> {
	const ctx = await getBrowserContext();
	const cookies = await ctx.cookies("https://www.google.com");
	return cookies.some((c) => PROFILE_HISTORY_COOKIES.includes(c.name));
}

/**
 * Warmup: Frisches Profil (keine Historie-Cookies, s. o.) zuerst auf der
 * google-Startseite vorbeibringen – Homepage laden, kurz lesen, Consent
 * bestätigen, Fenster zu. Erst danach beginnt die erste echte Suche. Ein
 * direkter Sprung auf /search mit Cold-Profil ist das stärkste Bot-Signal;
 * ein Homepage-Besuch vorher ist es nicht.
 */
export async function warmUpProfile(): Promise<void> {
	// Cookie-Check (L9): Historie-Cookie vorhanden ⇒ Profil hat Historie.
	if (await profileHasHistory()) return;

	const page = await newPage();
	try {
		await page.goto(GOOGLE_HOME, { waitUntil: "domcontentloaded" });
		await handleConsentPage(page);
		assertNoCaptchaUrl(page.url());
		// Kurze Lese-Phase, wie ein Mensch der kurz auf der Startseite steht.
		await humanPause(800, 2_000);
		await humanScroll(page);
		await humanPause(500, 1_500);
	} finally {
		await page.close().catch(() => {});
	}
}

/**
 * Cookie-/Consent-Banner erkennen und standgemäß bestätigen
 * (ein Klick wie bei einem normalen Besucher, kein Umgehen).
 *
 * Zwei Fälle:
 *  A) Klassischer Redirect auf consent.google.com
 *  B) Consent-MODAL direkt auf google.com ("Bevor Sie zu Google
 *     weitergehen") – Button liegt unten im Dialog, URL bleibt google.com.
 */
const CONSENT_REJECT_SELECTORS = [
	'button[aria-label*="ablehnen" i]',
	'button[aria-label*="reject" i]',
	'button:has-text("Alle ablehnen")',
	'button:has-text("Reject all")',
];
const CONSENT_ACCEPT_SELECTORS = [
	'button[aria-label*="akzeptieren" i]',
	'button[aria-label*="accept" i]',
	'button:has-text("Alle akzeptieren")',
	'button:has-text("Accept all")',
];

export async function handleConsentPage(page: Page): Promise<void> {
	const isConsentDomain = page.url().includes("consent.google.com");

	// Reject-Buttons zuerst (wie ein Besucher, der trackt), dann Accept als Fallback.
	const selectors = [...CONSENT_REJECT_SELECTORS, ...CONSENT_ACCEPT_SELECTORS];
	for (const sel of selectors) {
		const btn = page.locator(sel).first();
		if (!(await btn.isVisible().catch(() => false))) continue;

		// Menschliche Maus-Approach: scrollIntoView, Steps, Jitter, RoH-Klick.
		await humanApproachAndClick(page, sel);

		// Nach dem Klick: Redirect/Reload abwarten und prüfen, ob das
		// Banner weg ist (ein zweiter Klick darf nicht passieren).
		await page
			.waitForLoadState("domcontentloaded", { timeout: 10_000 })
			.catch(() => {});
		await page.waitForTimeout(500);

		if (isConsentDomain) {
			// Redirect-Flow: Google sollte zurück auf google.com geleitet haben.
			if (!page.url().includes("consent.google.com")) return;
		}
		// Modal-Flow: Button sollte jetzt weg sein; wenn nicht, nächste Wahl.
		if (!(await btn.isVisible().catch(() => false))) return;
	}
}

/** Captcha-URL-Erkennung (geteilt zwischen search.ts, aiSearch.ts, Warmup). */
export function assertNoCaptchaUrl(url: string): void {
	if (isCaptchaUrl(url)) {
		throw new CaptchaError();
	}
}

function touchIdleClose(): void {
	if (idleTimer) clearTimeout(idleTimer);
	idleTimer = setTimeout(() => void closeBrowser(), IDLE_CLOSE_MS);
	idleTimer.unref?.();
}

/**
 * Client-seitigen Browser loswerden (z. B. am Prozessende oder nach Idle).
 *
 * Semantik je nach Verbindungspfad:
 *  - Broker (connectedBrowser gesetzt): browser.close() ist der DISCONNECT –
 *    die CDP-Verbindung (und unsere Pages) verschwinden, der Daemon-Browser
 *    BLEIBT WARM. context.close() wäre hier falsch: bei connectOverCDP
 *    schließt es den Browser des Brokers nicht zuverlässig.
 *  - Lokaler Fallback: der Browser gehört diesem Prozess → ctx.close()
 *    beendet ihn wirklich.
 */
export async function closeBrowser(): Promise<void> {
	if (idleTimer) {
		clearTimeout(idleTimer);
		idleTimer = null;
	}
	const browser = connectedBrowser;
	const ctx = context;
	context = null;
	connectedBrowser = null;
	coldStart = false; // Beim nächsten Aufbau wird neu bewertet.
	if (browser) {
		try {
			await browser.close(); // Disconnect – Daemon bleibt laufen
		} catch {
			// bereits disconnected
		}
	} else if (ctx) {
		try {
			await ctx.close();
		} catch {
			// bereits geschlossen
		}
	}
}

/** Nach jeder Suche: Inaktivitäts-Timer neu starten. */
export function scheduleIdleClose(): void {
	touchIdleClose();
}

/**
 * Globale Serialisierung von Suchläufen: Pi führt Tool-Calls aus einer
 * Assistant-Nachricht standardmäßig PARALLEL aus. Zwei gleichzeitige
 * Aufrufe im selben Context würden sich gegenseitig stören (Symptom war
 * ein leer parsendes SERP).
 * Seit S6 nutzt googleSearch() den Lock NICHT mehr: jede Suche bekommt
 * eine eigene Page im (warmen) Broker-Context und der Connect-Singleton
 * schützt nur noch den Aufbau. Der Lock bleibt für Aufrufer, die sich
 * wirklich eine Suchphase pro Browser teilen lassen (aktuell: aiSearch).
 */
let lockChain: Promise<unknown> = Promise.resolve();
export function withBrowserLock<T>(fn: () => Promise<T>): Promise<T> {
	const run = lockChain.then(fn, fn);
	lockChain = run.catch(() => undefined);
	return run;
}
