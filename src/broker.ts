import * as fs from "node:fs";
import * as path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { chromium, type Browser, type BrowserContext } from "playwright";
import { PACKAGE_ROOT, PROFILE_DIR } from "./paths.js";
import { config } from "./config.js";
import { GoogleSearchError } from "./errors.js";
import { sleep } from "./runtime.js";
import { stealthInitScript } from "./stealth.js";

/**
 * CDP broker: one daemon process holds the Chrome (launchPersistentContext +
 * --remote-debugging-port), searches connect over via connectOverCDP()
 * – 18 parallel searches in the same warm browser, one profile, one warmup.
 *
 * Building blocks:
 *  - Port file  <PROFILE_DIR>/cdp.json  ({port, pid, startedAt})
 *  - Health     GET http://127.0.0.1:<port>/json/version
 *  - ensureBroker()      alive? → URL : spawn (detached) + poll until alive
 *  - connectToBrokerBrowser()  connectOverCDP + stealth init script PER
 *                        CLIENT (CDP does not share init scripts between clients!)
 *
 * Port override: GOOGLESEARCH_CDP_PORT (default 9333, validated in src/config.ts).
 */

const execFileAsync = promisify(execFile);

/** Port file content: where the daemon listens, who holds it, since when. */
interface BrokerPortFile {
	port: number;
	pid: number;
	startedAt: string;
}

/**
 * Port of the broker (env override GOOGLESEARCH_CDP_PORT, validated in
 * src/config.ts; default 9333). Kept as a function because the signature
 * (tools/, tests, default parameters) expects `brokerPort()` everywhere.
 */
export function brokerPort(): number {
	return config.cdpPort;
}

/** Path of the port file: <PROFILE_DIR>/cdp.json. */
export function brokerPortFile(): string {
	return path.join(PROFILE_DIR, "cdp.json");
}

/** Health/CDP base URL of the broker. */
export function brokerUrl(port: number = brokerPort()): string {
	return `http://127.0.0.1:${port}`;
}

/** Read port file (null: missing/empty/broken). */
export async function readBrokerPortFile(file: string = brokerPortFile()): Promise<BrokerPortFile | null> {
	try {
		const raw = JSON.parse(await fs.promises.readFile(file, "utf8")) as Partial<BrokerPortFile>;
		if (typeof raw.port !== "number" || typeof raw.pid !== "number") return null;
		return { port: raw.port, pid: raw.pid, startedAt: raw.startedAt ?? "" };
	} catch {
		return null;  // missing or unreadable – treat like "no broker"
	}
}

/** Write port file (directory is created). */
export function writeBrokerPortFile(info: BrokerPortFile, file: string = brokerPortFile()): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, JSON.stringify(info, null, "\t"));
}

/**
 * Delete port file – only if it belongs to our own process (pid check).
 * pid = null deletes unconditionally (stale file before a new spawn).
 */
export function removeBrokerPortFileIfOurs(
	pid: number | null = process.pid,
	file: string = brokerPortFile(),
): void {
	try {
		const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<BrokerPortFile>;
		if (pid === null || raw.pid === pid) fs.unlinkSync(file);
	} catch {
		// missing or foreign – nothing to do
	}
}

/**
 * Health check: does the CDP endpoint answer on /json/version?
 * Short timeout (1.5 s) so a dead port does not slow things down.
 */
export async function brokerAlive(port: number = brokerPort()): Promise<boolean> {
	try {
		const res = await fetch(`${brokerUrl(port)}/json/version`, {
			signal: AbortSignal.timeout(1_500),
		});
		return res.ok;
	} catch {
		return false;
	}
}

/**
 * Ensure broker: alive → {url, cold:false}; otherwise spawn detached
 * (node + tsx loader, CWD = PACKAGE_ROOT, log to .profile/broker.log)
 * and poll-wait until the health endpoint answers.
 */
export async function ensureBroker(opts?: {
	timeoutMs?: number;
}): Promise<{ url: string; cold: boolean }> {
	const port = brokerPort();

	// Warm: one is already running (possibly started by another runner).
	if (await brokerAlive(port)) {
		return { url: brokerUrl(port), cold: false };
	}

	// Cold: spawn daemon. Clean up a stale port file, otherwise a
	// second daemon starts on the same port and collides with the first client.
	removeBrokerPortFileIfOurs(null);
	spawnBrokerDaemon();

	const deadline = Date.now() + (opts?.timeoutMs ?? 60_000);
	while (Date.now() < deadline) {
		await sleep(500);
		if (await brokerAlive(port)) {
			return { url: brokerUrl(port), cold: true };
		}
	}
	throw new GoogleSearchError(
		`CDP-Broker antwortet nicht auf Port ${port} (Timeout ${opts?.timeoutMs ?? 60_000} ms). ` +
			`Siehe .profile/broker.log.`,
	);
}

/** Start daemon detached: node (+tsx) tools/broker.ts, CWD = PACKAGE_ROOT. */
function spawnBrokerDaemon(): void {
	fs.mkdirSync(PROFILE_DIR, { recursive: true });
	const logPath = path.join(PROFILE_DIR, "broker.log");
	const logFd = fs.openSync(logPath, "a");

	// tsx resolution: prefer --import tsx (Node resolves bare specifiers
	// relative to CWD = PACKAGE_ROOT). cli.mjs as fallback, BUT: the
	// CLI respawns a second node process internally, which on Windows gets
	// its own console window (Conhost) – regardless of windowsHide.
	const tsxCli = path.join(PACKAGE_ROOT, "node_modules", "tsx", "dist", "cli.mjs");
	const hasTsx = fs.existsSync(tsxCli)
		|| fs.existsSync(path.join(PACKAGE_ROOT, "node_modules", "tsx"));
	const args = hasTsx
		? ["--import", "tsx", "tools/broker.ts"]
		: [tsxCli, "tools/broker.ts"];

	const child: ChildProcess = spawn(process.execPath, args, {
		cwd: PACKAGE_ROOT,
		detached: true,  // survives the spawning process
		windowsHide: true,  // otherwise a console window pops up on detached spawn
		stdio: ["ignore", logFd, logFd],
		env: { ...process.env },  // pass through GOOGLESEARCH_CDP_PORT & Co.
	});
	child.unref();  // parent should not hang on the daemon
}

/**
 * Establish a client connection to the broker – incl. browser handle.
 * browser.close() is a DISCONNECT on the client side (the daemon
 * stays warm); browser.ts needs the handle for this disconnect
 * semantics in closeBrowser().
 *
 * The shared launch options (stealth args + viewport + locale + headless)
 * live as sharedLaunchOptions() in src/stealth.ts – daemon AND
 * local-launch fallback (browser.ts) start with the same function.
 */
export async function connectToBrokerBrowser(
	url: string = brokerUrl(),
): Promise<{ browser: Browser; context: BrowserContext }> {
	const browser = await chromium.connectOverCDP(url);
	const ctx = browser.contexts()[0];
	if (!ctx) {
		await browser.close().catch(() => {});
		throw new GoogleSearchError(`Broker ${url} liefert keinen BrowserContext.`);
	}
	// Stealth init script PER CLIENT: connectOverCDP does not share init
	// scripts between clients – without this, navigator.webdriver patching
	// does not carry over per connection.
	await ctx.addInitScript(stealthInitScript);
	return { browser, context: ctx };
}

/**
 * Stop broker (tests/shutdown): read port file, SIGTERM, wait briefly,
 * if needed kill the process tree hard (taskkill /T catches Chrome too).
 */
export async function stopBroker(): Promise<void> {
	const info = await readBrokerPortFile();
	if (!info) return;
	removeBrokerPortFileIfOurs(info.pid);

	try {
		process.kill(info.pid, "SIGTERM");
	} catch {
		return;  // process already gone
	}

	// Wait up to 5 s for a clean end (daemon close + Chrome down).
	for (let i = 0; i < 20; i++) {
		await sleep(250);
		if (!(await brokerAlive(info.port))) return;
	}

	// Fallback: kill the Windows process tree hard.
	if (process.platform === "win32") {
		await execFileAsync("taskkill", ["/PID", String(info.pid), "/T", "/F"]).catch(() => {});
	}
}

// sleep() comes from src/runtime.ts (S5/V5: edge duplicate consolidated);
// the poll loops above ignore the "done"|"aborted" return value.