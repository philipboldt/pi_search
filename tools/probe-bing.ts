/**
 * A0 — Bing-Markup-Probe (plan-bing-ddg-ai.md, Schritt A0):
 * echte SERPs von bing.com im Broker-Profil anfahren und die Markup-
 * Fragen beantworten, die A2/A3 (bingDom-Kernel + bing.ts-Runner)
 * sonst raten lassen:
 *
 *  1. Organischer Treffer-Block-Selektor (Erwartung li.b_algo),
 *     Titel/Link (h2 > a), Snippet-Selektor (.b_caption p)
 *  2. Sind Treffer-URLs Direkt-URLs (kein bing.com/ck/a-Redirect)?
 *  3. Ad-/Algo-Marker (data-isalc, b_adline, c_sns, data-pup) →
 *     Aussortierregel für den Ad-Filter
 *  4. Canary-Anker für den page.evaluate-Kernel (li.b_algo-Präsenz)
 *  5. Consent-Banner / Interstitial / Captcha-Verhalten im Profil
 *     (→ läuft handleConsentPage() im A3-Runner mit?)
 *  6. Zeitfilter-Param-Form: filters=ex1:"ezN" (ez1=Tag, ez2=Woche,
 *     ez3=Monat, ez4=??, ez5=??) live verifizieren + qft-Fallback-Form
 *  7. count/mkt/setlang-Verhalten: &count=<n> (numResults-Mapping),
 *     language → mkt=de-DE / setlang=de
 *
 *   npx tsx tools/probe-bing.ts
 *
 * Artefakte:
 *  - test-artifacts/bing-serp-raw.html — Roh-HTML einer GESUNDEN SERP
 *    (erster canary=ok-Lauf; Fixture-Quelle für A2)
 *  - test-artifacts/probe-bing.json — alle Probe-Rohdaten (Basis für
 *    den Befund in test-artifacts/probe-bing.md)
 *
 * Stil: tools/test-ddg-parallel.ts (Konsole-Report); Browser via
 * src/browser.ts (Broker-first, newPage(), closeBrowser am Ende).
 *
 * A0-Vorbefund (erste Live-Läufe): das Google-gewärmte Profil kennt
 * Bing noch NICHT — Plain-Direkt-Navigationen landen auf einer
 * Cloudflare-Turnstile-Hürde („Noch ein letzter Schritt“, div.captcha
 * + #turnstile-widget, Canary drift; löst auch nach 40 s nicht von
 * selbst). BEFUND: das `count=`-Param umgeht die Hürde deterministisch
 * (count=10 wie count=30 kommen sofort durch, auch mit weiteren Params;
 * ohne count → Hürde; bing.com-Startseite-Warmup hilft nicht). Deshalb
 * fährt die Probe ALLE URLs mit count=30 (A3-Realität: numResults→count)
 * — ein Plain-Lauf dokumentiert das Kalt-Verhalten noch mal.
 * Und: der Gesamtlauf kann >5 min dauern → scheduleIdleClose() nach
 * jeder Navigation, sonst schnappt der Browser-Idle-Close zu.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { Page } from "playwright";
import { newPage, closeBrowser, scheduleIdleClose } from "../src/browser.js";
import { registerShutdownHooks } from "../src/lifecycle.js";
import { scrubKernel } from "../src/domKernel.js";
import { ARTIFACT_DIR } from "../src/paths.js";

// ── Ergebnis-Typen (Node-Seite; im Browser-Kernel nur Struktur) ──────

/** Ein organischer (oder Ad-)Treffer-Block (li.b_algo). */
interface BlockProbe {
	/** className des li (Ad-Blöcke tragen z. B. b_algo b_ad*). */
	cls: string;
	/** data-isalc-Attribut (Algo-Marker) — null wenn nicht gesetzt. */
	isalc: string | null;
	/** Ad-Marker am Block: b_adline / c_sns / data-pup (Klassen-Liste). */
	markers: string[];
	cite: string | null;
	title: string | null;
	/** href des Titel-Links (h2 > a) — Direkt-URL oder ck/a-Wrapper? */
	href: string | null;
	snippet: string | null;
}

/** Vollständiger Befund einer SERP-Navigation. */
interface ProbeInfo {
	label: string;
	reqUrl: string;
	finalUrl: string;
	docTitle: string;
	htmlLang: string | null;
	/** Canary-Anker: li.b_algo präsent? */
	canary: "ok" | "drift";
	algoCount: number;
	/** Separate Ad-li-Blöcke (li.b_ad ohne b_algo). */
	adLiCount: number;
	blocks: BlockProbe[];
	/** Text der Ergebnis-Zählung („Über 1,23 Mio. Ergebnisse"). */
	sbCountText: string | null;
	/** Nächste-Seiten-Link (Pagination). */
	pageNext: string | null;
	consent: { bnpIds: string[]; bnpText: string | null; hasCookieFeed: boolean };
	/** Captcha-/Challenge-Hinweise (iframe[src*="captcha"] etc.). */
	captcha: string[];
	/** Filterleiste-Einträge + als aktiv markierte Chips. */
	filterItems: string[];
	filterSelected: string[];
	wallMs: number;
}

// ── Browser-seitiger Kernel (page.evaluate; keine Module-Scope-
// Referenzen im Rumpf, DOM-Zugriffe strukturell typisiert) ───────────

/** Minimales Element-Profil für den Kernel (kein lib.dom). */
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
 * Sammelt alle A0-Fragen aus dem liveen DOM. Reiner Lese-Kernel —
 * serialisiert als Objekt zurück (page.evaluate nimmt genau EIN Argument).
 * Beim page.evaluate-Aufruf durch scrubKernel() (src/domKernel.ts) gescrubt:
 * tsx ≥ 4.21 schiebt __name(...)-Helper in die Funktionsrümpfe, die im
 * Browser nicht existieren (R4-Fund, wie parser.ts/ddgDom.ts).
 *
 * ⚠ Kernel-Konvention (A0-Fund): NUR Funktions-DEKLARATIONEN im Rumpf —
 * Pfeilfunktionen werden von tsx als `__name(sel=>…, "q")`-Ausdruck IM
 * Rumpf verpackt (verschachtelte Klammern → vom stripNameHelpers-Scrub
 * nicht erfasst), Funktions-Deklarationen dagegen als Statement-Form
 * `__name(q,"q");` direkt dahinter (vom Scrub abgedeckt, wie ddgDom).
 */
function collectProbeRaw(arg: { label: string; reqUrl: string }): ProbeInfo {
	const doc = document as unknown as {
		documentElement?: { lang?: string };
		title?: string;
		querySelector(s: string): PEl | null;
		querySelectorAll(s: string): PEl[];
	};
	function q(sel: string): PEl[] {
		// querySelectorAll liefert im Browser ein NodeList (kein Array) —
		// Array.from macht .map/.slice im Kernel arraysicher.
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

	// Consent: bnp-Banner-Cluster (Bing-Cookie-Banner nutzt id^="bnp_").
	const bnp = q('[id^="bnp_"]');
	const bnpText = doc.querySelector("#bnp_textContent");
	// Captcha/Interstitial-Hinweise (Challenge-Hüllen, Captcha-iframes).
	const captchaEls = q('iframe[src*="captch" i], [class*="captch" i], [id*="captch" i]');
	// Filterleiste: Bing-Filter-Chips + Toolbar-Links (filters=-Hrefs).
	const filterEls = q(
		'[class*="spfilter"], #b_tween a, a[href*="filters="], [aria-label*="Stunde" i]',
	);
	// Aktiv-Markierung: Chips tragen class*="selected"/"hilite" oder aria-*.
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
		wallMs: 0, // wird Node-Seitig nach der Navigation gesetzt.
	};
}

/** Gescrubter Kernel für page.evaluate (scrubKernel-Vertrag, s. o.). */
const collectProbe = scrubKernel<typeof collectProbeRaw>(collectProbeRaw.toString());

// ── Node-Seite: Navigation + Report ──────────────────────────────────

/** Basis-Queries der Probe (Sachfrage, Sport, Wetter — wie im Plan). */
const BASE_QUERIES = ["titanic cast", "Bundesliga Tabelle", "wetter Berlin"];

registerShutdownHooks();
const page: Page = await newPage();

/** eine SERP anfahren + Kernel abfeuern. */
async function probe(label: string, url: string): Promise<ProbeInfo> {
	const t0 = Date.now();
	/** ein Navigations-Versuch: goto → b_algo abwarten → Kernel. */
	async function attempt(): Promise<ProbeInfo> {
		await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 });
		// Idle-Close-Timer zurückstellen: der Gesamtlauf darf >5 min dauern.
		scheduleIdleClose();
		// Canary-Selektor abwarten (A3-Muster: Cap 10–12 s, Timeout ≠ Fehler —
		// dann ist es eine Challenge-Hülle oder Zero-Hit-SERP).
		await page.waitForSelector("li.b_algo", { timeout: 12_000 }).catch(() => {});
		// Kurze Stabilisierung für Chips/Ads (kommen teils einen Tick später).
		await page.waitForTimeout(1_000);
		return await page.evaluate(collectProbe, { label, reqUrl: url });
	}

	let info = await attempt();
	// Canary-Drift (Turnstile-Hürde auf frischem Bing-Profil): einmal per
	// Reload wiederholen — der Hürden-Durchlauf setzt ein Cookie, danach
	// kommen Direkt-Navigationen durch.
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

/** Bing-SERP-URL aus Params bauen (URLSearchParams kodiert ex1:"ez1"). */
function bingUrl(params: Record<string, string>): string {
	const usp = new URLSearchParams(params);
	return `https://www.bing.com/search?${usp.toString()}`;
}

const all: Record<string, ProbeInfo> = {};

try {
	// (5) Kalt-Verhalten dokumentieren: Plain-Suche OHNE count →
	// erwartete Turnstile-Hürde (Canary drift, div.captcha).
	all["base-plain"] = await probe("base-plain", bingUrl({ q: "titanic cast" }));

	// (1)+(2)+(3)+(4) Basis-Queries MIT count=30 (Hürden-Umgehung, A3-Realität):
	// Block-Selektoren, Direkt-URLs, Ad-Marker, Canary, Consent-Verhalten.
	// Roh-HTML (Fixture-Quelle für A2) vom ersten gesunden (canary=ok) Lauf.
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

	// (7) count-Verhalten: count=10 vs. count=30 (Übernahme? Cap?) und
	// Pagination first=11 MIT count (ohne count → Hürde, s. o.).
	all["count10"] = await probe("count10", bingUrl({ q: "titanic cast", count: "10" }));
	all["count30"] = await probe("count30", bingUrl({ q: "titanic cast", count: "30" }));
	all["first11"] = await probe("first11", bingUrl({ q: "titanic cast", count: "30", first: "11" }));

	// (7) mkt/setlang: de-DE explizit (Default prüfen) vs. en-US.
	all["mkt-de"] = await probe("mkt-de", bingUrl({ q: "titanic cast", count: "30", mkt: "de-DE", setlang: "de" }));
	all["mkt-en"] = await probe("mkt-en", bingUrl({ q: "titanic cast", count: "30", mkt: "en-US", setlang: "en-US" }));

	// (6) Zeitfilter: ez1 (Tag), ez2 (Woche), ez3 (Monat), ez4 (?), ez5 (?)
	// + qft-Fallback-Form (labs-lastrefresh-date) auf einer News-nahen Query.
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
	// Alle Rohdaten für den Befund (probe-bing.md) mitschreiben.
	const jsonFile = path.join(ARTIFACT_DIR, "probe-bing.json");
	fs.writeFileSync(jsonFile, JSON.stringify(all, null, 1));
	console.log(`\n  → Rohdaten: ${jsonFile}`);
	await closeBrowser();
}

// ── Kurz-Report ───────────────────────────────────────────────────────
console.log("\n──────────────────────────────");
for (const [label, info] of Object.entries(all)) {
	console.log(
		`${info.canary === "ok" ? "✓" : "✗"} ${label}: algo=${info.algoCount} ad=${info.adLiCount} ` +
			`bnp=${info.consent.bnpIds.length} captcha=${info.captcha.length} wall=${(info.wallMs / 1000).toFixed(1)}s`,
	);
}
console.log("\nBefund schreiben → test-artifacts/probe-bing.md (aus probe-bing.json).");
process.exit(0);