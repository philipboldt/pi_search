/**
 * One-shot probe: does DDG also miss the news? Visits the html endpoint
 * with/without the df time filter and tries the news vertical, saves
 * HTML + reports result titles.
 *
 *   npx tsx tools/probe-ddg-news.ts
 */
import * as fs from "node:fs/promises";
import type { Page } from "playwright";
import { newPage, closeBrowser, scheduleIdleClose } from "../src/browser.js";
import { scrubKernel } from "../src/domKernel.js";

// Structural DOM form for the probe kernel (shadowing the ambient bridge —
// pattern like src/bingDom.ts): the ambient EvaluateElement lacks
// document.title and the href/className fields this probe reads.
interface ProbeEl {
	querySelector(selector: string): ProbeEl | null;
	querySelectorAll(selector: string): ProbeEl[];
	getAttribute(name: string): string | null;
	textContent: string | null;
	href: string;
	className: string;
}

declare const document: {
	title: string;
	querySelectorAll(selector: string): ProbeEl[];
};

const Q = "volkswagen nachrichten aktuell";
const VARIANTS: [string, string][] = [
	["html-plain", `https://html.duckduckgo.com/html/?q=${Q}`],
	["html-df-week", `https://html.duckduckgo.com/html/?q=${Q}&df=w`],
	["news-vertical", `https://html.duckduckgo.com/news/?q=${Q}`],
];

const page: Page = await newPage();
try {
	for (const [name, url] of VARIANTS) {
		try {
			const resp = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 });
			await page.waitForTimeout(1500);
			await fs.writeFile(`test-artifacts/ddg-news-probe-${name}.html`, await page.content(), "utf8");
			const kernel = () => ({
				status: document.title.slice(0, 60),
				results: [...document.querySelectorAll(".result, [data-testid], article, .news-piece")]
					.slice(0, 12)
					.map((el) => {
						const a = el.querySelector("a[href]");
						return {
							title: (a?.textContent ?? "").trim().slice(0, 70),
							href: (a?.href ?? "").slice(0, 70),
							cls: el.className.toString().slice(0, 40),
						};
					})
					.filter((r) => r.title.length > 10),
			});
			const info = await page.evaluate(scrubKernel<() => unknown>(kernel.toString()));
			console.log(`\n=== ${name} (http ${resp?.status() ?? "?"}) ===`);
			console.log(JSON.stringify(info, null, 1));
		} catch (err) {
			console.log(`\n=== ${name} === FAILED: ${String(err).slice(0, 200)}`);
		}
	}
} finally {
	await page.close().catch(() => {});
	await closeBrowser();
	void scheduleIdleClose;
}