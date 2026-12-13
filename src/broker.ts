import * as fs from "node:fs";
import * as path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { chromium, type BrowserContext } from "playwright";
import { PACKAGE_ROOT, PROFILE_DIR } from "./paths.js";
import { GoogleSearchError } from "./errors.js";
import { pickHumanViewport } from "./human.js";
import { stealthInitScript, stealthLaunchOptions, type StealthOptions } from "./stealth.js";

/**
 * CDP-Broker: ein Daemon-Prozess hält den Chrome (launchPersistentContext +
 * --remote-debugging-port), Suchen verbinden sich per connectOverCDP() heran
 * – 18 parallele Suchen im selben warmen Browser, ein Profil, ein Warmup.
 *
 * Bausteine:
 *  - Port-File  <PROFILE_DIR>/cdp.json  ({port, pid, startedAt})
 *  - Health     GET http://127.0.0.1:<port>/json/version
 *  - ensureBroker()      alive? → URL : Spawn (detached) + Poll bis alive
 *  - connectToBroker()   connectOverCDP + Stealth-Init-Script PRO CLIENT
 *                        (CDP teilt Init-Scripts nicht zwischen Clients!)
 *
 * Port-Override: GOOGLESEARCH_CDP_PORT (Default 9333).
 */

const execFileAsync = promisify(execFile);

/** Standard-Port des Brokers, wenn GOOGLESEARCH_CDP_PORT nicht gesetzt ist. */
const DEFAULT_CDP_PORT = 9333;

/** Port-File-Inhalt: wo lauscht der Daemon, wer hält ihn, seit wann. */
export interface BrokerPortFile {
	port: number;
	pid: number;
	startedAt: string;
}

/** Port des Brokers (Env-Override GOOGLESEARCH_CDP_PORT wins. Default 9333). */
export function brokerPort(): number {
	const raw = Number(process.env.GOOGLESEARCH_CDP_PORT);
	return Number.isInteger(raw) && raw > 0 && raw < 65536 ? raw : DEFAULT_CDP_PORT;
}

/** Pfad des Port-Files: <PROFILE_DIR>/cdp.json. */
export function brokerPortFile(): string {
	return path.join(PROFILE_DIR, "cdp.json");
}

/** Health-/CDP-Basis-URL des Brokers. */
export function brokerUrl(port: number = brokerPort()): string {
	return `http://127.0.0.1:${port}`;
}

/** Port-File lesen (null: fehlt/leer/kaputt). */
export async function readBrokerPortFile(file: string = brokerPortFile()): Promise<BrokerPortFile | null> {
	try {
		const raw = JSON.parse(await fs.promises.readFile(file, "utf8")) as Partial<BrokerPortFile>;
		if (typeof raw.port !== "number" || typeof raw.pid !== "number") return null;
		return { port: raw.port, pid: raw.pid, startedAt: raw.startedAt ?? "" };
	} catch {
		return null; // fehlt oder unlesbar – wie „kein Broker" behandeln
	}
}

/** Port-File schreiben (Verzeichnis wird angelegt). */
export function writeBrokerPortFile(info: BrokerPortFile, file: string = brokerPortFile()): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, JSON.stringify(info, null, "\t"));
}

/**
 * Port-File löschen – nur wenn es dem eigenen Prozess gehört (pid-Check).
 * pid = null löscht bedingungslos (Stale-File vor einem neuen Spawn).
 */
export function removeBrokerPortFileIfOurs(
	pid: number | null = process.pid,
	file: string = brokerPortFile(),
): void {
	try {
		const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<BrokerPortFile>;
		if (pid === null || raw.pid === pid) fs.unlinkSync(file);
	} catch {
		// fehlt oder fremd – nichts zu tun
	}
}

/**
 * Health-Check: antwortet der CDP-Endpoint auf /json/version?
 * Kurzer Timeout (1,5 s), damit ein toter Port nicht bremst.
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
 * Geteilte Launch-Optionen für Daemon UND Local-Launch-Fallback (S2 zieht
 * sie hierher, damit beide Pfade identisch starten): sichtbarer Chrome
 * (GOOGLESEARCH_HEADLESS=1 schaltet um), menschlicher Viewport, DE-Locale,
 * Stealth-Args/Headers. Der Daemon hängt nur noch --remote-debugging-port
 * plus channel/Chromium-Fallback selbst dran.
 */
export function brokerLaunchOptions(): StealthOptions & {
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
 * Broker sicherstellen: alive → {url, cold:false}; sonst detached spawnen
 * (node + tsx-Loader, CWD = PACKAGE_ROOT, Log nach .profile/broker.log)
 * und pollend warten, bis der Health-Endpoint antwortet.
 */
export async function ensureBroker(opts?: {
	timeoutMs?: number;
}): Promise<{ url: string; cold: boolean }> {
	const port = brokerPort();

	// Warm: es läuft schon einer (ggf. von einem anderen Runner gestartet).
	if (await brokerAlive(port)) {
		return { url: brokerUrl(port), cold: false };
	}

	// Kalt: Daemon spawnen. Stale Port-File aufräumen, sonst startet ein
	// zweiter Daemon auf denselben Port und kollidiert mit dem ersten Client.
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

/** Daemon detached starten: node (+tsx) tools/broker.ts, CWD = PACKAGE_ROOT. */
function spawnBrokerDaemon(): void {
	fs.mkdirSync(PROFILE_DIR, { recursive: true });
	const logPath = path.join(PROFILE_DIR, "broker.log");
	const logFd = fs.openSync(logPath, "a");

	// tsx-Resolution robust wählen: erst cli.mjs direkt (funktioniert ohne
	// Loader-Registrierung), sonst --import tsx (Node löst bare Specifier
	// relativ zum CWD auf).
	const tsxCli = path.join(PACKAGE_ROOT, "node_modules", "tsx", "dist", "cli.mjs");
	const args = fs.existsSync(tsxCli)
		? [tsxCli, "tools/broker.ts"]
		: ["--import", "tsx", "tools/broker.ts"];

	const child: ChildProcess = spawn(process.execPath, args, {
		cwd: PACKAGE_ROOT,
		detached: true, // überlebt den spawnenden Prozess
		stdio: ["ignore", logFd, logFd],
		env: { ...process.env }, // GOOGLESEARCH_CDP_PORT & Co. durchreichen
	});
	child.unref(); // Parent soll am Daemon nicht hängen
}

/**
 * Herstellen einer Client-Verbindung zum Broker. JEER Client bekommt sein
 * eigenes Init-Script (connectOverCDP teilt Init-Scripts nicht zwischen
 * Clients – sonst läuft navigator.webdriver-Patching pro Verbindung aus).
 */
export async function connectToBroker(url: string = brokerUrl()): Promise<BrowserContext> {
	const browser = await chromium.connectOverCDP(url);
	const ctx = browser.contexts()[0];
	if (!ctx) {
		await browser.close().catch(() => {});
		throw new GoogleSearchError(`Broker ${url} liefert keinen BrowserContext.`);
	}
	// Stealth-Init-Script PRO CLIENT: connectOverCDP teilt Init-Scripts
	// nicht zwischen Clients – ohne hier läuft navigator.webdriver-Patching
	// pro Verbindung nicht mit.
	await ctx.addInitScript(stealthInitScript);
	return ctx;
}

/**
 * Broker stoppen (Tests/Shutdown): Port-File lesen, SIGTERM, kurz warten,
 * notfalls Prozessbaum hart killen (taskkill /T fängt auch Chrome ein).
 */
export async function stopBroker(): Promise<void> {
	const info = await readBrokerPortFile();
	if (!info) return;
	removeBrokerPortFileIfOurs(info.pid);

	try {
		process.kill(info.pid, "SIGTERM");
	} catch {
		return; // Prozess schon weg
	}

	// Bis zu 5 s auf sauberes Ende warten (Daemon close + Chrome runter).
	for (let i = 0; i < 20; i++) {
		await sleep(250);
		if (!(await brokerAlive(info.port))) return;
	}

	// Fallback: Windows-Prozessbaum hart killen.
	if (process.platform === "win32") {
		await execFileAsync("taskkill", ["/PID", String(info.pid), "/T", "/F"]).catch(() => {});
	}
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}