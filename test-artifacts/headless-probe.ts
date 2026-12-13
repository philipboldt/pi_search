/**
 * H1-Messskript: Headless-Fingerabdruck-Baseline (wegwerfbar, test-artifacts/
 * ist gitignored). Launcht launchPersistentContext mit EXAKT unseren
 * sharedLaunchOptions() + stealthInitScript, jeweils headless und headed,
 * und misst die Detection-Vektoren in der Page + die echten Chrome-Args
 * (per PowerShell-CIM) des spawneden Prozesses.
 *
 *   npx tsx test-artifacts/headless-probe.ts headless
 *   npx tsx test-artifacts/headless-probe.ts headed
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { chromium } from "playwright";
import { sharedLaunchOptions, stealthInitScript } from "../src/stealth.js";

const mode = process.argv[2] === "headed" ? false : true;
const profileDir = join(
	tmpdir(),
	`gs-probe-${mode ? "headless" : "headed"}-${Date.now()}`,
);
mkdirSync(profileDir, { recursive: true });

const base = sharedLaunchOptions();
const opts = { ...base, headless: mode };

async function launch(): Promise<{ ctx: any; channel: string }> {
	try {
		return {
			ctx: await chromium.launchPersistentContext(profileDir, {
				...opts,
				channel: "chrome",
			}),
			channel: "chrome",
		};
	} catch {
		return {
			ctx: await chromium.launchPersistentContext(profileDir, opts),
			channel: "chromium (playwright)",
		};
	}
}

const { ctx, channel } = await launch();

// Echte Chrome-Args des spawneden Prozesses lesen (unique Profile-Dir als Filter).
let cmdline = "(unavailable)";
try {
	const dirLike = profileDir.replaceAll("\\", "\\\\").replaceAll("'", "''");
	const ps =
		`(Get-CimInstance Win32_Process` +
		` | Where-Object { $_.Name -eq 'chrome.exe' -and ($_.CommandLine -like '*${dirLike}*' -or $_.CommandLine -like '*headless*') }` +
		` | Select-Object -ExpandProperty CommandLine) -join ' ;; '`;
	cmdline = execFileSync(
		"powershell",
		["-NoProfile", "-Command", ps],
		{ encoding: "utf8", timeout: 8000 },
	).trim();
} catch (err) {
	cmdline = `(powershell failed: ${err instanceof Error ? err.message : err})`;
}

const page = ctx.pages()[0] ?? (await ctx.newPage());
await ctx.addInitScript(stealthInitScript);

// Request-Header (Sec-CH-UA etc.) bei der Navigation mitloggen.
const seenHeaders: Record<string, Record<string, string>> = {};
page.on("request", (req) => {
	const u = req.url();
	if (u.startsWith("http") && !seenHeaders[u]) seenHeaders[u] = req.headers();
});

await page.goto("about:blank");

const fp = await page.evaluate(() => {
	const c = document.createElement("canvas");
	const gl =
		c.getContext("webgl") ?? c.getContext("experimental-webgl");
	let webglVendor: unknown = "(no webgl)";
	let webglRenderer: unknown = "(no webgl)";
	if (gl) {
		const dbg = gl.getExtension("WEBGL_debug_renderer_info");
		if (dbg) {
			webglVendor = gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL);
			webglRenderer = gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL);
		} else {
			webglVendor = gl.getParameter(gl.VENDOR);
			webglRenderer = gl.getParameter(gl.RENDERER);
		}
	}
	const uaData = (navigator as unknown as { userAgentData?: Record<string, unknown> })
		.userAgentData;
	const uaDataRaw = (() => {
		try {
			return `typeof=${typeof navigator.userAgentData} json=${JSON.stringify(navigator.userAgentData)}`;
		} catch (e) {
			return `(throws: ${String(e)})`;
		}
	})();
	return {
		userAgent: navigator.userAgent,
		webdriver: navigator.webdriver,
		plugins: navigator.plugins.length,
		pluginNames: Array.from(navigator.plugins).map((p) => p.name),
		mimeTypes: navigator.mimeTypes.length,
		languages: navigator.languages,
		vendor: navigator.vendor,
		platform: navigator.platform,
		maxTouchPoints: navigator.maxTouchPoints,
		pdfViewerEnabled: navigator.pdfViewerEnabled,
		hardwareConcurrency: navigator.hardwareConcurrency,
		deviceMemory: navigator.deviceMemory,
		uaDataBrands: uaData ? (uaData as { brands?: unknown[] }).brands : "(fehlend)",
		uaDataPlatform: uaData ? (uaData as { platform?: unknown }).platform : "(fehlend)",
		uaDataRaw,
		chromeObj: typeof window.chrome,
		outerWidth: window.outerWidth,
		outerHeight: window.outerHeight,
		innerWidth: window.innerWidth,
		innerHeight: window.innerHeight,
		screenWidth: screen.width,
		screenHeight: screen.height,
		availWidth: screen.availWidth,
		availHeight: screen.availHeight,
		colorDepth: screen.colorDepth,
		webglVendor,
		webglRenderer,
		notifications: "unknown",
	};
});

// Permissions-Query separat (async).
fp.notifications = await page.evaluate(async () => {
	try {
		const r = await navigator.permissions.query({ name: "notifications" as PermissionName });
		return r.state;
	} catch {
		return "(query wirft)";
	}
});

// Headers (sec-ch-ua) mitmessen: http-Ebene via response-Header einer Navigation.
await page.goto("https://httpbin.org/user-agent").catch(() => {});
const httpHeaders = seenHeaders;
const headers = await page.evaluate(async () => {
	try {
		const r = await fetch("/echo-headers", { method: "HEAD" }).catch(() => null);
		return r ? "fetch ok" : "(fetch fehlgeschlagen auf httpbin)";
	} catch {
		return "(fetch wirft)";
	}
});

console.log(
	JSON.stringify(
		{
			mode: mode ? "headless" : "headed",
			channel,
			viewport: base.viewport,
			locale: base.locale,
			chromeCmdline: cmdline,
			httpHeaders,
			fingerprint: fp,
		},
		null,
		2,
	),
);

await ctx.close().catch(() => {});
rmSync(profileDir, { recursive: true, force: true });