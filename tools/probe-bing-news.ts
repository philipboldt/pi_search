/**
 * One-shot probe: why does the browser show BING NEWS ARTICLES for
 * "volkswagen nachrichten aktuell" while our runner returns the
 * volkswagen.de homepage? Visits the SERP in the broker profile, saves
 * the raw HTML, and reports the news-module structure next to li.b_algo.
 *
 *   npx tsx tools/probe-bing-news.ts
 */
import * as fs from "node:fs/promises";
import type { Page } from "playwright";
import { newPage, closeBrowser, scheduleIdleClose } from "../src/browser.js";
import { scrubKernel } from "../src/domKernel.js";

// Structural DOM form for the probe kernel (shadowing the ambient bridge —
// pattern like src/bingDom.ts): the ambient EvaluateElement lacks the
// href/className/parentElement fields this probe reads.
interface ProbeEl {
	querySelector(selector: string): ProbeEl | null;
	querySelectorAll(selector: string): ProbeEl[];
	getAttribute(name: string): string | null;
	textContent: string | null;
	href: string;
	className: string;
	parentElement: ProbeEl | null;
}

declare const document: {
	querySelectorAll(selector: string): ProbeEl[];
};

const BASE = "https://www.bing.com/search?q=volkswagen+nachrichten+aktuell&count=30&mkt=de-DE&setlang=de";
const VARIANTS: [string, string][] = [
	["web-vertical", BASE],
];

const page: Page = await newPage();
try {
	for (const [name, url] of VARIANTS) {
		await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 });
		await page.waitForTimeout(2500);

		const html = await page.content();
		await fs.writeFile(`test-artifacts/bing-news-probe-${name}.html`, html, "utf8");
		await page.screenshot({ path: `test-artifacts/bing-news-probe-${name}.png`, fullPage: true });

	// Kernel note: no inner named/const-arrow helpers — tsx keepNames pushes
	// `__name(s => document.querySelectorAll(s).length,"q")` INTO the source
	// and the domKernel scrub regex can't match args with nested parens.
	const kernel = () => ({
		url: location.href,
		counts: {
			b_algo: document.querySelectorAll("li.b_algo").length,
			b_nwsAns: document.querySelectorAll(".b_nwsAns").length,
			nwsAns_itm: document.querySelectorAll(".b_nwsAns_itm").length,
			bnews: document.querySelectorAll("[class*=bnews], [class*=b_news]").length,
			topicCard: document.querySelectorAll(".b_topicBlock, .b_ans").length,
			h2a: document.querySelectorAll("h2 a").length,
		},
		newsCards: [...document.querySelectorAll("li.b_algo")].slice(0, 30).map((li) => ({
			title: (li.querySelector("h2 a")?.textContent ?? "").slice(0, 60),
			href: (li.querySelector("h2 a")?.href ?? "").slice(0, 80),
			parentClass: li.parentElement?.className ?? "",
			liClass: li.className,
		})),
		// News-vertical probe: all article links (no bing.com/ck wrappers).
		articleLinks: [...document.querySelectorAll("a")]
			.filter((a) => a.href.startsWith("http") && !a.href.includes("bing.com") && (a.textContent ?? "").trim().length > 25)
			.slice(0, 8)
			.map((a) => ({ title: (a.textContent ?? "").trim().slice(0, 70), href: a.href.slice(0, 70) })),
	});
		const info = await page.evaluate(
			scrubKernel<() => unknown>(kernel.toString()),
		);
		const first5 = (info as { articleLinks: { title: string }[] }).articleLinks;
		console.log(`\n=== ${name} ===`);
		console.log(JSON.stringify({ counts: (info as { counts: unknown }).counts, articleLinks: first5 }, null, 1));
	}
} finally {
	await page.close().catch(() => {});
	await closeBrowser();
	void scheduleIdleClose;
}