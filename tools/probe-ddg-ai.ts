/**
 * B0 — DuckDuckGo-AI-Quelle-Probe (plan-bing-ddg-ai.md, Schritt B0):
 * die zwei DDG-AI-Oberflächen LIVE im Broker-Profil anfahren und die
 * Fragen beantworten, die B1 (ddgAi.ts + ddgAiDom-Kernel) sonst raten
 * lassen:
 *
 *  (A) DuckAssist — AI-Antwort-Modul im JS-SERP (duckduckgo.com/?q=…):
 *   - Erscheint das Modul für Sachfragen? Quote im Test-Set (5 Factoid
 *     + 4 offene Fragen) → offene Entscheidung #4 (Primär-Quelle).
 *   - DOM-Anker: [data-testid="duckassist-answer-content"] (Recon-Befund),
 *     Wrapper div[aria-live="polite"][aria-busy=…] → Busy-State beim
 *     Streamen beobachtbar?
 *   - Extrahierbarkeit: Text-/Markdown-Block (div.space-y-4 im Antwort-
 *     content), Quellen-Links, data-streamdown-Strukturierung.
 *   - Anomaly-Challenge-Häufigkeit (202-Hülle wie der html-Endpoint)
 *     → offene Entscheidung #6.
 *
 *  (B) Duck.ai-Chat (duckduckgo.com/chat → Redirect auf duck.ai/chat):
 *   - Prompt eintippen (ToS-Gate „Fortsetzen" beim ersten Chat),
 *     Streaming-Poll: FINISH-Erkennung → offene Entscheidung #5.
 *     Recon-Befund: Assistenten-Message = div[id*="assistant-message"]
 *     (id-Muster <uuid>-assistant-message-<n>-<m>, Attribut
 *     data-activeresponse="true"); „Aufhören zu generieren"-Button kippt
 *     NICHT (verweilt im DOM) → Finish = Inhaltsstabilität.
 *   - Modell-Default ([data-testid="model-picker-button"]).
 *   - Antwort-Extraktion: größtes Kind-DIV der Assistant-Message.
 *
 *   npx tsx tools/probe-ddg-ai.ts
 *
 * Artefakte:
 *  - test-artifacts/ddg-assist-raw.html — Roh-HTML einer GESUNDEN
 *    DuckAssist-SERP (erster canary=ok-Lauf; Fixture-Quelle für B1/B3)
 *  - test-artifacts/ddg-chat-raw.html — Roh-HTML eines fertigen Chats
 *  - test-artifacts/probe-ddg-ai.json — alle Probe-Rohdaten (Basis für
 *    den Befund in test-artifacts/probe-ddg-ai.md)
 *
 * Stil: tools/probe-bing.ts (Konsole-Report); Browser via src/browser.ts
 * (Broker-first, newPage(), closeBrowser am Ende). Kernel-Konvention:
 * nur Funktions-DEKLARATIONEN in den Rümpfen (tsx-__name-Falle, A0-Befund)
 * + Array.from() um jedes querySelectorAll.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { Page } from "playwright";
import { newPage, closeBrowser, scheduleIdleClose } from "../src/browser.js";
import { registerShutdownHooks } from "../src/lifecycle.js";
import { scrubKernel } from "../src/domKernel.js";
import { ARTIFACT_DIR } from "../src/paths.js";

// ── Ergebnis-Typen (Node-Seite; im Browser-Kernel nur Struktur) ──────

/** Ein Query-Durchlauf der DuckAssist-Probe (Teil A). */
interface AssistProbe {
	label: string;
	reqUrl: string;
	finalUrl: string;
	/** Canary: Assist-Modul ODER organische Treffer präsent? */
	canary: "ok" | "drift";
	assistPresent: boolean;
	/** textContent-Länge des Antwort-Textblocks zum Erfassungszeitpunkt. */
	answerLen: number;
	/** Extrahierter Antworttext (Markdown-Block, textContent). */
	answerText: string | null;
	/** Quellen-Links im Antwort-Modul (http(s), dedupliziert). */
	sources: string[];
	/** aria-busy-Wert des Assist-Wrappers beim Erfassen („true"/"false"/null). */
	busyState: string | null;
	/** Busy-Übergänge + Längen-Kurve der Stabilitäts-Polls (erste 12). */
	pollCurve: string[];
	/** Markdown-Struktur im Antwortblock. */
	markdown: { p: number; ul: number; ol: number; h: number; streamdown: number };
	/** [data-testid]-Inventar (Kurzform „id:anzahl"). */
	testids: string[];
	/** Anomaly-/Challenge-Hinweise (Recon: leer bei gesunder SERP). */
	anomaly: string[];
	/** Ergebnis-Treffer-Zahl (data-testid="result"). */
	resultCount: number;
	wallMs: number;
}

/** Ein Prompt-Durchlauf der Duck.ai-Probe (Teil B). */
interface ChatProbe {
	label: string;
	prompt: string;
	finalUrl: string;
	/** Modell-Default (Text des model-picker-button). */
	model: string | null;
	/** Antworttext (größtes Kind-DIV der Assistant-Message). */
	answerText: string | null;
	answerLen: number;
	/** Markdown-Struktur im Antwortblock. */
	markdown: { p: number; ul: number; ol: number; h: number; streamdown: number };
	/** „Im Web suchen"-Block vorhanden (Duck.ai-Suche im Chat)? */
	webSearchBlock: boolean;
	/** FINISH erkannt (Stabilität) oder Cap gelaufen? */
	finished: boolean;
	/** Wandzeit Senden → FINISH (ms). */
	wallMs: number;
	/** Poll-Kurve (0.3-s-Snapshots, gekürzt auf 24 Einträge). */
	pollCurve: string[];
}

// ── Browser-seitige Kernel (page.evaluate; scrubKernel-Vertrag) ──────

/** Minimales Element-Profil für die Kernel (kein lib.dom). */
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
 * Teil A — DuckAssist: sammelt alle B0-Fragen aus dem liveen SERP-DOM.
 * Reiner Lese-Kernel; ein Argument ({label, reqUrl}).
 */
function assistProbeRaw(arg: { label: string; reqUrl: string }): AssistProbe {
	const doc = document as unknown as { querySelectorAll(s: string): KEl[]; querySelector(s: string): KEl | null };
	function q(sel: string): KEl[] {
		return Array.from(doc.querySelectorAll(sel));
	}
	function describe(e: KEl): string {
		return `${e.tagName}#${e.id}.${String(e.className).split(" ").slice(0, 3).join(".")} | ${(e.textContent ?? "").trim().replace(/\s+/g, " ").slice(0, 70)}`;
	}
	// Markdown-Struktur-Zählung — Deklaration IM Kernel-Rumpf (fn.toString()-
	// Serialisierung überlebt keine Module-Scope-Referenz; domKernel-Vertrag).
	function countMarkdown(e: KEl): { p: number; ul: number; ol: number; h: number; streamdown: number } {
		function qn(sel: string): number {
			return Array.from(e.querySelectorAll(sel)).length;
		}
		return { p: qn("p"), ul: qn("ul"), ol: qn("ol"), h: qn("h1, h2, h3, h4"), streamdown: qn("[data-streamdown]") };
	}

	const ac = doc.querySelector('[data-testid="duckassist-answer-content"]');
	const assistPresent = ac !== null;

	// Antwort-Textblock: der Markdown-Container im Antwort-Content
	// (Recon: div mit Utility-Klasse „space-y-4"); Fallback = ganzer Content.
	let textBlock: KEl | null = null;
	if (ac !== null) {
		const blocks = Array.from(ac.querySelectorAll('div[class*="space-y-4"]'));
		textBlock = blocks.length > 0 ? (blocks[0] as KEl) : ac;
	}

	// aria-busy-Wrapper über der Antwort (aria-live="polite"-Container).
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

	// Quellen-Links im Antwort-Modul (Favicon-Links + ggf. Mehr-Links).
	const sources: string[] = [];
	if (ac !== null) {
		for (const a of Array.from(ac.querySelectorAll('a[href^="http"]'))) {
			const h = a.getAttribute("href") ?? "";
			if (h.startsWith("http") && !sources.includes(h)) sources.push(h);
		}
	}

	// Anomaly-/Challenge-Hinweise (202-Hülle des html-Endpoints-Äquivalent).
	const anomalyEls = q(
		'[data-testid*="anomal" i], [class*="anomal" i], iframe[src*="anomal" i], [id*="anomal" i]',
	);
	const anomaly: string[] = anomalyEls.map(describe);
	const bodyText = (doc.querySelector("body")?.textContent ?? "").trim();
	if (anomaly.length === 0 && bodyText.length < 300 && !assistPresent) {
		anomaly.push(`short-body len=${bodyText.length}`);
	}

	// [data-testid]-Inventar (kurz).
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
		pollCurve: [], // wird Node-seitig aus den Stabilitäts-Polls gefüllt.
		markdown: textBlock === null ? { p: 0, ul: 0, ol: 0, h: 0, streamdown: 0 } : countMarkdown(textBlock),
		testids: Array.from(testidCounts.entries()).map(([k, v]) => `${k}:${v}`),
		anomaly,
		resultCount: q('[data-testid="result"]').length,
		wallMs: 0,
	};
}

/**
 * Teil A — Stabilitäts-Poll der DuckAssist-Antwort: Länge des Antwort-
 * Textblocks + aria-busy des Wrappers (300–1000-ms-Raster, Node-Seite
 * entscheidet den Stopp: 2×1 s stabil > 80 Zeichen).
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
 * Teil B — Chat-Poll: Streaming-Snapshot (Container-Zählung + Längen +
 * Button-States). Ein Snapshot pro Poll (300-ms-Raster).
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
 * Teil B — Antwort-Extraktion nach FINISH: größtes Kind-DIV der
 * letzten Assistant-Message = Antwortblock; Modell vom Picker.
 */
function chatAnswerRaw(): { model: string | null; answerText: string | null; answerLen: number; markdown: { p: number; ul: number; ol: number; h: number; streamdown: number }; webSearchBlock: boolean } {
	const doc = document as unknown as { querySelectorAll(s: string): KEl[]; querySelector(s: string): KEl | null };
	function q(sel: string): KEl[] {
		return Array.from(doc.querySelectorAll(sel));
	}
	// Markdown-Zählung (Duplicate aus assistProbeRaw — Serialisierungs-Vertrag).
	function countMarkdown(e: KEl): { p: number; ul: number; ol: number; h: number; streamdown: number } {
		function qn(sel: string): number {
			return Array.from(e.querySelectorAll(sel)).length;
		}
		return { p: qn("p"), ul: qn("ul"), ol: qn("ol"), h: qn("h1, h2, h3, h4"), streamdown: qn("[data-streamdown]") };
	}
	const picker = doc.querySelector('[data-testid="model-picker-button"]');
	const model = picker === null ? null : (picker.textContent ?? "").trim();

	// Assistant-Messages: größte textContent-Länge = outer Container.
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
	// Antwortblock = DIRECT-Child-DIV mit größter textContent-Länge
	// (Struktur: H3 „Duck.ai sagte" + Modell-Badge + [Web-Suche] + Antwort + „2. Meinung").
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

/** Gescrubte Kernel für page.evaluate (scrubKernel-Vertrag, s. o.). */
const assistProbe = scrubKernel<(arg: { label: string; reqUrl: string }) => AssistProbe>(assistProbeRaw.toString());
const assistPoll = scrubKernel<() => { len: number; busy: string | null }>(assistPollRaw.toString());
const chatPoll = scrubKernel<() => ReturnType<typeof chatPollRaw>>(chatPollRaw.toString());
const chatAnswer = scrubKernel<() => ReturnType<typeof chatAnswerRaw>>(chatAnswerRaw.toString());

// ── Node-Seite: Test-Sets + Abläufe ──────────────────────────────────

/** 5 Factoid + 4 offene Fragen (Plan: 5+5, eine offen weggelassen — „woher stammt das Wort ok" ist zu trivia-l autologisch für DDG-Assist-Abdeckung). */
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

/** Zufällige kurze Lesepause zwischen den Queries (menschliches Raster). */
async function humanBreathe(): Promise<void> {
	await page.waitForTimeout(1_500 + Math.floor(Math.random() * 2_500));
}

/**
 * Teil A — eine DuckAssist-SERP anfahren: Canary abwarten, Antwort-Block
 * über Stabilitäts-Polls erfassen (Länge stabil 2×1 s > 80 Zeichen),
 * dann den Voll-Kernel feuern.
 */
async function probeAssist(label: string, query: string): Promise<AssistProbe> {
	const url = `https://duckduckgo.com/?q=${encodeURIComponent(query)}`;
	const t0 = Date.now();
	await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 });
	scheduleIdleClose();
	// Assist-Modul lädt verzögert (Recon: ~2–8 s); Cap 12 s, Timeout ≠ Fehler.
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
			if (stable >= 2) break; // 2×1 s stabil → Antwort fertig.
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
 * Teil B — ein Duck.ai-Prompt: neuer Chat, Prompt tippen, Enter,
 * ToS-Gate („Fortsetzen"), Streaming-Poll bis FINISH
 * (amMax > 100 && 8×0.3 s stabil && kein Abbrechen-Button), Cap 60 s.
 */
async function probeChat(label: string, prompt: string): Promise<ChatProbe> {
	await page.goto("https://duckduckgo.com/chat", { waitUntil: "domcontentloaded", timeout: 30_000 });
	scheduleIdleClose();
	await page.waitForTimeout(3_000);
	// Explizit neuer Chat (sonst resumpt /chat den letzten Chat).
	const newChat = page.locator('button:has-text("Neuer Chat")').first();
	if (await newChat.isVisible().catch(() => false)) {
		await newChat.click({ force: true });
		await page.waitForTimeout(1_000);
	}
	await page.locator("textarea").first().click({ force: true });
	await page.keyboard.type(prompt, { delay: 25 });
	await page.keyboard.press("Enter");
	// ToS-Gate (erster Chat im Profil): einmalig „Fortsetzen" klicken.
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
				finished = true; // 8×0.3 s ≈ 2.4 s stabil — übersteht Web-Suche-Pausen (~1–2 s).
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

// ── Hauptablauf ───────────────────────────────────────────────────────

const assist: Record<string, AssistProbe> = {};
const chats: Record<string, ChatProbe> = {};
let assistRawSaved = false;
let chatRawSaved = false;

try {
	// ── Teil A: DuckAssist ──
	for (const q of [...FACTOID, ...OPEN]) {
		const label = q.slice(0, 40);
		assist[label] = await probeAssist(label, q);
		// Roh-HTML der ersten GESUNDEN Assist-SERP (Fixture-Quelle für B1/B3).
		if (!assistRawSaved && assist[label].assistPresent) {
			const file = path.join(ARTIFACT_DIR, "ddg-assist-raw.html");
			fs.writeFileSync(file, await page.content());
			console.log(`\n  → Roh-HTML (DuckAssist): ${file}`);
			assistRawSaved = true;
		}
		await humanBreathe();
	}

	// ── Teil B: Duck.ai-Chat ──
	for (const [i, prompt] of CHAT_PROMPTS.entries()) {
		const label = `p${i + 1}`;
		chats[label] = await probeChat(label, prompt);
		// Roh-HTML des ersten FERTIGEN Chats (Fixture-Quelle für B1/B3).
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

// ── Kurz-Report ───────────────────────────────────────────────────────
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