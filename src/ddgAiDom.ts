/**
  * DOM extraction for the DuckDuckGo AI surfaces (DuckAssist + Duck.ai).
 *
  * IMPORTANT: this file is deliberately „erasable TS" — types, interfaces and
  * annotations are only stripped by tsx/esbuild (tsconfig:
  * `erasableSyntaxOnly`), the runtime structure stays identical to plain JS.
  * Only then does the kernel serialize cleanly into the browser via
  * `page.evaluate()`. page.evaluate takes `fn.toString()` literally and carries
  * only the given function over — module-scope values do NOT survive the
  * serialization. Therefore:
  *  - no imports in KERNEL BODIES (the only import below is a node-side
  *    top-level call at module-load time — pattern
  *    src/ddgDom.ts; data-flow docs: src/domKernel.ts);
  *  - DOM access structurally typed (ElementLike below — no
  *    lib.dom, no Node imports);
  *  - kernel bodies contain ONLY function DECLARATIONS (no
  *    arrow functions): tsx ≥ 4.21 minifies arrow functions to
  *    `__name(...)` EXPRESSIONS in the body, and the scrubKernel regex
  *    doesn't catch nested parens (A0 finding §4; B0 note to B1:
  *    „nur Funktions-DEKLARATIONEN in fn.toString()-Rümpfen, Array.from()
  *    um jedes querySelectorAll").
 *
  * Convention contract for DOM evaluate kernel files (parserDom.ts,
  * ddgDom.ts, bingDom.ts): erasable syntax only, no module-scope
  * constants in kernel bodies, scrub helpers only node-side —
  * common place + rationale: src/domKernel.ts.
 *
 * ---------------------------------------------------------------------------
  * Live findings of the sources (Dec 2026, probe tools/probe-ddg-ai.ts; full
  * dossier: test-artifacts/probe-ddg-ai.md):
 * ---------------------------------------------------------------------------
  * A) DuckAssist — AI answer module in the JS SERP `https://duckduckgo.com/?q=…`
  *  - Canary / answer module: `[data-testid="duckassist-answer-content"]`
  *    (stable in 9/9 pass dumps; missing on a miss → instead
  *    `[data-testid="duckassist-action-button"]`).
  *  - Answer text block: first `div[class*="space-y-4"]` INSIDE the
  *    answer-content (textContent = clean running text); fallback =
  *    answer-content itself.
  *  - Busy wrapper: `div[aria-live="polite"]` with `aria-busy="true|false"`
  *    (parent chain ≤ 8 up); "false" = stream done, null = module missing.
  *  - Sources: `answer-content a[href^="http"]` (deduplicated, 1–3/answer).
  *  - Markdown structure: `p`, `ul/ol`, `h1–h4`, `[data-streamdown]`.
  *  - Organic hits (canary B): `[data-testid="result"]`.
  *  - Stability rule: text block > 80 characters + 2×1 s unchanged → done.
 *
  * B) Duck.ai chat — `https://duckduckgo.com/chat` (redirect to duck.ai)
  *  - Assistant message: `div[id*="assistant-message"]` (id pattern
  *    `<uuid>-assistant-message-<n>-<m>`; H3 „Duck.ai sagte" + model badge
  *    + possibly „Im Web suchen" block + answer).
  *  - Answer block: DIRECT-Child-DIV with largest textContent length.
  *  - Model badge: first `<strong>` of the assistant MESSAGE (default „GPT-6
  *    Luna"; the picker carries NO data-testid, but
  *    aria-label="Modell wechseln" → scrape badge from the answer header;
  *    the header DIV is a sibling DIV of the answer block).
  *  - Finish signal (B0 §2): CONTENT STABILITY — amMax > 100 + 8×0.3 s
  *    unchanged + no button aria-label="Abbrechen". The
  *    „Aufhören zu generieren" button stays in the DOM even after FINISH,
  *    aria-busy is missing in the chat DOM, Lottie count only telemetry.
 *
  * Extraction strategy (one combined kernel, `extractDdgAiAnswer`):
  *  - BOTH surfaces in one page.evaluate round (a page typically carries
  *    only one; the missing flanking side delivers zero stats),
  *  - Assist: answer-content → space-y-4 block → text + sources + busy;
  *    canary = module OR organic hits present ("drift" only if
  *    neither — challenge shell/layout drift),
  *  - Chat: largest assistant message → largest direct-child DIV → text +
  *    model badge; canary = message present,
  *  - two lean poll kernels (assistPoll/chatPoll) for the
  *    stability polls in the runner (src/ddgAi.ts) — pure read snapshots.
 */

// ---------------------------------------------------------------------------
// Narrow structural DOM shape (runs in the browser, but is checked node-side
// by tsc — hence own minimal shape instead of lib.dom/@types/node).
// ---------------------------------------------------------------------------

/** DOM element (structural minimal shape; only what the kernels use). */
interface ElementLike {
	tagName: string;
		/** Direct children (real: HTMLCollection — iterable like an array). */
	children: ElementLike[];
	parentElement: ElementLike | null;
	textContent: string | null;
	getAttribute(name: string): string | null;
	querySelector(selector: string): ElementLike | null;
	querySelectorAll(selector: string): ElementLike[];
}

/**
  * Browser global of the kernel (document): structural declaration
  * (tsconfig has no lib.dom; the browser provides it at runtime).
 */
declare const document: {
	querySelector(selector: string): ElementLike | null;
	querySelectorAll(selector: string): ElementLike[];
};

// ---------------------------------------------------------------------------
// Result types (mirror of the canonical types in src/types.ts; ddgAiDom.ts
// stays serialization-safe WITHOUT imports — like ddgDom.ts the types are
// defined locally here; src/ddgAi.ts types against types.ts, structurally
// identical).
// ---------------------------------------------------------------------------

/** Diagnostics counters of the DuckAssist page (mirror of DdgAiAssistStats). */
interface DdgAiAssistStatsLocal {
	modules: number;
	answerLen: number;
	sources: number;
	results: number;
	canary: "ok" | "drift";
}

/** DuckAssist flank (mirror of DdgAiAssistExtraction). */
interface DdgAiAssistExtractionLocal {
	answer: string | null;
	sources: string[];
	busy: string | null;
	stats: DdgAiAssistStatsLocal;
}

/** Diagnostics counters of the Duck.ai chat page (mirror of DdgAiChatStats). */
interface DdgAiChatStatsLocal {
	messages: number;
	answerLen: number;
	canary: "ok" | "drift";
}

/** Duck.ai flank (mirror of DdgAiChatExtraction). */
interface DdgAiChatExtractionLocal {
	answer: string | null;
	model: string | null;
	webSearchBlock: boolean;
	stats: DdgAiChatStatsLocal;
}

/** Combined result (mirror of DdgAiExtractResult). */
interface DdgAiExtractResultLocal {
	assist: DdgAiAssistExtractionLocal;
	chat: DdgAiChatExtractionLocal;
}

/** Assist poll snapshot (mirror of DdgAiAssistPoll). */
interface DdgAiAssistPollLocal {
	len: number;
	busy: string | null;
}

/** Chat poll snapshot (mirror of DdgAiChatPoll). */
interface DdgAiChatPollLocal {
	amMax: number;
	abort: boolean;
	lottie: number;
}

// ---------------------------------------------------------------------------
// Combined kernel: assist module AND chat answer from one round.
// Deliberately SYNCHRONOUS (like extractDdgSerp): pure DOM read path without
// own asynchronicity — the page.evaluate contract stays Promise-shaped.
// ---------------------------------------------------------------------------

/**
  * Extracts both DDG AI surfaces from the DOM. One combined export
  * (domKernel contract „one kernel export per engine purpose" — the purpose
  * here is the DDG AI search; the two surfaces living on
  * different pages deliver the missing flank as
  * zero-stats/answer:null).
 */
function extractDdgAiAnswerImpl(): DdgAiExtractResultLocal {
		/** Collider-free text smoothing (INSIDE the function: no
	 	 * module-scope helpers — page.evaluate serializes only this function). */
	function normText(text: string | null | undefined): string {
		return (text || "").replace(/\s+/g, " ").trim();
	}

		/** Answer text block: first div.space-y-4 in the container, else container. */
	function answerBlock(container: ElementLike): ElementLike {
		const blocks = Array.from(container.querySelectorAll('div[class*="space-y-4"]'));
		if (blocks.length > 0 && blocks[0] !== undefined) return blocks[0];
		return container;
	}

		/** aria-busy of the busy wrapper (parent chain ≤ 8 up; null = no find). */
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

		// ── Flank A: DuckAssist ───────────────────────────────────────────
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

		// ── Flank B: Duck.ai chat ─────────────────────────────────────────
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
			// Answer block = DIRECT-Child-DIV with largest textContent length
			// (structure: H3 „Duck.ai sagte" + model badge + possibly [Web-Suche]
			// + answer + „2. Meinung").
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
	// Model badge from the answer header: first <strong> of the MESSAGE
	// (nested, e.g. <strong>…<strong>GPT-6</strong> Luna</strong>).
	// Deliberately looked up at the message container instead of the answer
	// block: the header DIV with the badge is a SIBLING DIV of the answer
	// block (fixture finding B1) — the answer block itself carries no <strong>.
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
							// Canary: assist module OR organic hits present → "ok";
							// only if neither is there (challenge shell,
							// layout drift) → "drift". Module missing on an intact
							// SERP is a transitive miss (B0 §1), NOT drift.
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
// Poll kernels for the stability polls in the runner (src/ddgAi.ts) —
// pure read snapshots, 1:1 the mechanisms from the B0 finding.
// ---------------------------------------------------------------------------

/**
  * Assist poll: length of the answer text block + aria-busy of the wrapper.
  * The runner stops at len > 80 + 2×1 s unchanged (B0 §1).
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
  * Chat poll: streaming snapshot (amMax + „Abbrechen" button + Lottie
  * telemetry). The runner detects FINISH via content stability
  * (amMax > 100 + 8×0.3 s unchanged + no abort; B0 §2).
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
// Export: scrubbed, typed kernels (pattern from src/ddgDom.ts) —
// tsx-__name scrub + new-Function rebuild, so the exports can go
// directly to page.evaluate() (self-contained browser source).
// ---------------------------------------------------------------------------

// Node-side import (top-level, never inside a kernel body): common
// __name scrub, SSOT src/domKernel.ts.
import { scrubKernel } from "./domKernel.js";
import type {
	DdgAiAssistPoll,
	DdgAiChatPoll,
	DdgAiExtractResult,
} from "./types.js";

/**
  * DDG-AI combined kernel: { assist, chat } from one page.evaluate round
  * (src/ddgAi.ts). Built eagerly + cleaned (see module doc: __name trap,
  * scrubKernel from domKernel.ts).
 */
export const extractDdgAiAnswer: () => Promise<DdgAiExtractResult> =
	scrubKernel<() => Promise<DdgAiExtractResult>>(extractDdgAiAnswerImpl.toString());

/** Assist stability poll (1-s cadence; runner stop: len > 80 + 2× stable). */
export const pollDdgAssistAnswer: () => Promise<DdgAiAssistPoll> =
	scrubKernel<() => Promise<DdgAiAssistPoll>>(pollDdgAssistAnswerImpl.toString());

/** Chat streaming poll (0.3-s cadence; finish = content stability). */
export const pollDdgChatAnswer: () => Promise<DdgAiChatPoll> =
	scrubKernel<() => Promise<DdgAiChatPoll>>(pollDdgChatAnswerImpl.toString());