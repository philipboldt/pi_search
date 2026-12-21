/**
 * A0 — Bing markup probe (plan-bing-ddg-ai.md, step A0):
 * visits real SERPs from bing.com in the broker profile and answers the
 * markup questions that A2/A3 (bingDom kernel + bing.ts runner)
 * would otherwise have to guess:
 *
 *  1. Organic result block selector (expectation li.b_algo),
 *     title/link (h2 > a), snippet selector (.b_caption p)
 *  2. Are result URLs direct URLs (no bing.com/ck/a redirect)?
 *  3. Ad/algo markers (data-isalc, b_adline, c_sns, data-pup) →
 *     exclusion rule for the ad filter
 *  4. Canary anchor for the page.evaluate kernel (li.b_algo presence)
 *  5. Consent banner / interstitial / captcha behavior in the profile
 *     (→ does handleConsentPage() run in the A3 runner too?)
 *  6. Time filter param shape: filters=ex1:"ezN" (ez1=day, ez2=week,
 *     ez3=month, ez4=??, ez5=??) verified live + qft fallback shape
 *  7. count/mkt/setlang behavior: &count=<n> (numResults mapping),
 *     language → mkt=de-DE / setlang=de
 *
 *   npx tsx tools/probe-bing.ts
 *
 * Artifacts:
 *  - test-artifacts/bing-serp-raw.html — raw HTML of a HEALTHY SERP
 *    (first canary=ok run; fixture source for A2)
 *  - test-artifacts/probe-bing.json — all probe raw data (basis for
 *    the finding in test-artifacts/probe-bing.md)
 *
 * Style: tools/test-ddg-parallel.ts (console report); browser via
 * src/browser.ts (broker-first, newPage(), closeBrowser at the end).
 *
 * A0 preliminary finding (first live runs): the Google-warmed profile does
 * NOT know Bing yet — plain direct navigations land on a Cloudflare-Turnstile
 * hurdle („Noch ein letzter Schritt“, div.captcha + #turnstile-widget,
 * canary drift; doesn't resolve on its own even after 40 s).
 * FINDING: the `count=` param bypasses the hurdle deterministically (count=10 like count=30 come straight through, also
 * with further params; without count → hurdle; bing.com start-page
 * warmup doesn't help). That's why the probe visits ALL URLs with
 * count=30 (A3 reality: numResults→count) — one plain run documents the
 * cold behavior once more.
 * And: the total run can take >5 min → scheduleIdleClose() after every
 * navigation, otherwise the browser idle close would snap shut.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { Page } from "playwright";
import { newPage, closeBrowser, scheduleIdleClose } from "../src/browser.js";
import { registerShutdownHooks } from "../src/lifecycle.js";
import { scrubKernel } from "../src/domKernel.js";
import { ARTIFACT_DIR } from "../src/paths.js";

// ── Result types (Node side; in the browser kernel only structure) ────

/** One organic (or ad) result block (li.b_algo). */
interface BlockProbe {
	/** className of the li (ad blocks carry e.g. b_algo b_ad*). */
	cls: string;
	/** data-isalc attribute (algo marker) — null if not set. */
	isalc: string | null;
	/** Ad markers on the block: b_adline / c_sns / data-pup (class list). */
	markers: string[];
	cite: string | null;
	title: string | null;
	/** href of the title link (h2 > a) — direct URL or ck/a wrapper? */
	href: string | null;
	snippet: string | null;
}

/** Complete finding of one SERP navigation. */
interface ProbeInfo {
	label: string;
	reqUrl: string;
	finalUrl: string;
	docTitle: string;
	htmlLang: string | null;
	/** Canary anchor: li.b_algo present? */
	canary: "ok" | "drift";
	algoCount: number;
	/** Separate ad-li blocks (li.b_ad without b_algo). */
	adLiCount: number;
	blocks: BlockProbe[];
	/** Text of the result count („Über 1,23 Mio. Ergebnisse"). */
	sbCountText: string | null;
	/** Next-page link (pagination). */
	pageNext: string | null;
	consent: { bnpIds: string[]; bnpText: string | null; hasCookieFeed: boolean };
	/** Captcha/challenge hints (iframe[src*="captcha"] etc.). */
	captcha: string[];
	/** Filter bar entries + chips marked as active. */
	filterItems: string[];
	filterSelected: string[];
	wallMs: number;
}

// ── Browser-side kernel (page.evaluate; no module-scope
// references in the body, DOM accesses structurally typed) ────────────

/** Minimal element profile for the kernel (no lib.dom). */
interface PEl {
	tagName: string;
	id: string;
	className: string;
	textContent: string | null;
	href: string;
	getAttribute(name: string): string | null;
	querySelector(selector: string): PEl | null;
	querySelectorAll(selector: string): PEl[];
}

/**
 * Collects all A0 questions from the live DOM. Pure read kernel —
 * serializes back as an object (page.evaluate takes exactly ONE argument).
 * Scrubbed at the page.evaluate call by scrubKernel() (src/domKernel.ts):
 * tsx ≥ 4.21 pushes __name(...) helpers into the function bodies, which
 * don't exist in the browser (R4 finding, as with parser.ts/ddgDom.ts).
 *
 * ⚠ Kernel convention (A0 finding): ONLY function DECLARATIONS in the
 * body — arrow functions get wrapped by tsx as `__name(sel=>…, "q")`
 * expression IN the body (nested parentheses → not caught by the
 * stripNameHelpers scrub), function declarations on the other hand appear as
 * the statement form `__name(q,"q");` right behind (covered by the scrub, like ddgDom).
 */
function collectProbeRaw(arg: { label: string; reqUrl: string }): ProbeInfo {
	const doc = document as unknown as {
		documentElement?: { lang?: string };
		title?: string;
		querySelector(s: string): PEl | null;
		querySelectorAll(s: string): PEl[];
	};
	function q(sel: string): PEl[] {
		// querySelectorAll returns a NodeList in the browser (not an
		// array) — Array.from makes .map/.slice array-safe in the kernel.
		return Array.from(doc.querySelectorAll(sel));
	}
	function describe(e: PEl): string {
		return `${e.tagName}#${e.id}.${e.className.split(" ").slice(0, 3).join(".")}|${(e.textContent ?? "").trim().slice(0, 60)}|${(e.getAttribute("href") ?? "").slice(0, 160)}`;
	}
	function idOf(e: PEl): string {
		return e.id;
	}
	function markerOf(m: PEl): string {
		return `${m.tagName}.${m.className}`;
	}
	function captchaOf(e: PEl): string {
		return `${e.tagName}#${e.id}.${e.className.split(" ").slice(0, 2).join(".")}`;
	}
	function blockOf(li: PEl): BlockProbe {
		const a = li.querySelector("h2 a");
		const cap = li.querySelector(".b_caption p");
		const cite = li.querySelector("cite");
		const markerEls = Array.from(li.querySelectorAll(".b_adline, .c_sns, [data-pup]"));
		return {
			cls: li.className,
			isalc: li.getAttribute("data-isalc"),
			markers: markerEls.map(markerOf),
			cite: cite?.textContent?.trim() ?? null,
			title: a?.textContent?.trim() ?? null,
			href: a?.getAttribute("href") ?? null,
			snippet: cap?.textContent?.trim().slice(0, 200) ?? null,
		};
	}

	const algoLis = q("li.b_algo");
	const blocks: BlockProbe[] = algoLis.map(blockOf);

	// Consent: bnp banner cluster (Bing cookie banner uses id^="bnp_").
	const bnp = q('[id^="bnp_"]');
	const bnpText = doc.querySelector("#bnp_textContent");
	// Captcha/interstitial hints (challenge shells, captcha iframes).
	const captchaEls = q('iframe[src*="captch" i], [class*="captch" i], [id*="captch" i]');
	// Filter bar: Bing filter chips + toolbar links (filters=- hrefs).
	const filterEls = q(
		'[class*="spfilter"], #b_tween a, a[href*="filters="], [aria-label*="Stunde" i]',
	);
	// Active marking: chips carry class*="selected"/"hilite" or aria-*.
	const selectedEls = q(
		'[class*="selected"], [class*="hilite"], [aria-selected="true"], [aria-current], [aria-pressed="true"]',
	);

	const sbCount = doc.querySelector("#sb_count") ?? doc.querySelector(".sb_count");
	const pageNext = q("a.sb_pagN, a[aria-label^='Page'], a[aria-label^='Seite'")[0];

	return {
		label: arg.label,
		reqUrl: arg.reqUrl,
		finalUrl: location.href,
		docTitle: doc.title ?? "",
		htmlLang: doc.documentElement?.lang ?? null,
		canary: algoLis.length > 0 ? "ok" : "drift",
		algoCount: algoLis.length,
		adLiCount: q("li.b_ad").length,
		blocks,
		sbCountText: sbCount?.textContent?.trim() ?? null,
		pageNext: pageNext === undefined || pageNext === null
			? null
			: `${pageNext.getAttribute("aria-label") ?? ""}|${(pageNext.textContent ?? "").trim()}`,
		consent: {
			bnpIds: bnp.slice(0, 12).map(idOf),
			bnpText: bnpText?.textContent?.trim().slice(0, 140) ?? null,
			hasCookieFeed: doc.querySelector(".bncFeed, #bnp_cookie_area") !== null,
		},
		captcha: captchaEls.map(captchaOf),
		filterItems: filterEls.slice(0, 40).map(describe),
		filterSelected: selectedEls.slice(0, 20).map(describe),
		wallMs: 0, // set on the Node side after the navigation.
	};
}

/** Scrubbed kernel for page.evaluate (scrubKernel contract, see above). */
const collectProbe = scrubKernel<typeof collectProbeRaw>(collectProbeRaw.toString());

// ── Node side: navigation + report ───────────────────────────────────

/** Base queries of the probe (factual, sports, weather — as in the plan). */
const BASE_QUERIES = ["titanic cast", "Bundesliga Tabelle", "wetter Berlin"];

registerShutdownHooks();
const page: Page = await newPage();

/** Visit one SERP + fire the kernel. */
async function probe(label: string, url: string): Promise<ProbeInfo> {
	const t0 = Date.now();
	/** One navigation attempt: goto → wait for b_algo → kernel. */
	async function attempt(): Promise<ProbeInfo> {
		await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 });
		// Reset the idle-close timer: the total run may take >5 min.
		scheduleIdleClose();
		// Wait for the canary selector (A3 pattern: cap 10–12 s, timeout ≠
		// error — then it's a challenge shell or a zero-hit SERP).
		await page.waitForSelector("li.b_algo", { timeout: 12_000 }).catch(() => {});
		// Short stabilization for chips/ads (some arrive a tick later).
		await page.waitForTimeout(1_000);
		return await page.evaluate(collectProbe, { label, reqUrl: url });
	}

	let info = await attempt();
	// Canary drift (Turnstile hurdle on a fresh Bing profile): retry once
	// via reload — passing the hurdle sets a cookie, after which
	// direct navigations come through.
	if (info.canary === "drift") {
		console.log(`  ↻ drift — Reload-Versuch …`);
		info = await attempt();
	}
	info.wallMs = Date.now() - t0;
	console.log(
		`\n▶ [${label}] canary=${info.canary} algo=${info.algoCount} ad=${info.adLiCount} ` +
			`wall=${info.wallMs} ms · lang=${info.htmlLang} · „${info.sbCountText ?? "?"}"\n` +
			`  final: ${info.finalUrl.slice(0, 160)}`,
	);
	if (info.consent.bnpIds.length > 0) {
		console.log(`  CONSENT: bnp=[${info.consent.bnpIds.join(",")}] feed=${info.consent.hasCookieFeed} text=${info.consent.bnpText ?? ""}`);
	}
	if (info.captcha.length > 0) console.log(`  CAPTCHA-HINWEISE: ${info.captcha.join(" ; ")}`);
	if (info.filterSelected.length > 0) {
		console.log(`  FILTER-AKTIV: ${info.filterSelected.slice(0, 6).join("  ;;  ")}`);
	}
	for (const b of info.blocks.slice(0, 3)) {
		console.log(`  · isalc=${b.isalc} markers=[${b.markers.join(",")}] ${b.title?.slice(0, 60)}\n    ${b.href?.slice(0, 110)}`);
	}
	return info;
}

/** Build a Bing SERP URL from params (URLSearchParams encodes ex1:"ez1"). */
function bingUrl(params: Record<string, string>): string {
	const usp = new URLSearchParams(params);
	return `https://www.bing.com/search?${usp.toString()}`;
}

const all: Record<string, ProbeInfo> = {};

try {
	// (5) Document the cold behavior: plain search WITHOUT count →
	// expected Turnstile hurdle (canary drift, div.captcha).
	all["base-plain"] = await probe("base-plain", bingUrl({ q: "titanic cast" }));

	// (1)+(2)+(3)+(4) Base queries WITH count=30 (hurdle bypass, A3
	// reality): block selectors, direct URLs, ad markers, canary, consent behavior.
	// Raw HTML (fixture source for A2) from the first healthy (canary=ok) run.
	let rawSaved = false;
	for (const q of BASE_QUERIES) {
		const key = `base:${q}`;
		all[key] = await probe(key, bingUrl({ q, count: "30" }));
		if (!rawSaved && all[key].canary === "ok") {
			const file = path.join(ARTIFACT_DIR, "bing-serp-raw.html");
			fs.writeFileSync(file, await page.content());
			console.log(`\n  → Roh-HTML (gesunde SERP): ${file}`);
			rawSaved = true;
		}
	}

	// (7) count behavior: count=10 vs. count=30 (adopted? capped?) and
	// pagination first=11 WITH count (without count → hurdle, see above).
	all["count10"] = await probe("count10", bingUrl({ q: "titanic cast", count: "10" }));
	all["count30"] = await probe("count30", bingUrl({ q: "titanic cast", count: "30" }));
	all["first11"] = await probe("first11", bingUrl({ q: "titanic cast", count: "30", first: "11" }));

	// (7) mkt/setlang: de-DE explicit (verify default) vs. en-US.
	all["mkt-de"] = await probe("mkt-de", bingUrl({ q: "titanic cast", count: "30", mkt: "de-DE", setlang: "de" }));
	all["mkt-en"] = await probe("mkt-en", bingUrl({ q: "titanic cast", count: "30", mkt: "en-US", setlang: "en-US" }));

	// (6) Time filter: ez1 (day), ez2 (week), ez3 (month), ez4 (?), ez5 (?)
	// + qft fallback shape (labs-lastrefresh-date) on a news-adjacent query.
	const fq = "Bundesliga Tabelle";
	for (const ez of ["ez1", "ez2", "ez3", "ez4", "ez5"]) {
		all[`filter:${ez}`] = await probe(
			`filter:${ez}`,
			bingUrl({ q: fq, count: "30", filters: `ex1:"${ez}"` }),
		);
	}
	all["filter:qft"] = await probe(
		"filter:qft",
		bingUrl({ q: fq, count: "30", qft: "+filterui:labs-lastrefresh-date?" }),
	);
} finally {
	// Write all raw data for the finding (probe-bing.md).
	const jsonFile = path.join(ARTIFACT_DIR, "probe-bing.json");
	fs.writeFileSync(jsonFile, JSON.stringify(all, null, 1));
	console.log(`\n  → Rohdaten: ${jsonFile}`);
	await closeBrowser();
}

// ── Short report ──────────────────────────────────────────────────────
console.log("\n──────────────────────────────");
for (const [label, info] of Object.entries(all)) {
	console.log(
		`${info.canary === "ok" ? "✓" : "✗"} ${label}: algo=${info.algoCount} ad=${info.adLiCount} ` +
			`bnp=${info.consent.bnpIds.length} captcha=${info.captcha.length} wall=${(info.wallMs / 1000).toFixed(1)}s`,
	);
}
console.log("\nBefund schreiben → test-artifacts/probe-bing.md (aus probe-bing.json).");
process.exit(0);