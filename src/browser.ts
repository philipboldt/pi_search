import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { humanApproachAndClick, humanScroll, humanPause } from "./human.js";
import { PROFILE_DIR } from "./paths.js";
import { GoogleSearchError } from "./errors.js";
import { stealthInitScript, sharedLaunchOptions } from "./stealth.js";
import { isCaptchaUrl } from "./captcha.js";
import { CaptchaError } from "./errors.js";
import { ensureBroker, connectToBrokerBrowser } from "./broker.js";
import { searchLog } from "./log.js";
import { setBrokerWasCold, armIdleClose, clearIdleClose } from "./state.js";

// Cold-start flag re-export (R6, like the deferred re-export in R3): the
// state lives in state.ts — search.ts/aiSearch.ts (and future tools)
// may keep importing it from here.
export { brokerWasCold } from "./state.js";

/**
  * Browser management: one visible (non-headless) Chrome with its own
  * persistent profile.
 *
  * Broker-first (S2): the Chrome belongs to the CDP broker daemon (tools/broker.ts,
  * src/broker.ts). getBrowserContext() ensures the broker and connects
  * via connectOverCDP() — every process gets its own
  * connection, the browser stays warm (18 parallel searches in the same
  * Chrome). If the broker is not reachable/spawnable (Chrome missing, port
  * occupied), the old path kicks in: local launchPersistentContext in
  * this process.
 *
  * Idle-close semantics:
  *  - Client: closeBrowser()/idle timer => DISCONNECT on CDP connection
  *    (browser.close() tears down the connection, the daemon browser stays warm).
  *  - Daemon: closes the browser for real (own idle close without
  *    client pages + SIGTERM/disconnect shutdown).
 *
  * Anti-detection:
  *  - Stealth launch args + init script (navigator.webdriver etc.; on the
  *    CDP path PER CLIENT — connectOverCDP doesn't share init scripts)
  *  - Warmup: a fresh profile lands first on the Google homepage
  *    (homepage visit, scroll, consent) instead of directly on /search —
  *    exactly like a real user the first time.
 */

const IDLE_CLOSE_MS = 5 * 60_000; // 5 minutes of inactivity
const GOOGLE_HOME = "https://www.google.com/";

let context: BrowserContext | null = null;
/**
  * Browser handle, ONLY when we are connected via the broker: its
  * .close() is the client DISCONNECT (daemon keeps running). On the local
  * fallback the browser belongs to the own process → ctx.close().
 */
let connectedBrowser: Browser | null = null;
/**
  * Connect singleton against races: several concurrent
  * getBrowserContext() calls share ONE connect/launch promise,
  * otherwise multiple connects/launches would happen (same style idea as
  * withBrowserLock below: a promise chain as state carrier).
 */
let connecting: Promise<BrowserContext> | null = null;
// Idle-close timer handle + cold-start flag (S3) live since R6 in
// state.ts (module state with test reset) — browser.ts stays the owner of
// the schedule logic (IDLE_CLOSE_MS, closeBrowser closure) and of the flag
// (acquireContext sets it, closeBrowser drops it).

/**
  * Fallback path (old code path): local launchPersistentContext, when the
  * broker is not reachable/spawnable. Identical options as the daemon
  * via sharedLaunchOptions(); retry on profile lock, then Playwright-
  * Chromium instead of real Chrome.
 */
async function launchContext(): Promise<BrowserContext> {
		// Real Chrome, own profile for persistent cookies/consent.
		// Default headless=new (validated production-ready, H3); GOOGLESEARCH-
		// HEADLESS=0 switches back to visible (experiment/emergency exit).
	const base = sharedLaunchOptions();

		/** Provide init script + context. */
	async function finish(ctx: BrowserContext): Promise<BrowserContext> {
			// Stealth init script applies to all (future) pages.
		await ctx.addInitScript(stealthInitScript);
		return ctx;
	}

	// Profile lock: if another Chrome holds the same .profile (e.g. a
	// CLI start while the extension Chrome runs), the launch fails
	// immediately („Wird in einer aktuellen Browsersitzung geöffnet") —
	// wait briefly once and try again.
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
					// Fallback to Playwright-Chromium if no real Chrome is installed
					// or it is still locked.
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
  * Connection establishment: broker-first — ensureBroker() (spawns the
  * daemon if needed) → connectToBrokerBrowser() → BrowserContext. If the
  * broker path fails (ensureBroker timeout, connectOverCDP error), it falls
  * back to the local launchPersistentContext.
 */
async function acquireContext(): Promise<BrowserContext> {
	try {
		const { url, cold } = await ensureBroker();
		const { browser, context: ctx } = await connectToBrokerBrowser(url);
		connectedBrowser = browser;
			// Anchor cold information from ensureBroker() here: the search calls
			// query it via brokerWasCold() to steer throttleSearch().
		setBrokerWasCold(cold);
		return ctx;
	} catch (err) {
			// Broker not reachable/spawnable (Chrome missing, port occupied,…):
			// old code path as fallback — the local browser then belongs
			// to this process and closeBrowser() really closes it.
		searchLog(
			`[browser] CDP-Broker nicht verfügbar – Fallback auf lokalen Launch ` +
				`(${err instanceof Error ? err.message : String(err)})`,
		);
			// Local launch = own, fresh browser = also cold start.
		setBrokerWasCold(true);
		return await launchContext();
	}
}

/** Connect/launch promise with singleton guard + error reset. */
function connectOnce(): Promise<BrowserContext> {
	const pending = acquireContext().then(
		(ctx) => {
			context = ctx;
					// Reset on success too: otherwise the resolving promise
					// holds the (possibly later dead) context captive — after
					// closeBrowser() (context=null) `connecting ?? connectOnce()`
					// would simply hand it out again, although the daemon browser is long dead.
			connecting = null;
			return ctx;
		},
		(err) => {
					// Reset the chain so a later caller may retry.
			connecting = null;
			throw err;
		},
	);
	connecting = pending;
	return pending;
}

/** Fetches (or creates) the browser context singleton (broker-first). */
export async function getBrowserContext(): Promise<BrowserContext> {
	if (context) {
			// Server-side death detection: if the daemon browser dies (crash,
			// external kill, foreign CDP client with browser.close), the
			// cached context still stays „set" — the first access (e.g.
			// ctx.cookies) would just throw. isConnected() is purely local and
			// covers exactly that → drop the singleton and reconnect.
		if (connectedBrowser && !connectedBrowser.isConnected()) {
			context = null;
			connectedBrowser = null;
		} else {
			touchIdleClose();
			return context;
		}
	}
	// Race guard: all concurrent callers share the same
	// connect promise — connect/launch exactly once.
	const ctx = await (connecting ?? connectOnce());
	touchIdleClose();
	return ctx;
}

/** Open a new page in the existing browser. */
export async function newPage(): Promise<Page> {
	const ctx = await getBrowserContext();
	const page = await ctx.newPage();
	page.setDefaultTimeout(30_000);
	return page;
}

/**
  * History cookies (L9): evidence that the profile knows Google already.
  * NID = the classic Google session cookie; since ~2025 it is often NO
  * longer set after „Alle ablehnen" (our consent path) — then
  * __Secure-ENID (ENID = encrypted NID) takes over that role. SOCS
  * (saved consent choice) and AEC belong as well: all three
  * survive years in the persistent profile. A completely fresh profile has
  * NONE of them, a used one at least one (NID/ENID are the
  * actual identity cookies; SOCS/AEC only as extra evidence).
 */
const PROFILE_HISTORY_COOKIES = ["NID", "__Secure-ENID", "SOCS", "AEC"];

/**
  * Does the profile have Google history yet? Cookie check against google.com
  * (profileHasHistory(), see above): present ⇒ the profile was used already,
  * ALL missing ⇒ fresh profile. Extracted from warmUpProfile() (DRY, L9),
  * so search.ts can gate the cold throttle on the profile state without
  * triggering the whole warmup ritual. Needs a running connection
  * (getBrowserContext()).
 */
export async function profileHasHistory(): Promise<boolean> {
	const ctx = await getBrowserContext();
	const cookies = await ctx.cookies("https://www.google.com");
	return cookies.some((c) => PROFILE_HISTORY_COOKIES.includes(c.name));
}

/**
  * Warmup: bring a fresh profile (no history cookies, see above) past the
  * Google homepage first — load homepage, read briefly, confirm consent,
  * close window. Only after that does the first real search begin. A
  * direct jump to /search with a cold profile is the strongest bot signal;
  * a homepage visit beforehand is not.
 */
export async function warmUpProfile(): Promise<void> {
		// Cookie check (L9): history cookie present ⇒ profile has history.
	if (await profileHasHistory()) return;

	const page = await newPage();
	try {
		await page.goto(GOOGLE_HOME, { waitUntil: "domcontentloaded" });
		await handleConsentPage(page);
		assertNoCaptchaUrl(page.url());
			// Short reading phase, like a human standing briefly on the homepage.
		await humanPause(800, 2_000);
		await humanScroll(page);
		await humanPause(500, 1_500);
	} finally {
		await page.close().catch(() => {});
	}
}

/**
  * Detect cookie/consent banner and confirm it in order
  * (one click like a normal visitor, no bypassing).
 *
  * Two cases:
  *  A) Classic redirect to consent.google.com
  *  B) Consent MODAL directly on google.com ("Bevor Sie zu Google
  *     weitergehen") — button sits at the bottom of the dialog, URL stays google.com.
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

		// Reject buttons first (like a visitor who tracks), then Accept as fallback.
	const selectors = [...CONSENT_REJECT_SELECTORS, ...CONSENT_ACCEPT_SELECTORS];
	for (const sel of selectors) {
		const btn = page.locator(sel).first();
		if (!(await btn.isVisible().catch(() => false))) continue;

			// Human mouse approach: scrollIntoView, steps, jitter, RoH click.
		await humanApproachAndClick(page, sel);

			// After the click: wait for redirect/reload and check whether the
			// banner is gone (a second click must not happen).
		await page
			.waitForLoadState("domcontentloaded", { timeout: 10_000 })
			.catch(() => {});
		await page.waitForTimeout(500);

		if (isConsentDomain) {
					// Redirect flow: Google should have redirected back to google.com.
			if (!page.url().includes("consent.google.com")) return;
		}
			// Modal flow: button should be gone now; if not, next choice.
		if (!(await btn.isVisible().catch(() => false))) return;
	}
}

/** Captcha URL detection (warmup: check the homepage after visiting). */
function assertNoCaptchaUrl(url: string): void {
	if (isCaptchaUrl(url)) {
		throw new CaptchaError();
	}
}

function touchIdleClose(): void {
	// Handle lifecycle (clear/unref) owned by state.ts (R6); scheduled
	// here: delay + closeBrowser closure are browser knowledge.
	armIdleClose(() => setTimeout(() => void closeBrowser(), IDLE_CLOSE_MS));
}

/**
  * Get rid of the client-side browser (e.g. at process end or after idle).
 *
  * Semantics per connection path:
  *  - Broker (connectedBrowser set): browser.close() is the DISCONNECT —
  *    the CDP connection (and our pages) disappear, the daemon browser
  *    STAYS WARM. context.close() would be wrong here: with connectOverCDP
  *    it doesn't reliably close the broker's browser.
  *  - Local fallback: the browser belongs to this process → ctx.close()
  *    really ends it.
 */
export async function closeBrowser(): Promise<void> {
	clearIdleClose();
	const browser = connectedBrowser;
	const ctx = context;
	context = null;
	connectedBrowser = null;
	setBrokerWasCold(false); // Re-evaluated on the next build-up.
	if (browser) {
		try {
			await browser.close(); // Disconnect — daemon keeps running
		} catch {
					// already disconnected
		}
	} else if (ctx) {
		try {
			await ctx.close();
		} catch {
					// already closed
		}
	}
}

/** After every search: restart the inactivity timer. */
export function scheduleIdleClose(): void {
	touchIdleClose();
}

/**
  * Global serialization of search runs: Pi executes tool calls from one
  * assistant message in PARALLEL by default. Two concurrent
  * calls in the same context would disturb each other (the symptom was
  * a SERP parsing empty).
  * Since S6 googleSearch() no longer uses the lock: every search gets
  * its own page in the (warm) broker context and the connect singleton
  * only protects the build-up. The lock stays for callers that
  * really share one search phase per browser (currently: aiSearch).
 */
let lockChain: Promise<unknown> = Promise.resolve();
export function withBrowserLock<T>(fn: () => Promise<T>): Promise<T> {
	const run = lockChain.then(fn, fn);
	lockChain = run.catch(() => undefined);
	return run;
}
