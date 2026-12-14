/**
 * CDP-Broker-Daemon: hält einen Chrome mit remote-debugging-Port warm,
 * damit Suchen sich per connectOverCDP() heranconnecten können (S1/S2).
 *
 *   npm run broker                      # Daemon manuell starten
 *   curl :9333/json/version             # Health-Check
 *
 * Leben des Daemons:
 *  - Port-Precheck:Port belegt UND alive → sofort Exit (Spawn-Race-Schutz)
 *  - Port-File <PROFILE_DIR>/cdp.json ({port, pid, startedAt})
 *  - Idle-Close: 5 min OHNE Client-Pages → context.close() + Exit
 *    (Chrome-Startseite/Init-Seiten zählen nicht – nur Pages von Clients)
 *  - SIGTERM/SIGINT bzw. Browser-Disconnect → sauberer Close + Exit
 *
 * Port-Override: GOOGLESEARCH_CDP_PORT (Default 9333).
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

const IDLE_CLOSE_MS = 5 * 60_000; // 5 Minuten ohne offene Client-Pages

// Modus-Flags: Headless ist Default; --headed schaltet auf sichtbar zurück.
// sharedLaunchOptions() liest den Modus aus der (beim Modul-Load
// geparsTEN) Config – die Flags überschreiben ihn hier explizit per
// Override-Parameter (`npm run broker -- --headed`).
const headlessOverride = process.argv.includes("--headless")
	? true
	: process.argv.includes("--headed")
		? false
		: undefined;

const port = brokerPort();

/** Der vom Daemon gehaltene Browser-Context (für shutdown()-Cleanup). */
let context: BrowserContext | null = null;
let shuttingDown = false;

function log(msg: string): void {
	console.log(`[broker ${new Date().toISOString()}] ${msg}`);
}

/** Sauberer Close: Port-File weg (wenn eigene), Context zu, Exit. */
async function shutdown(reason: string): Promise<void> {
	if (shuttingDown) return;
	shuttingDown = true;
	log(`Shutdown (${reason}).`);
	removeBrokerPortFileIfOurs();
	try {
		await context?.close();
	} catch {
		// schon zu – egal
	}
	process.exit(0);
}

async function main(): Promise<void> {
	// Port-Precheck (Spawn-Race-Schutz): zwei ensureBroker() gleichzeitig
	// spawnen possibly zwei Daemons – der zweite sieht den ersten und geht.
	if (await brokerAlive(port)) {
		log(`Port ${port} bereits aktiv – Exit (Spawn-Race)`);
		process.exit(0);
	}

	// Gemeinsame Launch-Optionen mit dem Local-Launch-Fallback (browser.ts).
	const base = sharedLaunchOptions(
		headlessOverride === undefined ? undefined : { headless: headlessOverride },
	);
	const debugArgs = [...base.args, `--remote-debugging-port=${port}`];

	// Launch mit Retry: erst echtes Chrome (channel), dann Playwright-Chromium
	// als Fallback. Bei "Port in use" am Launch hilft kurzes Warten (der
	// erste Daemon könnte noch beim Binden sein); der Health-Check unten
	// fängt ab, falls Chrome trotzdem ohne DevTools-Listener hochgekommen ist.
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

	// Health absichern: Chrome kann hochkommen, ohne den Debug-Port zu
	// binden (Port war gerade noch in Gebrauch). Max. 15 s warten.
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
 * Idle-Close ohne offene Pages: nur Pages ZÄHLEN, die außerhalb des
 * Launch-Zustands entstanden sind (Chrome bringt beim Persistent-Launch
 * schon eine Seite mit – die darf den Daemon nicht ewig am Leben halten).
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
		refresh(); // offene Page → Timer stoppen
		page.on("close", () => {
			clientPages.delete(page);
			refresh(); // letzte Page zu → Timer (neu) starten
		});
	});
	refresh();
}

/** SIGTERM/SIGINT + Browser-Disconnect → sauberer Close + Exit. */
function wireExitHandling(): void {
	process.on("SIGTERM", () => void shutdown("SIGTERM"));
	process.on("SIGINT", () => void shutdown("SIGINT"));
	// Browser weg (Disconnect/Crash) → auch der Daemon soll gehen.
	context?.on("close", () => void shutdown("disconnected"));
}

main().catch((err) => {
	log(`Fatal: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
	process.exit(1);
});