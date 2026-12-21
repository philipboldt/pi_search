/**
 * B0 — DuckDuckGo AI source probe (plan-bing-ddg-ai.md, step B0):
 * visits the two DDG AI surfaces LIVE in the broker profile and answers
 * the questions that B1 (ddgAi.ts + ddgAiDom kernel) would otherwise
 * have to guess:
 *
 *  (A) DuckAssist — AI answer module in the JS SERP (duckduckgo.com/?q=…):
 *   - Does the module appear for factual questions? Quote in the test set
 *     (5 factoid + 4 open questions) → open decision #4 (primary source).
 *   - DOM anchor: [data-testid="duckassist-answer-content"] (recon finding),
 *     wrapper div[aria-live="polite"][aria-busy=…] → busy state observable
 *     while streaming?
 *   - Extractability: text/Markdown block (div.space-y-4 in the answer
 *     content), source links, data-streamdown structuring.
 *   - Anomaly-challenge frequency (202 shell like the html endpoint)
 *     → open decision #6.
 *
 *  (B) Duck.ai chat (duckduckgo.com/chat → redirect to duck.ai/chat):
 *   - Type the prompt (ToS gate „Fortsetzen" on the first chat),
 *     streaming poll: FINISH detection → open decision #5.
 *     Recon finding: assistant message = div[id*="assistant-message"]
 *     (id pattern <uuid>-assistant-message-<n>-<m>, attribute
 *     data-activeresponse="true"); the „Aufhören zu generieren" button
 *     does NOT flip (stays in the DOM) → finish = content stability.
 *   - Model default ([data-testid="model-picker-button"]).
 *   - Answer extraction: largest child DIV of the assistant message.
 *
 *   npx tsx tools/probe-ddg-ai.ts
 *
 * Artifacts:
 *  - test-artifacts/ddg-assist-raw.html — raw HTML of a HEALTHY
 *    DuckAssist SERP (first canary=ok run; fixture source for B1/B3)
 *  - test-artifacts/ddg-chat-raw.html — raw HTML of a finished chat
 *  - test-artifacts/probe-ddg-ai.json — all probe raw data (basis for
 *    the finding in test-artifacts/probe-ddg-ai.md)
 *
 * Style: tools/probe-bing.ts (console report); browser via src/browser.ts
 * (broker-first, newPage(), closeBrowser at the end). Kernel convention:
 * only function DECLARATIONS in the bodies (tsx __name trap, A0 finding)
 * + Array.from() around every querySelectorAll.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { Page } from "playwright";
import { newPage, closeBrowser, scheduleIdleClose } from "../src/browser.js";
import { registerShutdownHooks } from "../src/lifecycle.js";
import { scrubKernel } from "../src/domKernel.js";
import { ARTIFACT_DIR } from "../src/paths.js";

// ── Result types (Node side; in the browser kernel only structure) ────

/** One query run of the DuckAssist probe (part A). */
interface AssistProbe {
	label: string;
	reqUrl: string;
	finalUrl: string;
	/** Canary: assist module OR organic results present? */
	canary: "ok" | "drift";
	assistPresent: boolean;
	/** textContent length of the answer text block at capture time. */
	answerLen: number;
	/** Extracted answer text (Markdown block, textContent). */
	answerText: string | null;
	/** Source links in the answer module (http(s), deduplicated). */
	sources: string[];
	/** aria-busy value of the assist wrapper at capture („true"/"false"/null). */
	busyState: string | null;
	/** Busy transitions + length curve of the stability polls (first 12). */
	pollCurve: string[];
	/** Markdown structure in the answer block. */
	markdown: { p: number; ul: number; ol: number; h: number; streamdown: number };
	/** [data-testid] inventory (short form „id:count"). */
	testids: string[];
	/** Anomaly/challenge hints (recon: empty on a healthy SERP). */
	anomaly: string[];
	/** Result hit count (data-testid="result"). */
	resultCount: number;
	wallMs: number;
}

/** One prompt run of the Duck.ai probe (part B). */
interface ChatProbe {
	label: string;
	prompt: string;
	finalUrl: string;
	/** Model default (text of the model-picker-button). */
	model: string | null;
	/** Answer text (largest child DIV of the assistant message). */
	answerText: string | null;
	answerLen: number;
	/** Markdown structure in the answer block. */
	markdown: { p: number; ul: number; ol: number; h: number; streamdown: number };
	/** „Im Web suchen"-block present (Duck.ai search in the chat)? */
	webSearchBlock: boolean;
	/** FINISH detected (stability) or cap reached? */
	finished: boolean;
	/** Wall time send → FINISH (ms). */
	wallMs: number;
	/** Poll curve (0.3-s snapshots, trimmed to 24 entries). */
	pollCurve: string[];
}

// ── Browser-side kernels (page.evaluate; scrubKernel contract) ────────

/** Minimal element profile for the kernels (no lib.dom). */
interface KEl {
	tagName: string;
	id: string;
	className: string;
	textContent: string | null;
	attributes: { name: string; value: string }[];
	children: KEl[];
	parentElement: KEl | null;
	getAttribute(name: string): string | null;
	querySelector(s: string): KEl | null;
	querySelectorAll(s: string): KEl[];
}

/**
 * Part A — DuckAssist: collects all B0 questions from the live SERP DOM.
 * Pure read kernel; one argument ({label, reqUrl}).
 */
function assistProbeRaw(arg: { label: string; reqUrl: string }): AssistProbe {
	const doc = document as unknown as { querySelectorAll(s: string): KEl[]; querySelector(s: string): KEl | null };
	function q(sel: string): KEl[] {
		return Array.from(doc.querySelectorAll(sel));
	}
	function describe(e: KEl): string {
		return `${e.tagName}#${e.id}.${String(e.className).split(" ").slice(0, 3).join(".")} | ${(e.textContent ?? "").trim().replace(/\s+/g, " ").slice(0, 70)}`;
	}
	// Markdown structure counting — declaration IN the kernel body
	// (fn.toString() serialization survives no module-scope reference; domKernel).
	function countMarkdown(e: KEl): { p: number; ul: number; ol: number; h: number; streamdown: number } {
		function qn(sel: string): number {
			return Array.from(e.querySelectorAll(sel)).length;
		}
		return { p: qn("p"), ul: qn("ul"), ol: qn("ol"), h: qn("h1, h2, h3, h4"), streamdown: qn("[data-streamdown]") };
	}

	const ac = doc.querySelector('[data-testid="duckassist-answer-content"]');
	const assistPresent = ac !== null;

	// Answer text block: the Markdown container in the answer content
	// (recon: div with utility class „space-y-4"); fallback = whole content.
	let textBlock: KEl | null = null;
	if (ac !== null) {
		const blocks = Array.from(ac.querySelectorAll('div[class*="space-y-4"]'));
		textBlock = blocks.length > 0 ? (blocks[0] as KEl) : ac;
	}

	// aria-busy wrapper above the answer (aria-live="polite" container).
	let busyState: string | null = null;
	if (ac !== null) {
		let n: KEl | null = ac.parentElement;
		let steps = 0;
		while (n !== null && steps < 8) {
			const busy = n.getAttribute("aria-busy");
			if (busy !== null) {
				busyState = busy;
				break;
			}
			n = n.parentElement;
			steps += 1;
		}
	}

	// Source links in the answer module (favicon links + more links if any).
	const sources: string[] = [];
	if (ac !== null) {
		for (const a of Array.from(ac.querySelectorAll('a[href^="http"]'))) {
			const h = a.getAttribute("href") ?? "";
			if (h.startsWith("http") && !sources.includes(h)) sources.push(h);
		}
	}

	// Anomaly/challenge hints (202 shell of the html-endpoint equivalent).
	const anomalyEls = q(
		'[data-testid*="anomal" i], [class*="anomal" i], iframe[src*="anomal" i], [id*="anomal" i]',
	);
	const anomaly: string[] = anomalyEls.map(describe);
	const bodyText = (doc.querySelector("body")?.textContent ?? "").trim();
	if (anomaly.length === 0 && bodyText.length < 300 && !assistPresent) {
		anomaly.push(`short-body len=${bodyText.length}`);
	}

	// [data-testid] inventory (short).
	const testidCounts = new Map<string, number>();
	for (const e of q("[data-testid]")) {
		const t = e.getAttribute("data-testid") ?? "?";
		testidCounts.set(t, (testidCounts.get(t) ?? 0) + 1);
	}

	return {
		label: arg.label,
		reqUrl: arg.reqUrl,
		finalUrl: location.href,
		canary: assistPresent || q('[data-testid="result"]').length > 0 ? "ok" : "drift",
		assistPresent,
		answerLen: textBlock === null ? 0 : (textBlock.textContent ?? "").trim().length,
		answerText: textBlock === null ? null : (textBlock.textContent ?? "").trim(),
		sources: sources.slice(0, 12),
		busyState,
		pollCurve: [], // filled on the Node side from the stability polls.
		markdown: textBlock === null ? { p: 0, ul: 0, ol: 0, h: 0, streamdown: 0 } : countMarkdown(textBlock),
		testids: Array.from(testidCounts.entries()).map(([k, v]) => `${k}:${v}`),
		anomaly,
		resultCount: q('[data-testid="result"]').length,
		wallMs: 0,
	};
}

/**
 * Part A — stability poll of the DuckAssist answer: length of the answer
 * text block + aria-busy of the wrapper (300–1000-ms grid, the Node side
 * decides the stop: 2×1 s stable > 80 characters).
 */
function assistPollRaw(): { len: number; busy: string | null } {
	const doc = document as unknown as { querySelector(s: string): KEl | null };
	const ac = doc.querySelector('[data-testid="duckassist-answer-content"]');
	let block: KEl | null = ac;
	if (ac !== null) {
		const blocks = Array.from(ac.querySelectorAll('div[class*="space-y-4"]'));
		if (blocks.length > 0 && blocks[0] !== undefined) block = blocks[0];
	}
	let busy: string | null = null;
	if (block !== null) {
		let n: KEl | null = block.parentElement;
		let steps = 0;
		while (n !== null && steps < 8) {
			const b = n.getAttribute("aria-busy");
			if (b !== null) {
				busy = b;
				break;
			}
			n = n.parentElement;
			steps += 1;
		}
	}
	return { len: block === null ? 0 : (block.textContent ?? "").trim().length, busy };
}

/**
 * Part B — chat poll: streaming snapshot (container count + lengths +
 * button states). One snapshot per poll (300-ms grid).
 */
function chatPollRaw(): { nUser: number; amLens: string; stop: boolean; abort: boolean; send: boolean; lottie: number; body: number } {
	const doc = document as unknown as { querySelectorAll(s: string): KEl[]; querySelector(s: string): KEl | null };
	function q(sel: string): KEl[] {
		return Array.from(doc.querySelectorAll(sel));
	}
	function attr(e: KEl, name: string): string {
		for (const a of e.attributes) {
			if (a.name === name) return a.value;
		}
		return "";
	}
	const ams = q('div[id*="assistant-message"]');
	const amLens: number[] = [];
	for (const a of ams) amLens.push((a.textContent ?? "").length);
	let stop = false;
	let abort = false;
	let send = false;
	for (const b of q("button[aria-label]")) {
		const l = attr(b, "aria-label");
		if (l === "Aufhören zu generieren") stop = true;
		if (l === "Abbrechen") abort = true;
		if (l === "Senden") send = true;
	}
	return {
		nUser: q('[data-testid="user-message"]').length,
		amLens: amLens.join(","),
		stop,
		abort,
		send,
		lottie: q('svg [id^="__lottie_element"]').length,
		body: (doc.querySelector("body")?.textContent ?? "").length,
	};
}

/**
 * Part B — answer extraction after FINISH: largest child DIV of the
 * last assistant message = answer block; model from the picker.
 */
function chatAnswerRaw(): { model: string | null; answerText: string | null; answerLen: number; markdown: { p: number; ul: number; ol: number; h: number; streamdown: number }; webSearchBlock: boolean } {
	const doc = document as unknown as { querySelectorAll(s: string): KEl[]; querySelector(s: string): KEl | null };
	function q(sel: string): KEl[] {
		return Array.from(doc.querySelectorAll(sel));
	}
	// Markdown counting (duplicate from assistProbeRaw — serialization contract).
	function countMarkdown(e: KEl): { p: number; ul: number; ol: number; h: number; streamdown: number } {
		function qn(sel: string): number {
			return Array.from(e.querySelectorAll(sel)).length;
		}
		return { p: qn("p"), ul: qn("ul"), ol: qn("ol"), h: qn("h1, h2, h3, h4"), streamdown: qn("[data-streamdown]") };
	}
	const picker = doc.querySelector('[data-testid="model-picker-button"]');
	const model = picker === null ? null : (picker.textContent ?? "").trim();

	// Assistant messages: largest textContent length = outer container.
	const ams = q('div[id*="assistant-message"]');
	let am: KEl | null = null;
	let amLen = -1;
	for (const a of ams) {
		const l = (a.textContent ?? "").length;
		if (l > amLen) {
			am = a;
			amLen = l;
		}
	}
	if (am === null) {
		return { model, answerText: null, answerLen: 0, markdown: { p: 0, ul: 0, ol: 0, h: 0, streamdown: 0 }, webSearchBlock: false };
	}
	// Answer block = DIRECT-child DIV with the largest textContent length
	// (structure: H3 „Duck.ai sagte" + model badge + [web search] + answer + „2. Meinung").
	let best: KEl | null = null;
	let bestLen = -1;
	let webSearchBlock = false;
	const kids = am.children;
	for (const k of kids) {
		const t = (k.textContent ?? "").trim();
		if (t.startsWith("Im Web suchen")) webSearchBlock = true;
		if (k.tagName === "DIV" && t.length > bestLen) {
			best = k;
			bestLen = t.length;
		}
	}
	return {
		model,
		answerText: best === null ? null : (best.textContent ?? "").trim(),
		answerLen: best === null ? 0 : bestLen,
		markdown: best === null ? { p: 0, ul: 0, ol: 0, h: 0, streamdown: 0 } : countMarkdown(best),
		webSearchBlock,
	};
}

/** Scrubbed kernels for page.evaluate (scrubKernel contract, see above). */
const assistProbe = scrubKernel<(arg: { label: string; reqUrl: string }) => AssistProbe>(assistProbeRaw.toString());
const assistPoll = scrubKernel<() => { len: number; busy: string | null }>(assistPollRaw.toString());
const chatPoll = scrubKernel<() => ReturnType<typeof chatPollRaw>>(chatPollRaw.toString());
const chatAnswer = scrubKernel<() => ReturnType<typeof chatAnswerRaw>>(chatAnswerRaw.toString());

// ── Node side: test sets + flows ──────────────────────────────────────

/** 5 factoid + 4 open questions (plan: 5+5, one open omitted — „woher stammt das Wort ok" is too trivia-philological for DDG-Assist coverage). */
const FACTOID = [
	"wer war der erste mann auf dem mond",
	"wie hoch ist der mount everest",
	"wie viele bundesländer hat deutschland",
	"in welchem jahr fiel die mauer",
	"wie lang ist der nil",
];
const OPEN = [
	"was sind vor- und nachteile von homeoffice",
	"erkläre quantenverschränkung einfach",
	"wärmepumpe oder gaskessel was ist günstiger",
	"gute bücher über römisches reich",
];
const CHAT_PROMPTS = [
	"Erkläre in drei Sätzen, was die Quantenverschränkung ist.",
	"Nenne drei Vorteile von Fahrrad fahren gegenüber dem Auto.",
	"Vergleiche Windkraft und Solarenergie: Ausbau, Kosten und Effizienz in Deutschland.",
	"Was ist der Unterschied zwischen einer Wärmepumpe und einem Gaskessel?",
];

registerShutdownHooks();
const page: Page = await newPage();

/** Random short reading pause between the queries (human grid). */
async function humanBreathe(): Promise<void> {
	await page.waitForTimeout(1_500 + Math.floor(Math.random() * 2_500));
}

/**
 * Part A — visit one DuckAssist SERP: wait for the canary, capture the
 * answer block via stability polls (length stable 2×1 s > 80 characters),
 * then fire the full kernel.
 */
async function probeAssist(label: string, query: string): Promise<AssistProbe> {
	const url = `https://duckduckgo.com/?q=${encodeURIComponent(query)}`;
	const t0 = Date.now();
	await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 });
	scheduleIdleClose();
	// Assist module loads with delay (recon: ~2–8 s); cap 12 s, timeout ≠ error.
	await page
		.waitForSelector('[data-testid="duckassist-answer-content"]', { timeout: 12_000 })
		.catch(() => {});
	const curve: string[] = [];
	let lastLen = -1;
	let stable = 0;
	for (let i = 0; i < 16; i++) {
		const ac = await page.evaluate(assistPoll);
		curve.push(`+${((Date.now() - t0) / 1000).toFixed(1)}s block=${ac.len} busy=${ac.busy ?? "?"}`);
		if (ac.len > 80) {
			stable = ac.len === lastLen ? stable + 1 : 0;
			lastLen = ac.len;
			if (stable >= 2) break; // 2×1 s stable → answer done.
		} else {
			stable = 0;
			lastLen = ac.len;
		}
		await page.waitForTimeout(1_000);
	}
	const info = await page.evaluate(assistProbe, { label, reqUrl: url });
	info.pollCurve = curve.slice(0, 12);
	info.wallMs = Date.now() - t0;
	console.log(
		`\n▶ [assist:${label}] canary=${info.canary} assist=${info.assistPresent ? "JA" : "nein"} ` +
			`len=${info.answerLen} busy=${info.busyState ?? "?"} results=${info.resultCount} ` +
			`anomalie=${info.anomaly.length} wall=${(info.wallMs / 1000).toFixed(1)}s`,
	);
	if (info.answerText !== null) console.log(`  Antwort: ${info.answerText.slice(0, 120)}…`);
	if (info.sources.length > 0) console.log(`  Quellen: ${info.sources.slice(0, 4).join(" , ")}`);
	if (info.anomaly.length > 0) console.log(`  ANOMALIE: ${info.anomaly.join(" ; ")}`);
	return info;
}

/**
 * Part B — one Duck.ai prompt: new chat, type the prompt, Enter,
 * ToS gate („Fortsetzen"), streaming poll until FINISH
 * (amMax > 100 && 8×0.3 s stable && no cancel button), cap 60 s.
 */
async function probeChat(label: string, prompt: string): Promise<ChatProbe> {
	await page.goto("https://duckduckgo.com/chat", { waitUntil: "domcontentloaded", timeout: 30_000 });
	scheduleIdleClose();
	await page.waitForTimeout(3_000);
	// Explicitly new chat (otherwise /chat resumes the last chat).
	const newChat = page.locator('button:has-text("Neuer Chat")').first();
	if (await newChat.isVisible().catch(() => false)) {
		await newChat.click({ force: true });
		await page.waitForTimeout(1_000);
	}
	await page.locator("textarea").first().click({ force: true });
	await page.keyboard.type(prompt, { delay: 25 });
	await page.keyboard.press("Enter");
	// ToS gate (first chat in the profile): click „Fortsetzen" once.
	await page.waitForTimeout(1_200);
	const cont = page.locator('button[aria-label="Fortsetzen"]').first();
	if (await cont.isVisible().catch(() => false)) {
		console.log("  ToS-Gate → Klick auf „Fortsetzen“");
		await cont.click({ force: true });
	}
	const sendT0 = Date.now();
	const curve: string[] = [];
	let lastAm = -1;
	let stable = 0;
	let finished = false;
	for (let i = 0; i < 200; i++) {
		const s = await page.evaluate(chatPoll);
		const amMax = s.amLens.split(",").reduce((m, v) => Math.max(m, Number(v) || 0), 0);
		curve.push(
			`+${((Date.now() - sendT0) / 1000).toFixed(1)}s am=[${s.amLens}] stop=${s.stop ? 1 : 0} ` +
				`abort=${s.abort ? 1 : 0} lottie=${s.lottie} body=${s.body}`,
		);
		if (amMax > 100 && !s.abort) {
			stable = amMax === lastAm ? stable + 1 : 0;
			lastAm = amMax;
			if (stable >= 8) {
				finished = true; // 8×0.3 s ≈ 2.4 s stable — survives web-search pauses (~1–2 s).
				break;
			}
		} else {
			stable = 0;
			lastAm = amMax;
		}
		await page.waitForTimeout(300);
	}
	const ex = await page.evaluate(chatAnswer);
	const info: ChatProbe = {
		label,
		prompt,
		finalUrl: page.url(),
		model: ex.model,
		answerText: ex.answerText,
		answerLen: ex.answerLen,
		markdown: ex.markdown,
		webSearchBlock: ex.webSearchBlock,
		finished,
		wallMs: Date.now() - sendT0,
		pollCurve: curve.slice(0, 24),
	};
	console.log(
		`\n▶ [chat:${label}] finished=${finished ? "JA" : "CAP"} model=${info.model ?? "?"} ` +
			`len=${info.answerLen} webSearch=${info.webSearchBlock ? "JA" : "nein"} wall=${(info.wallMs / 1000).toFixed(1)}s`,
	);
	if (info.answerText !== null) console.log(`  Antwort: ${info.answerText.slice(0, 120)}…`);
	return info;
}

// ── Main flow ─────────────────────────────────────────────────────────

const assist: Record<string, AssistProbe> = {};
const chats: Record<string, ChatProbe> = {};
let assistRawSaved = false;
let chatRawSaved = false;

try {
	// ── Part A: DuckAssist ──
	for (const q of [...FACTOID, ...OPEN]) {
		const label = q.slice(0, 40);
		assist[label] = await probeAssist(label, q);
		// Raw HTML of the first HEALTHY assist SERP (fixture source for B1/B3).
		if (!assistRawSaved && assist[label].assistPresent) {
			const file = path.join(ARTIFACT_DIR, "ddg-assist-raw.html");
			fs.writeFileSync(file, await page.content());
			console.log(`\n  → Roh-HTML (DuckAssist): ${file}`);
			assistRawSaved = true;
		}
		await humanBreathe();
	}

	// ── Part B: Duck.ai chat ──
	for (const [i, prompt] of CHAT_PROMPTS.entries()) {
		const label = `p${i + 1}`;
		chats[label] = await probeChat(label, prompt);
		// Raw HTML of the first FINISHED chat (fixture source for B1/B3).
		if (!chatRawSaved && chats[label].finished && chats[label].answerLen > 100) {
			const file = path.join(ARTIFACT_DIR, "ddg-chat-raw.html");
			fs.writeFileSync(file, await page.content());
			console.log(`\n  → Roh-HTML (Duck.ai-Chat): ${file}`);
			chatRawSaved = true;
		}
		await humanBreathe();
	}
} finally {
	const jsonFile = path.join(ARTIFACT_DIR, "probe-ddg-ai.json");
	fs.writeFileSync(jsonFile, JSON.stringify({ assist, chats }, null, 1));
	console.log(`\n  → Rohdaten: ${jsonFile}`);
	await closeBrowser();
}

// ── Short report ──────────────────────────────────────────────────────
console.log("\n──────────────────────────────");
let hits = 0;
for (const [label, info] of Object.entries(assist)) {
	if (info.assistPresent) hits += 1;
	console.log(
		`${info.assistPresent ? "✓" : "✗"} assist:${label}: canary=${info.canary} len=${info.answerLen} ` +
			`busy=${info.busyState ?? "?"} anomalie=${info.anomaly.length} wall=${(info.wallMs / 1000).toFixed(1)}s`,
	);
}
console.log(`Assist-Quote: ${hits}/${Object.keys(assist).length}`);
for (const [label, info] of Object.entries(chats)) {
	console.log(
		`${info.finished ? "✓" : "✗"} chat:${label}: len=${info.answerLen} model=${info.model ?? "?"} ` +
			`web=${info.webSearchBlock ? "JA" : "nein"} wall=${(info.wallMs / 1000).toFixed(1)}s`,
	);
}
console.log("\nBefund schreiben → test-artifacts/probe-ddg-ai.md (aus probe-ddg-ai.json).");
process.exit(0);