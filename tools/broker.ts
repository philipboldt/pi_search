/**
 * CDP broker daemon: keeps a Chrome warm with a remote-debugging port
 * so searches can connect over via connectOverCDP() (S1/S2).
 *
 *   npm run broker                      # start the daemon manually
 *   curl :9333/json/version             # health check
 *
 * Life of the daemon:
 *  - port precheck: port taken AND alive → immediate exit (spawn-race protection)
 *  - port file <PROFILE_DIR>/cdp.json ({port, pid, startedAt})
 *  - idle close: 5 min WITHOUT client pages → context.close() + exit
 *    (Chrome start page/init pages don't count – only pages from clients)
 *  - SIGTERM/SIGINT or browser disconnect → clean close + exit
 *
 * Port override: GOOGLESEARCH_CDP_PORT (default 9333).
 */
import { chromium, type BrowserContext, type Page } from "playwright";
import { PROFILE_DIR } from "../src/paths.js";
import { sharedLaunchOptions } from "../src/stealth.js";
import {
	brokerAlive,
	brokerPort,
	brokerUrl,
	removeBrokerPortFileIfOurs,
	writeBrokerPortFile,
} from "../src/broker.js";

const IDLE_CLOSE_MS = 5 * 60_000; // 5 minutes without open client pages

// Mode flags: headless is the default; --headed switches back to visible.
// sharedLaunchOptions() reads the mode from the config (parsed at module
// load) – the flags override it here explicitly via the override
// parameter (`npm run broker -- --headed`).
const headlessOverride = process.argv.includes("--headless")
	? true
	: process.argv.includes("--headed")
		? false
		: undefined;

const port = brokerPort();

/** The browser context held by the daemon (for shutdown() cleanup). */
let context: BrowserContext | null = null;
let shuttingDown = false;

function log(msg: string): void {
	console.log(`[broker ${new Date().toISOString()}] ${msg}`);
}

/** Clean close: port file gone (if ours), context closed, exit. */
async function shutdown(reason: string): Promise<void> {
	if (shuttingDown) return;
	shuttingDown = true;
	log(`Shutdown (${reason}).`);
	removeBrokerPortFileIfOurs();
	try {
		await context?.close();
	} catch {
		// already closed – fine
	}
	process.exit(0);
}

async function main(): Promise<void> {
	// Port precheck (spawn-race protection): two ensureBroker() calls at
	// once may spawn two daemons – the second one sees the first and leaves.
	if (await brokerAlive(port)) {
		log(`Port ${port} bereits aktiv – Exit (Spawn-Race)`);
		process.exit(0);
	}

	// Shared launch options with the local-launch fallback (browser.ts).
	const base = sharedLaunchOptions(
		headlessOverride === undefined ? undefined : { headless: headlessOverride },
	);
	const debugArgs = [...base.args, `--remote-debugging-port=${port}`];

	// Launch with retry: first real Chrome (channel), then Playwright Chromium
	// as fallback. For "Port in use" at launch a short wait helps (the
	// first daemon might still be binding); the health check below
	// catches the case where Chrome came up anyway without a DevTools listener.
	let launched: BrowserContext | null = null;
	for (const opts of [
		{ ...base, args: debugArgs, channel: "chrome" },
		{ ...base, args: debugArgs },
	]) {
		for (let attempt = 0; attempt < 2 && !launched; attempt++) {
			try {
				launched = await chromium.launchPersistentContext(PROFILE_DIR, opts);
			} catch (err) {
				log(
					`Launch fehlgeschlagen (Versuch ${attempt + 1}${opts.channel ? ", channel=chrome" : ""}): ` +
						`${err instanceof Error ? err.message : String(err)}`,
				);
				await new Promise((resolve) => setTimeout(resolve, 2_000));
			}
		}
		if (launched) break;
	}
	if (!launched) {
		log(`Chrome startet nicht – Profil vermutlich gesperrt (${PROFILE_DIR}).`);
		process.exit(1);
	}
	context = launched;

	writeBrokerPortFile({ port, pid: process.pid, startedAt: new Date().toISOString() });
	log(
		`Chrome läuft – Profil ${PROFILE_DIR}, Port ${port}, PID ${process.pid}, ` +
			`Modus ${base.headless ? "headless=new" : "headed"}`,
	);

	// Secure the health: Chrome can come up without binding the debug port
	// (the port was in use a moment ago). Wait max. 15 s.
	const healthDeadline = Date.now() + 15_000;
	while (!(await brokerAlive(port))) {
		if (Date.now() > healthDeadline) {
			log(`DevTools-Port ${port} kommt nicht zustande – Exit.`);
			await shutdown("port-tot");
			return;
		}
		await new Promise((resolve) => setTimeout(resolve, 500));
	}
	log(`Health-Endpoint live: ${brokerUrl(port)}/json/version`);

	wireIdleClose();
	wireExitHandling();
}

/**
 * Idle close without open pages: only count pages that arose OUTSIDE the
 * launch state (Chrome ships with one page already on persistent launch –
 * that one must not keep the daemon alive forever).
 */
function wireIdleClose(): void {
	if (!context) return;
	const launchPages = new Set<Page>(context.pages());
	const clientPages = new Set<Page>();
	let idleTimer: NodeJS.Timeout | null = null;

	function refresh(): void {
		if (idleTimer) {
			clearTimeout(idleTimer);
			idleTimer = null;
		}
		if (clientPages.size === 0) {
			idleTimer = setTimeout(() => {
				log("Idle 5 min ohne Client-Pages – Close + Exit.");
				void shutdown("idle");
			}, IDLE_CLOSE_MS);
			idleTimer.unref?.();
		}
	}

	context.on("page", (page) => {
		if (launchPages.has(page)) return;
		clientPages.add(page);
		refresh(); // open page → stop timer
		page.on("close", () => {
			clientPages.delete(page);
			refresh(); // last page gone → (re)start timer
		});
	});
	refresh();
}

/** SIGTERM/SIGINT + browser disconnect → clean close + exit. */
function wireExitHandling(): void {
	process.on("SIGTERM", () => void shutdown("SIGTERM"));
	process.on("SIGINT", () => void shutdown("SIGINT"));
	// Browser gone (disconnect/crash) → the daemon should go too.
	context?.on("close", () => void shutdown("disconnected"));
}

main().catch((err) => {
	log(`Fatal: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
	process.exit(1);
});