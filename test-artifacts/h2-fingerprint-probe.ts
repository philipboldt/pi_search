/**
 * H2-Fingerprint-Smoke (wegwerfbar): verbindet sich mit dem laufenden
 * (headless-)Broker, öffnet google.com und misst die Headless-Detektions-
 * Vektoren aus H1 §4: UA (JS + HTTP-Header), webdriver, plugins,
 * Fenster-Geometrie, WebGL-Renderer, sec-ch-ua-Header.
 */
import { connectToBrokerBrowser } from "../src/broker.js";

const { browser, context } = await connectToBrokerBrowser();

const page = await context.newPage();

/** HTTP-Header der ersten google.com-Dokument-Navigation mitlesen. */
const headers: Record<string, string> = {};
page.on("request", (req) => {
	if (req.resourceType() === "document" && !headers["user-agent"]) {
		for (const [k, v] of Object.entries(req.headers())) {
			if (["user-agent", "sec-ch-ua", "sec-ch-ua-mobile", "sec-ch-ua-platform", "accept-language"].includes(k)) {
				headers[k] = v;
			}
		}
	}
});

await page.goto("https://www.google.com/", { waitUntil: "domcontentloaded" });

const fp = await page.evaluate(() => {
	const canvas = document.createElement("canvas");
	const gl = canvas.getContext("webgl");
	const dbg = gl?.getExtension("WEBGL_debug_renderer_info");
	return {
		userAgent: navigator.userAgent,
		webdriver: (navigator as unknown as Record<string, unknown>).webdriver,
		webdriverType: typeof (navigator as unknown as Record<string, unknown>).webdriver,
		pluginsLength: navigator.plugins.length,
		languages: [...navigator.languages],
		platform: navigator.platform,
		outerWidth: window.outerWidth,
		outerHeight: window.outerHeight,
		innerWidth: window.innerWidth,
		innerHeight: window.innerHeight,
		screenWidth: screen.width,
		screenHeight: screen.height,
		webglVendor: dbg ? gl!.getParameter(dbg.UNMASKED_VENDOR_WEBGL) : null,
		webglRenderer: dbg ? gl!.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : null,
		hasChrome: typeof window.chrome === "object" && window.chrome !== null,
	};
});

console.log("=== JS-Fingerabdruck ===");
console.log(JSON.stringify(fp, null, 2));
console.log("=== HTTP-Header (google.com-Dokument) ===");
console.log(JSON.stringify(headers, null, 2));

await page.close();
await browser.close(); // Client-Disconnect, Daemon bleibt warm
