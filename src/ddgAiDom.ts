/**
 * DOM-Extraktion für die DuckDuckGo-AI-Oberflächen (DuckAssist + Duck.ai).
 *
 * WICHTIG: Diese Datei ist bewusst „erasable TS" — Typen, Interfaces und
 * Annotationen werden von tsx/esbuild nur weggestrippt (tsconfig:
 * `erasableSyntaxOnly`), die Laufzeitstruktur bleibt identisch zu Plain JS.
 * Nur so serialisiert sich der Kernel für `page.evaluate()` sauber in den
 * Browser. page.evaluate nimmt `fn.toString()` wörtlich und überträgt NUR
 * die übergebene Funktion — Module-Scope-Werte überleben die
 * Serialisierung nicht. Deshalb:
 *  - keine Imports in KERNEL-RÜMPFEN (der einzige Import unten ist ein
 *    node-seitiger Top-Level-Aufruf beim Modul-Ladezeitpunkt — Muster
 *    src/ddgDom.ts; Datenfluss-Doku: src/domKernel.ts);
 *  - DOM-Zugriffe strukturell typisiert (ElementLike unten — kein
 *    lib.dom, keine Node-Imports);
 *  - Kernel-Rümpfe enthalten NUR Funktions-DEKLARATIONEN (keine
 *    Pfeilfunktionen): tsx ≥ 4.21 minifiziert Pfeilfunktionen zu
 *    `__name(...)`-AUSDRÜCKEN im Rumpf, und die scrubKernel-Regex erfasst
 *    verschachtelte Klammern nicht (A0-Befund §4; B0-Hinweis an B1:
 *    „nur Funktions-DEKLARATIONEN in fn.toString()-Rümpfen, Array.from()
 *    um jedes querySelectorAll").
 *
 * Konventions-Vertrag für DOM-Evaluate-Kernel-Dateien (parserDom.ts,
 * ddgDom.ts, bingDom.ts): erasable Syntax only, keine Module-Scope-
 * Konstanten in Kernel-Rümpfen, Scrub-Helpers nur node-seitig —
 * gemeinsamer Ort + Begründung: src/domKernel.ts.
 *
 * ---------------------------------------------------------------------------
 * Live-Befund der Quellen (Dez 2026, Probe tools/probe-ddg-ai.ts; volles
 * Dossier: test-artifacts/probe-ddg-ai.md):
 * ---------------------------------------------------------------------------
 * A) DuckAssist — AI-Antwort-Modul im JS-SERP `https://duckduckgo.com/?q=…`
 *  - Canary / Antwort-Modul: `[data-testid="duckassist-answer-content"]`
 *    (stabil in 9/9 Pass-Dumps; fehlt beim Miss → dafür
 *    `[data-testid="duckassist-action-button"]`).
 *  - Antwort-Textblock: erstes `div[class*="space-y-4"]` INNERHALB des
 *    answer-content (textContent = sauberer Fließtext); Fallback =
 *    answer-content selbst.
 *  - Busy-Wrapper: `div[aria-live="polite"]` mit `aria-busy="true|false"`
 *    (Parent-Chain ≤ 8 hoch); "false" = Stream fertig, null = Modul fehlt.
 *  - Quellen: `answer-content a[href^="http"]` (dedupliziert, 1–3/Antwort).
 *  - Markdown-Struktur: `p`, `ul/ol`, `h1–h4`, `[data-streamdown]`.
 *  - Organische Treffer (Canary-B): `[data-testid="result"]`.
 *  - Stabilitäts-Regel: Textblock > 80 Zeichen + 2×1 s unverändert → fertig.
 *
 * B) Duck.ai-Chat — `https://duckduckgo.com/chat` (Redirect auf duck.ai)
 *  - Assistenten-Message: `div[id*="assistant-message"]` (id-Muster
 *    `<uuid>-assistant-message-<n>-<m>`; H3 „Duck.ai sagte" + Modell-Badge
 *    + ggf. „Im Web suchen"-Block + Antwort).
 *  - Antwort-Block: DIRECT-Child-DIV mit größter textContent-Länge.
 *  - Modell-Badge: erstes `<strong>` der Assistant-MESSAGE (Default „GPT-6
 *    Luna"; der Picker trägt KEIN data-testid, sondern
 *    aria-label="Modell wechseln" → Badge aus dem Antwort-Header scrapen;
 *    das Header-DIV ist ein Geschwister-DIV des Antwort-Blocks).
 *  - Finish-Signal (B0 §2): INHALTSSTABILITÄT — amMax > 100 + 8×0.3 s
 *    unverändert + kein Button aria-label="Abbrechen". Der
 *    „Aufhören zu generieren"-Button verweilt auch nach FINISH im DOM,
 *    aria-busy fehlt im Chat-DOM, Lottie-Count nur Telemetrie.
 *
 * Extraktions-Strategie (ein Kombi-Kernel, `extractDdgAiAnswer`):
 *  - BEIDE Oberflächen in einem page.evaluate-Rundlauf (eine Seite trägt
 *    typischerweise nur eine; die fehlende Flanke liefert Zero-Stats),
 *  - Assist: answer-content → space-y-4-Block → Text + Quellen + busy;
 *    Canary = Modul ODER organische Treffer präsent ("drift" nur wenn
 *    keins von beiden — Challenge-Hülle/Layout-Drift),
 *  - Chat: größte Assistant-Message → größtes Direct-Child-DIV → Text +
 *    Modell-Badge; Canary = Message präsent,
 *  - zwei schlanke Poll-Kernel (assistPoll/chatPoll) für die
 *    Stabilitäts-Polls im Runner (src/ddgAi.ts) — reine Lese-Snapshots.
 */

// ---------------------------------------------------------------------------
// Schmale strukturelle DOM-Form (läuft im Browser, wird aber node-seitig
// von tsc geprüft — daher eigene Minimalform statt lib.dom/@types/node).
// ---------------------------------------------------------------------------

/** DOM-Element (strukturelle Minimalform; nur was die Kernel nutzen). */
interface ElementLike {
	tagName: string;
	/** Direct Children (echt: HTMLCollection — iterierbar wie ein Array). */
	children: ElementLike[];
	parentElement: ElementLike | null;
	textContent: string | null;
	getAttribute(name: string): string | null;
	querySelector(selector: string): ElementLike | null;
	querySelectorAll(selector: string): ElementLike[];
}

/**
 * Browser-Global des Kernels (document): strukturelles Deklarieren
 * (tsconfig hat kein lib.dom; zur Laufzeit stellt sie der Browser).
 */
declare const document: {
	querySelector(selector: string): ElementLike | null;
	querySelectorAll(selector: string): ElementLike[];
};

// ---------------------------------------------------------------------------
// Ergebnis-Typen (Spiegel der kanonischen Typen in src/types.ts; ddgAiDom.ts
// bleibt serialisierungsfest OHNE Imports — wie ddgDom.ts werden die Typen
// hier lokal definiert; src/ddgAi.ts typisiert gegen types.ts, strukturell
// deckungsgleich).
// ---------------------------------------------------------------------------

/** Diagnose-Zähler der DuckAssist-Seite (Spiegel DdgAiAssistStats). */
interface DdgAiAssistStatsLocal {
	modules: number;
	answerLen: number;
	sources: number;
	results: number;
	canary: "ok" | "drift";
}

/** DuckAssist-Flanke (Spiegel DdgAiAssistExtraction). */
interface DdgAiAssistExtractionLocal {
	answer: string | null;
	sources: string[];
	busy: string | null;
	stats: DdgAiAssistStatsLocal;
}

/** Diagnose-Zähler der Duck.ai-Chat-Seite (Spiegel DdgAiChatStats). */
interface DdgAiChatStatsLocal {
	messages: number;
	answerLen: number;
	canary: "ok" | "drift";
}

/** Duck.ai-Flanke (Spiegel DdgAiChatExtraction). */
interface DdgAiChatExtractionLocal {
	answer: string | null;
	model: string | null;
	webSearchBlock: boolean;
	stats: DdgAiChatStatsLocal;
}

/** Kombi-Ergebnis (Spiegel DdgAiExtractResult). */
interface DdgAiExtractResultLocal {
	assist: DdgAiAssistExtractionLocal;
	chat: DdgAiChatExtractionLocal;
}

/** Assist-Poll-Snapshot (Spiegel DdgAiAssistPoll). */
interface DdgAiAssistPollLocal {
	len: number;
	busy: string | null;
}

/** Chat-Poll-Snapshot (Spiegel DdgAiChatPoll). */
interface DdgAiChatPollLocal {
	amMax: number;
	abort: boolean;
	lottie: number;
}

// ---------------------------------------------------------------------------
// Kombi-Kernel: Assist-Modul UND Chat-Antwort aus einem Rundlauf.
// Bewusst SYNCHRON (wie extractDdgSerp): reiner DOM-Lesepfad ohne eigene
// Asynchronität — der page.evaluate-Contract bleibt Promise-förmig.
// ---------------------------------------------------------------------------

/**
 * Extrahiert beide DDG-AI-Oberflächen aus dem DOM. Ein Kombi-Export
 * (domKernel-Vertrag „ein Kernel-Export pro Engine-Zweck" — der Zweck
 * hier ist die DDG-AI-Suche; die beiden Oberflächen living auf
 * verschiedenen Seiten liefern die jeweils fehlende Flanke als
 * Zero-Stats/answer:null).
 */
function extractDdgAiAnswerImpl(): DdgAiExtractResultLocal {
	/** Kollider-freie Text-Glättung (INNERHALB der Funktion: keine
	 * Module-Scope-Helpers — page.evaluate serialisiert nur diese Funktion). */
	function normText(text: string | null | undefined): string {
		return (text || "").replace(/\s+/g, " ").trim();
	}

	/** Antwort-Textblock: erstes div.space-y-4 IM Container, sonst Container. */
	function answerBlock(container: ElementLike): ElementLike {
		const blocks = Array.from(container.querySelectorAll('div[class*="space-y-4"]'));
		if (blocks.length > 0 && blocks[0] !== undefined) return blocks[0];
		return container;
	}

	/** aria-busy des Busy-Wrappers (Parent-Chain ≤ 8 hoch; null = kein Fund). */
	function busyState(el: ElementLike): string | null {
		let node: ElementLike | null = el.parentElement;
		let steps = 0;
		while (node !== null && steps < 8) {
			const busy = node.getAttribute("aria-busy");
			if (busy !== null) return busy;
			node = node.parentElement;
			steps += 1;
		}
		return null;
	}

	// ── Flanke A: DuckAssist ───────────────────────────────────────────
	const ac = document.querySelector('[data-testid="duckassist-answer-content"]');
	const resultCount = Array.from(document.querySelectorAll('[data-testid="result"]')).length;

	let assistAnswer: string | null = null;
	const assistSources: string[] = [];
	let assistBusy: string | null = null;
	let assistAnswerLen = 0;
	if (ac !== null) {
		const block = answerBlock(ac);
		assistAnswer = normText(block.textContent) || null;
		assistAnswerLen = (block.textContent || "").trim().length;
		assistBusy = busyState(block);
		for (const anchor of Array.from(ac.querySelectorAll('a[href^="http"]'))) {
			const href = anchor.getAttribute("href") || "";
			if (href.indexOf("http") === 0 && assistSources.indexOf(href) < 0) {
				assistSources.push(href);
			}
		}
	}

	// ── Flanke B: Duck.ai-Chat ─────────────────────────────────────────
	const messages = Array.from(document.querySelectorAll('div[id*="assistant-message"]'));
	let am: ElementLike | null = null;
	let amLen = -1;
	for (const message of messages) {
		const len = (message.textContent || "").length;
		if (len > amLen) {
			am = message;
			amLen = len;
		}
	}

	let chatAnswer: string | null = null;
	let chatModel: string | null = null;
	let chatAnswerLen = 0;
	let webSearchBlock = false;
	if (am !== null) {
		// Antwort-Block = DIRECT-Child-DIV mit größter textContent-Länge
		// (Struktur: H3 „Duck.ai sagte" + Modell-Badge + ggf. [Web-Suche]
		// + Antwort + „2. Meinung").
		let best: ElementLike | null = null;
		let bestLen = -1;
		for (const kid of Array.from(am.children)) {
			const text = (kid.textContent || "").trim();
			if (text.indexOf("Im Web suchen") === 0) webSearchBlock = true;
			if (kid.tagName === "DIV" && text.length > bestLen) {
				best = kid;
				bestLen = text.length;
			}
		}
		if (best !== null) {
			chatAnswerLen = bestLen;
			chatAnswer = normText(best.textContent) || null;
		}
	}
	// Modell-Badge aus dem Antwort-Header: erstes <strong> der MESSAGE
	// (verschachtelt, z. B. <strong>…<strong>GPT-6</strong> Luna</strong>).
	// Bewusst am Message-Container statt am Antwort-Block gesucht: das
	// Header-DIV mit dem Badge ist ein GESCHWISTER-DIV des Antwort-Blocks
	// (Fixture-Befund B1) — der Antwort-Block selbst trägt kein <strong>.
	if (am !== null) {
		const badge = am.querySelector("strong");
		if (badge !== null) chatModel = normText(badge.textContent) || null;
	}

	return {
		assist: {
			answer: assistAnswer,
			sources: assistSources,
			busy: assistBusy,
			stats: {
				modules: ac === null ? 0 : 1,
				answerLen: assistAnswerLen,
				sources: assistSources.length,
				results: resultCount,
				// Canary: Assist-Modul ODER organische Treffer präsent → "ok";
				// nur wenn keins von beiden da ist (Challenge-Hülle,
				// Layout-Drift) → "drift". Modul fehlt bei intakter SERP ist
				// ein transitiver Miss (B0 §1), KEIN Drift.
				canary: ac !== null || resultCount > 0 ? "ok" : "drift",
			},
		},
		chat: {
			answer: chatAnswer,
			model: chatModel,
			webSearchBlock,
			stats: {
				messages: messages.length,
				answerLen: chatAnswerLen,
				canary: messages.length > 0 ? "ok" : "drift",
			},
		},
	};
}

// ---------------------------------------------------------------------------
// Poll-Kernel für die Stabilitäts-Polls im Runner (src/ddgAi.ts) —
// reine Lese-Snapshots, 1:1 die Mechanismen aus dem B0-Befund.
// ---------------------------------------------------------------------------

/**
 * Assist-Poll: Länge des Antwort-Textblocks + aria-busy des Wrappers.
 * Der Runner stoppt bei len > 80 + 2×1 s unverändert (B0 §1).
 */
function pollDdgAssistAnswerImpl(): DdgAiAssistPollLocal {
	function normText(text: string | null | undefined): string {
		return (text || "").replace(/\s+/g, " ").trim();
	}
	function answerBlock(container: ElementLike): ElementLike {
		const blocks = Array.from(container.querySelectorAll('div[class*="space-y-4"]'));
		if (blocks.length > 0 && blocks[0] !== undefined) return blocks[0];
		return container;
	}
	function busyState(el: ElementLike): string | null {
		let node: ElementLike | null = el.parentElement;
		let steps = 0;
		while (node !== null && steps < 8) {
			const busy = node.getAttribute("aria-busy");
			if (busy !== null) return busy;
			node = node.parentElement;
			steps += 1;
		}
		return null;
	}
	const ac = document.querySelector('[data-testid="duckassist-answer-content"]');
	if (ac === null) return { len: 0, busy: null };
	const block = answerBlock(ac);
	return { len: normText(block.textContent).length, busy: busyState(block) };
}

/**
 * Chat-Poll: Streaming-Snapshot (amMax + „Abbrechen"-Button + Lottie-
 * Telemetrie). Der Runner erkennt FINISH über Inhaltsstabilität
 * (amMax > 100 + 8×0.3 s unverändert + kein abort; B0 §2).
 */
function pollDdgChatAnswerImpl(): DdgAiChatPollLocal {
	let amMax = 0;
	for (const message of Array.from(document.querySelectorAll('div[id*="assistant-message"]'))) {
		amMax = Math.max(amMax, (message.textContent || "").length);
	}
	let abort = false;
	for (const button of Array.from(document.querySelectorAll("button[aria-label]"))) {
		if (button.getAttribute("aria-label") === "Abbrechen") abort = true;
	}
	const lottie = Array.from(document.querySelectorAll('svg [id^="__lottie_element"]')).length;
	return { amMax, abort, lottie };
}

// ---------------------------------------------------------------------------
// Export: gescrubte, typisierte Kernel (Muster aus src/ddgDom.ts) —
// tsx-__name-Scrub + new-Function-Rebuild, damit die Exporte direkt an
// page.evaluate() gehen können (selfenthaltender Browser-Quelltext).
// ---------------------------------------------------------------------------

// Node-seitiger Import (top-level, nie in einem Kernel-Rumpf): gemeinsamer
// __name-Scrub, SSOT src/domKernel.ts.
import { scrubKernel } from "./domKernel.js";
import type {
	DdgAiAssistPoll,
	DdgAiChatPoll,
	DdgAiExtractResult,
} from "./types.js";

/**
 * DDG-AI-Kombi-Kernel: { assist, chat } aus einem page.evaluate-Rundlauf
 * (src/ddgAi.ts). Eager gebaut + bereinigt (siehe Modul-Doc: __name-Falle,
 * scrubKernel aus domKernel.ts).
 */
export const extractDdgAiAnswer: () => Promise<DdgAiExtractResult> =
	scrubKernel<() => Promise<DdgAiExtractResult>>(extractDdgAiAnswerImpl.toString());

/** Assist-Stabilitäts-Poll (1-s-Raster; Runner-Stop: len > 80 + 2× stabil). */
export const pollDdgAssistAnswer: () => Promise<DdgAiAssistPoll> =
	scrubKernel<() => Promise<DdgAiAssistPoll>>(pollDdgAssistAnswerImpl.toString());

/** Chat-Streaming-Poll (0,3-s-Raster; Finish = Inhaltsstabilität). */
export const pollDdgChatAnswer: () => Promise<DdgAiChatPoll> =
	scrubKernel<() => Promise<DdgAiChatPoll>>(pollDdgChatAnswerImpl.toString());