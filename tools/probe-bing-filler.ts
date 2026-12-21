/**
 * Throwaway diagnostics (s1): Bing filler SERPs — query × URL-variant matrix.
 *
 * Finding legend: 'Elon Musk News' (timeRange week) delivers status ok +
 * correct doc.title, but FOREIGN li.b_algo results (GMX/Thunderbird/…),
 * filler varies per load, finalUrl carries rdr=1&rdrig=… everywhere.
 *
 * Here: per cell (query × variant) finalUrl + top-3 li.b_algo titles.
 * News vertical (bing.com/news/search) additionally markup check
 * (li.b_algo vs. news-card). Budget ≤ 25 navigations.
 *
 * NOTE the evaluate pattern: NO arrow functions in the evaluate body
 * (tsx __name minification → ReferenceError __name; see the bingDom.ts
 * module doc) — only function declarations + for loops.
 *
 * Run: npx tsx test/probe-bing-filler.ts [winner] > /tmp/probe-bing-filler.log
 */
import { newPage, scheduleIdleClose, handleConsentPage, closeBrowser } from "../src/browser.js";

interface Cell {
	label: string;
	query: string;
	week?: boolean;
	/** Additional URL params (variant). */
	params?: Record<string, string>;
	/** Count override (default 30 = Turnstile bypass). */
	count?: string;
	mkt?: string;
	vertical?: boolean;
}

interface ProbeInfo {
	bAlgo: number;
	newsCards: number;
	h2: string[];
	bAlgoTitles: string[];
	newsTitles: string[];
	dump: string;
}

function bingUrl(cell: Cell): string {
	const params = new URLSearchParams({
		q: cell.query,
		count: cell.count ?? "30",
		mkt: cell.mkt ?? "de-DE",
		setlang: (cell.mkt ?? "de-DE").split("-")[0] ?? "de",
	});
	if (cell.week) params.set("filters", 'ex1:"ez2"');
	for (const [k, v] of Object.entries(cell.params ?? {})) params.set(k, v);
	const base = cell.vertical ? "https://www.bing.com/news/search" : "https://www.bing.com/search";
	return `${base}?${params.toString()}`;
}

const page0 = await newPage();
let pageRef: import("playwright").Page = page0;
let navs = 0;
async function warmup(tag: string): Promise<void> {
	try {
		await pageRef.goto("https://www.bing.com/", { waitUntil: "domcontentloaded", timeout: 20_000 });
		console.log(`=== [${tag}] warmup bing.com OK`);
	} catch (err) {
		console.log(`=== [${tag}] warmup bing.com FAIL: ${String(err).slice(0, 80)}`);
	}
	await pageRef.waitForTimeout(2_000);
}
/** Hard recovery: disconnect + reconnect + warmup (the Bing edge had thrown
 *  the session into ERR_CONNECTION_CLOSED after ~5-8 navigations). */
async function recover(tag: string): Promise<void> {
	console.log(`    --- RECOVERY (${tag}): closeBrowser + newPage + warmup`);
	await pageRef.close().catch(function () {});
	await closeBrowser();
	pageRef = await newPage();
	await warmup(tag);
}
try {
	await warmup("0");
	async function runCell(cell: Cell): Promise<void> {
		const url = bingUrl(cell);
		navs++;
		console.log(`\n=== [${navs}] ${cell.label} :: "${cell.query}"`);
		// Throttle pause + fresh page per cell: Bing throws the connection
		// after ~8 rapid navigations (net::ERR_CONNECTION_CLOSED); a
		// fresh page/context reset + pause sails past that.
		await pageRef.waitForTimeout(3_000);
		await pageRef.close().catch(function () {});
		pageRef = await newPage();
		let loaded = false;
		for (let attempt = 1; attempt <= 4 && !loaded; attempt++) {
			try {
				await pageRef.goto(url, { waitUntil: "domcontentloaded", timeout: 20_000 });
				loaded = true;
			} catch (err) {
				console.log(`    GOTO-FEHLER (${attempt}): ${String(err).slice(0, 120)}`);
				if (attempt < 4) {
					await pageRef.waitForTimeout(4_000);
					await pageRef.close().catch(function () {});
					pageRef = await newPage();
				}
			}
		}
		if (!loaded) {
			await recover(cell.label);
			try {
				await pageRef.goto(url, { waitUntil: "domcontentloaded", timeout: 20_000 });
				loaded = true;
			} catch { /* falls through below */ }
		}
		if (!loaded) return;
		await pageRef.waitForTimeout(2_000);
		await handleConsentPage(pageRef);
		let info: ProbeInfo;
		try {
			info = await pageRef.evaluate(function (): ProbeInfo {
				const algo: string[] = [];
				const elsA = document.querySelectorAll("li.b_algo h2 a");
				for (let i = 0; i < elsA.length && i < 3; i++) {
					const el = elsA[i];
					if (el) algo.push(((el.textContent || "").replace(/\s+/g, " ").trim()).slice(0, 100));
				}
				const h2: string[] = [];
				const elsH = document.querySelectorAll("h2 a");
				for (let i = 0; i < elsH.length && i < 3; i++) {
					const el = elsH[i];
					if (el) h2.push(((el.textContent || "").replace(/\s+/g, " ").trim()).slice(0, 100));
				}
				let dump = "";
				const card0 = document.querySelector(".news-card, .newsitem");
				if (card0) dump = ((card0 as unknown as { outerHTML?: string }).outerHTML || "").slice(0, 700);
				const news: string[] = [];
				const elsN = document.querySelectorAll(".news-card, .newsitem");
				for (let i = 0; i < elsN.length && i < 3; i++) {
					const card = elsN[i];
					const link = card ? card.querySelector("a") : null;
					const label = card ? (card.getAttribute("aria-label") || card.getAttribute("data-title") || "") : "";
					const txt = link ? (link.getAttribute("title") || link.textContent || "") : label;
					if (txt) news.push(txt.replace(/\s+/g, " ").trim().slice(0, 100));
				}
				return {
					bAlgo: document.querySelectorAll("li.b_algo").length,
					newsCards: document.querySelectorAll(".news-card, .newsitem").length,
					h2: h2,
					bAlgoTitles: algo,
					newsTitles: news,
					dump,
				};
			});
		} catch (err) {
			console.log(`    EVAL-FEHLER: ${String(err).slice(0, 200)}`);
			return;
		}
		console.log(`    finalUrl: ${pageRef.url().slice(0, 200)}`);
		console.log(`    doc.title: ${(await pageRef.title()).slice(0, 120)}`);
		console.log(`    b_algo=${info.bAlgo} newsCards=${info.newsCards}`);
		const list = info.bAlgo > 0 ? info.bAlgoTitles
			: info.newsTitles.length > 0 ? info.newsTitles : info.h2;
		if (list.length === 0) console.log("    (keine Titel)");
		if (info.dump) console.log(`    dump: ${info.dump}`);
		list.forEach(function (t, i) { console.log(`    ${i + 1}. ${t}`); });
	}

	// ---- Run 1: baseline reproduction (all 5 queries, count=30) ----
	const MODE: string = process.argv[2] ?? "none";
	const baseline: Cell[] = MODE === "third" ? [] : [
		{ label: "base Q1", query: "Elon Musk News", week: true },
		{ label: "base Q2", query: "elon musk spacex fusion" },
		{ label: "base Q3", query: "Elon Musk Tesla Aktie" },
		{ label: "base Q4 kontrolle", query: "titanic cast" },
		{ label: "base Q5", query: "Bundesliga Tabellenstand", week: true },
	];
	for (const c of baseline) await runCell(c);

	// ---- Run 2: variants ONLY on Q1 (the most reliable filler) ----
	const variantsQ1: Cell[] = MODE === "third" ? [] : [
		{ label: "a form=QBLH", query: "Elon Musk News", week: true, params: { form: "QBLH" } },
		{ label: "b sc=1", query: "Elon Musk News", week: true, params: { sc: "1" } },
		{ label: "b qs=ns", query: "Elon Musk News", week: true, params: { qs: "ns" } },
		{ label: "c mkt=en-US", query: "Elon Musk News", week: true, mkt: "en-US" },
		{ label: "d count=20", query: "Elon Musk News", week: true, count: "20" },
		{ label: "e lowercase", query: "elon musk news", week: true },
		{ label: "f news-vertical", query: "Elon Musk News", week: true, vertical: true },
	];
	for (const c of variantsQ1) await runCell(c);

	// ---- Run 3: winner variant on Q2/Q3/Q5 (CLI arg: form=QBLH | sc | qs | vertical) ----
	const WINNER: string = MODE;
	if (WINNER === "third") {
		for (const c of [
			{ label: "WINNER qs=ns Q2", query: "elon musk spacex fusion", params: { qs: "ns" } },
			{ label: "WINNER sc=1 Q2", query: "elon musk spacex fusion", params: { sc: "1" } },
			{ label: "WINNER qs=ns Q3", query: "Elon Musk Tesla Aktie", params: { qs: "ns" } },
			{ label: "WINNER sc=1 Q3", query: "Elon Musk Tesla Aktie", params: { sc: "1" } },
			{ label: "WINNER qs=ns Q5", query: "Bundesliga Tabellenstand", week: true, params: { qs: "ns" } },
		] as Cell[]) await runCell(c);
	} else if (WINNER === "fifth") {
		for (const c of [
			{ label: "qs=ns Q2", query: "elon musk spacex fusion", params: { qs: "ns" } },
			{ label: "qs=ns Q3", query: "Elon Musk Tesla Aktie", params: { qs: "ns" } },
		] as Cell[]) await runCell(c);
	} else if (WINNER === "fourth") {
		for (const c of [
			{ label: "qs=ns Q2", query: "elon musk spacex fusion", params: { qs: "ns" } },
			{ label: "form=QBLH Q3", query: "Elon Musk Tesla Aktie", params: { form: "QBLH" } },
			{ label: "qs=ns Q3", query: "Elon Musk Tesla Aktie", params: { qs: "ns" } },
			{ label: "form=QBLH Q2", query: "elon musk spacex fusion", params: { form: "QBLH" } },
			{ label: "base Q3 2chance", query: "Elon Musk Tesla Aktie" },
		] as Cell[]) await runCell(c);
	} else if (WINNER === "second") {
		for (const c of [
			{ label: "f2 news-vertical dump", query: "Elon Musk News", week: true, vertical: true },
			{ label: "base Q2 wiederholung", query: "elon musk spacex fusion" },
			{ label: "WINNER qs=ns Q2", query: "elon musk spacex fusion", params: { qs: "ns" } },
			{ label: "WINNER qs=ns Q3", query: "Elon Musk Tesla Aktie", params: { qs: "ns" } },
			{ label: "WINNER sc=1 Q2", query: "elon musk spacex fusion", params: { sc: "1" } },
			{ label: "WINNER sc=1 Q3", query: "Elon Musk Tesla Aktie", params: { sc: "1" } },
		] as Cell[]) await runCell(c);
	} else {
		const winnerCells: Cell[] = [];
	if (WINNER === "none") { /* nothing */ }
	else if (WINNER.startsWith("form=")) {
		const p: Record<string, string> = { form: WINNER.slice(5) };
		for (const c of [
			{ label: "WINNER Q2", query: "elon musk spacex fusion", params: p },
			{ label: "WINNER Q3", query: "Elon Musk Tesla Aktie", params: p },
			{ label: "WINNER Q5", query: "Bundesliga Tabellenstand", week: true, params: p },
		] as Cell[]) winnerCells.push(c);
	} else if (WINNER === "sc" || WINNER === "qs") {
		const p: Record<string, string> = WINNER === "sc" ? { sc: "1" } : { qs: "ns" };
		for (const c of [
			{ label: "WINNER Q2", query: "elon musk spacex fusion", params: p },
			{ label: "WINNER Q3", query: "Elon Musk Tesla Aktie", params: p },
			{ label: "WINNER Q5", query: "Bundesliga Tabellenstand", week: true, params: p },
		] as Cell[]) winnerCells.push(c);
	} else if (WINNER === "vertical") {
		for (const c of [
			{ label: "WINNER(vertical) Q2", query: "elon musk spacex fusion", vertical: true },
			{ label: "WINNER(vertical) Q3", query: "Elon Musk Tesla Aktie", vertical: true },
			{ label: "WINNER(vertical) Q5", query: "Bundesliga Tabellenstand", week: true, vertical: true },
		] as Cell[]) winnerCells.push(c);
	}
		for (const c of winnerCells) await runCell(c);
	}

	console.log(`\n### DONE: ${navs} Navigationen`);
	scheduleIdleClose();
} finally {
	process.exit(0);
}