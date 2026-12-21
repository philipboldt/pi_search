import {
	newPage,
	scheduleIdleClose,
	withBrowserLock,
} from "./browser.js";
import { extractDdgAiAnswer, pollDdgAssistAnswer, pollDdgChatAnswer } from "./ddgAiDom.js";
import { createDeadline, type DeadlineController } from "./deadline.js";
import { GoogleSearchError } from "./errors.js";
import { humanType } from "./human.js";
import type { PhaseTracker } from "./phases.js";
import { combinedSignal, makeStep, raceAbort, sleep } from "./runtime.js";
import type {
	DdgAiChatStats,
	DdgAiAssistStats,
	DdgAiExtractResult,
	DdgAiSearchResponse,
} from "./types.js";

/**
  * DuckDuckGo AI search (step B1 of plan-bing-ddg-ai.md): the
  * AI summary from DuckDuckGo — DuckAssist answer module in the
  * JS SERP, Duck.ai chat as fallback chain. Lean brother of
  * aiSearch.ts (googleAiSearch), but with the DDG robustness from
  * duckduckgo.ts (shared deadline, raceAbort, partial-result-instead-of-throw,
  * canary).
 *
  * Source + selectors: B0 source probe (tools/probe-ddg-ai.ts, full
  * dossier test-artifacts/probe-ddg-ai.md; findings header in src/ddgAiDom.ts):
 *
  *  A) DuckAssist (primary, B0 decision §3): `https://duckduckgo.com/?q=…`
  *     — AI answer module in the JS SERP, SERP-close, source links, no
  *     streaming (exact Google AI Overview analogy). Quote in the probe set:
  *     4/9 (44 %) first pass, 9/9 (100 %) WITH ONE RETRY — the miss is
  *     transitive per navigation (A/B bucketing), not query-
  *     deterministic → retry mandatory on a miss (cheap, ~5 s).
  *     Stability rule: text block > 80 characters + 2×1 s unchanged
  *     (early break); accept threshold 20 characters + stability in the
  *     poll window for shorter factoid answers (B1 fine-tuning after
  *     live run: B0 set had complete answers with 32/65 characters).
  *  B) Duck.ai chat (fallback, B0 decision §3): `duckduckgo.com/chat`
  *     (redirect to duck.ai) → „Neuer Chat" → humanType + Enter →
  *     ToS gate („Fortsetzen", once per profile) → streaming poll.
  *     Finish signal = content stability (amMax > 100 + 8×0.3 s stable +
  *     no „Abbrechen" button; the stop button does NOT flip after FINISH,
  *     B0 §2). Latency 2.5–6.6 s.
 *
  * Fallback chain (B0 decision): assist → ONE retry of the SERP → on
  * further miss and remaining budget > ~12 s Duck.ai chat → both empty =
  * partial result summary:null (NO error — analogous to Google „nicht jede
  * Query hat eine AI Overview").
 *
  * Run form (mirror of duckduckgo.ts/aiSearch.ts):
  *   withBrowserLock (serial against parallel tool calls, like aiSearch) →
  *   own page in the (warm) broker context via newPage() → direct URL →
  *   assist polls → possibly chat fallback → page.close() ALWAYS in finally +
  *   scheduleIdleClose().
 *
  * Deadline: own DeadlineController with default 30 s (chat streaming
  * needs more budget than a SERP search), if none is handed over —
  * like for duckDuckGoSearch() B2 wires a shared controller
  * through. Phase caps clamp to the remaining budget; combinedSignal() chains
  * user signal + remaining budget (raceAbort pattern from runtime.ts): a
  * user-signal abort flies through, a deadline overrun delivers a
  * PARTIAL RESULT instead of a throw.
 *
  * Anomaly challenge (B0 #6): 0/14 navigations — the JS SERP is (unlike
  * html.duckduckgo.com) not IP-addressed throttled; graceful
  * degrade only needs the canary mechanism, no separate path.
 */

/** DuckAssist SERP endpoint (JS-rendered; see module doc + ddgAiDom.ts). */
const DDG_ASSIST_URL_BASE = "https://duckduckgo.com/";
/** Duck.ai chat entry (redirect to duck.ai/chat?chatID=…). */
const DDG_CHAT_URL = "https://duckduckgo.com/chat";
/** Assist module canary (B0 §1: stable in 9/9 pass dumps). */
const ASSIST_ANSWER_SELECTOR = '[data-testid="duckassist-answer-content"]';
/** Default total budget if no DeadlineController is handed over (B1). */
const AI_SEARCH_DEFAULT_DEADLINE_MS = 30_000;
/** Cap of the assist navigation (domcontentloaded). */
const ASSIST_GOTO_CAP_MS = 20_000;
/** Cap for the assist module selector (B0: module mounts ~2–8 s). */
const ASSIST_MODULE_CAP_MS = 12_000;
/** Stability poll: cadence + max iterations (B0 §1: 2×1 s stable). */
const ASSIST_POLL_INTERVAL_MS = 1_000;
/** Poll window with mounted module (B0: delivering navs 1–3 s, slow hits up to +17 s). */
const ASSIST_POLL_MAX_ITERATIONS = 8;
/**
  * Poll window WITHOUT mounted module (selector timeout): only a short
  * grace period — if the module doesn't appear, the answer doesn't
  * either (B0: misses showed block=0 over the whole window). Saves
  * ~5 s per miss → remaining budget for the retry (B1 fine-tuning after
  * live run).
 */
const ASSIST_POLL_NO_MODULE_ITERATIONS = 3;
/**
  * Early-break threshold of the stability poll (B0 §1: len > 80 + 2×1 s
  * unchanged → done). Shorter answers (factoid, e.g. „Deutschland
  * hat 16 Bundesländer." = 32 characters — B0 probe set) don't break
  * off early, run the poll window through and are accepted via the
  * accept threshold below.
 */
const ASSIST_MIN_ANSWER_LEN = 80;
/**
  * Accept threshold: an assist answer counts as delivered from this
  * length on (B1 fine-tuning after live run: B0 §1 names > 80 only as
  * early-break rule — complete factoid answers partly sit at
  * 32–65 characters; under 20 characters they are stream fragments).
 */
const ASSIST_ACCEPT_MIN_LEN = 20;
/**
  * SERP retry only under ~6 s remaining budget (B0: „Retry-Pflicht im
  * Miss-Fall" — the retry served 5/5 transitive misses at ~1.1 s;
  * the gate only catches pathologically tight budgets, B1 fine-tuning
  * after live run).
 */
const ASSIST_RETRY_MIN_REMAINING_MS = 6_000;
/** Chat fallback only if at least this much budget remains afterwards. */
const CHAT_MIN_REMAINING_MS = 12_000;
/** Cap of the chat navigation. */
const CHAT_GOTO_CAP_MS = 20_000;
/** Streaming poll: cadence (B0 §2) + stability counter + cap. */
const CHAT_POLL_INTERVAL_MS = 300;
const CHAT_STABLE_POLLS = 8;
const CHAT_POLL_CAP_MS = 60_000;
/** Chat answer counts as delivered from this length on (B0 finish gate). */
const CHAT_MIN_ANSWER_LEN = 100;
/** Zero stats for the case that a surface never ran. */
const ZERO_ASSIST_STATS: DdgAiAssistStats = {
	modules: 0,
	answerLen: 0,
	sources: 0,
	results: 0,
	canary: "drift",
};
const ZERO_CHAT_STATS: DdgAiChatStats = { messages: 0, answerLen: 0, canary: "drift" };

export interface DuckDuckGoAiSearchOptions {
		/** The prompt (the „query" of the AI search). */
	prompt: string;
		/** Abort signal (e.g. Pi tool abort via Esc). */
	signal?: AbortSignal;
		/** Progress callback for the tool UI. */
	onProgress?: (message: string) => void;
	/**
	  * Hard deadline: shared DeadlineController (like DDG search) OR
	  * omitted → own controller with default 30 s (B1: chat
	  * streaming needs more budget than a SERP search). Phase caps
	  * clamp to the remaining budget; a deadline overrun delivers a
	  * PARTIAL RESULT (summary:null or last surface) instead of a throw —
	  * a user-signal abort instead flies through.
	 */
	deadline?: DeadlineController;
	/**
	  * Phase tracker: records ddgai-navigate / ddgai-assist-wait /
	  * ddgai-extract / ddgai-chat-* (phaseTimings). Missing → no profiling.
	 */
	tracker?: PhaseTracker;
}

/**
  * DuckDuckGo AI search: delivers the AI summary (DuckAssist
  * primary, Duck.ai chat as fallback) + diagnostics.
 */
export async function duckDuckGoAiSearch(
	opts: DuckDuckGoAiSearchOptions,
): Promise<DdgAiSearchResponse> {
	// Serial against parallel tool calls (shared browser context) —
	// like googleAiSearch() (aiSearch.ts), because the chat path types.
	return withBrowserLock(() => duckDuckGoAiSearchUnlocked(opts));
}

async function duckDuckGoAiSearchUnlocked(
	opts: DuckDuckGoAiSearchOptions,
): Promise<DdgAiSearchResponse> {
	const prompt = opts.prompt.trim();
	if (!prompt) throw new GoogleSearchError("Prompt darf nicht leer sein.");

	const startedAt = Date.now();
		/** Report step + check abort (step factory from runtime.ts). */
	const step = makeStep({ onProgress: opts.onProgress, signal: opts.signal });
		/** Wall time since run start (for all return paths). */
	const wallMs = (): number => Date.now() - startedAt;
		/** Shared controller (B2 wiring) or own default budget. */
	const deadline = opts.deadline ?? createDeadline(AI_SEARCH_DEFAULT_DEADLINE_MS);
		/** User signal + remaining budget as ONE signal (raceAbort pattern). */
	const signal = combinedSignal(opts.signal, deadline);
		/** End phase + report to the deadline (capped flag for the timing). */
	const endPhase = (name: string, capped: boolean): void => {
		opts.tracker?.end(name, capped);
		deadline.notePhase(name);
	};
		/** User-signal abort flies through; deadline overrun does not. */
	const isUserAbort = (err: unknown): boolean =>
		opts.signal?.aborted === true && err instanceof GoogleSearchError;

	step("DuckDuckGo AI: Assist-SERP öffnen…");
	const page = await newPage();
	try {
			// ── DuckAssist (primary): max. 2 attempts — the miss is transitive
			// per navigation (B0 §1), ONE retry brought 9/9 (100 %). ──────────
		let assistExtract: DdgAiExtractResult | null = null;
		let answer: string | null = null;
		let sources: string[] = [];
		let source: "duckassist" | "duckai" = "duckassist";
		const url = `${DDG_ASSIST_URL_BASE}?q=${encodeURIComponent(prompt)}`;
		for (let attempt = 0; attempt < 2; attempt++) {
					// Retry only if the remaining budget still carries it (~5 s+).
			if (attempt === 1 && deadline.remainingMs() < ASSIST_RETRY_MIN_REMAINING_MS) break;

					// Phase ddgai-navigate: cap to the remaining budget; deadline
					// overrun → PARTIAL RESULT, user abort flies through.
			opts.tracker?.start();
			const gotoCap = deadline.phaseCap(ASSIST_GOTO_CAP_MS);
			try {
				await raceAbort(
					page.goto(url, { waitUntil: "domcontentloaded", timeout: Math.max(1, gotoCap) }),
					signal,
				);
			} catch (err) {
				if (isUserAbort(err)) throw err;
				endPhase("ddgai-navigate", true);
				break; // page never even arrived → partial result.
			}
			endPhase("ddgai-navigate", gotoCap < ASSIST_GOTO_CAP_MS);

					// Phase ddgai-assist-wait: module selector; timeout is no
					// error (transitive miss, B0 §1) — the poll runs anyway
					// (with short grace period, if the module never mounted).
			let moduleSeen = false;
			opts.tracker?.start();
			step("DuckDuckGo AI: Assist-Antwort abwarten…");
			const moduleCap = deadline.phaseCap(ASSIST_MODULE_CAP_MS);
			try {
				await raceAbort(
					page.waitForSelector(ASSIST_ANSWER_SELECTOR, { timeout: Math.max(1, moduleCap) }),
					signal,
				);
				moduleSeen = true;
			} catch (err) {
				if (isUserAbort(err)) throw err;
			}
			endPhase("ddgai-assist-wait", moduleCap < ASSIST_MODULE_CAP_MS);

					// Stability poll (B0 §1): len > 80 + 2×1 s unchanged →
					// early break. Stability is counted ADDITIONALLY at every
					// length (stableAny) — short factoid answers don't break
					// off early, run the window through and are accepted via
					// the accept threshold (B1 fine-tuning after live run).
			let lastLen = -1;
			let stable = 0;
			let stableAny = false;
			const pollIterations = moduleSeen ? ASSIST_POLL_MAX_ITERATIONS : ASSIST_POLL_NO_MODULE_ITERATIONS;
			for (let i = 0; i < pollIterations; i++) {
				const snap = await page.evaluate(pollDdgAssistAnswer);
				if (snap.len >= ASSIST_MIN_ANSWER_LEN) {
					stable = snap.len === lastLen ? stable + 1 : 0;
					lastLen = snap.len;
					if (stable >= 2) break;
				} else {
					if (snap.len > 0 && snap.len === lastLen) {
						stableAny = true;
					}
					stable = 0;
					lastLen = snap.len;
				}
				if (deadline.remainingMs() <= 0) break;
				const waited = await sleep(ASSIST_POLL_INTERVAL_MS, signal);
				if (waited === "aborted") {
					if (opts.signal?.aborted) throw new GoogleSearchError("Abgebrochen (Signal).");
					break; // deadline gone → partial result.
				}
			}

					// Phase ddgai-extract: the kernel runs even after a
					// deadline abort AT LEAST once (partial result beats throw).
			opts.tracker?.start();
			step("DuckDuckGo AI: Assist-Antwort extrahieren…");
			assistExtract = await page.evaluate(extractDdgAiAnswer);
			opts.tracker?.end("ddgai-extract", deadline.remainingMs() <= 0);
			deadline.notePhase("ddgai-extract");
			const assist = assistExtract.assist;
					// Accept (B1 fine-tuning): module present + answer stable in
					// the poll window + length ≥ accept threshold (stream fragments
					// under 20 characters fly out).
			if (
				assist.stats.modules >= 1 &&
				assist.answer !== null &&
				assist.stats.answerLen >= ASSIST_ACCEPT_MIN_LEN &&
				stableAny
			) {
				answer = assist.answer;
				sources = assist.sources;
				break; // hit → sources + text back (source: duckassist).
			}
					// Miss: attempt 0 → retry loop; attempt 1 → chat fallback.
		}

			// ── Duck.ai chat (fallback): only on further assist miss AND
			// remaining budget > ~12 s (B0 decision §3). ─────────────────────────
		let chatExtract: DdgAiExtractResult | null = null;
		let model: string | null = null;
		if (answer === null && deadline.remainingMs() > CHAT_MIN_REMAINING_MS) {
			step("DuckDuckGo AI: Duck.ai-Chat (Fallback)…");

					// Phase ddgai-chat-navigate.
			opts.tracker?.start();
			const chatGotoCap = deadline.phaseCap(CHAT_GOTO_CAP_MS);
			try {
				await raceAbort(
					page.goto(DDG_CHAT_URL, { waitUntil: "domcontentloaded", timeout: Math.max(1, chatGotoCap) }),
					signal,
				);
			} catch (err) {
				if (isUserAbort(err)) throw err;
				endPhase("ddgai-chat-navigate", true);
			}
			endPhase("ddgai-chat-navigate", chatGotoCap < CHAT_GOTO_CAP_MS);

					// Chat UI mounts ~3 s (B0 §2); then explicitly new chat
					// (otherwise /chat resumes the last chat).
			await sleep(3_000, signal);
			const newChat = page.locator('button:has-text("Neuer Chat")').first();
			if (await newChat.isVisible().catch(() => false)) {
				await newChat.click({ force: true });
				await sleep(1_000, signal);
			}
					// Type the prompt like a human + Enter (B0 §2).
			await humanType(page, "textarea", prompt);
			await page.keyboard.press("Enter");
					// ToS gate (once per profile): click „Fortsetzen".
			await sleep(1_200, signal);
			const tos = page.locator('button[aria-label="Fortsetzen"]').first();
			if (await tos.isVisible().catch(() => false)) {
				step("DuckDuckGo AI: ToS-Gate bestätigen…");
				await tos.click({ force: true });
			}

					// Phase ddgai-chat-stream: finish = content stability (B0 §2):
					// amMax > 100 + 8×0.3 s unchanged + no „Abbrechen" button.
			opts.tracker?.start();
			step("DuckDuckGo AI: Chat-Antwort streamen…");
			const pollCap = Math.min(CHAT_POLL_CAP_MS, Math.max(1, deadline.remainingMs()));
			const pollEndsAt = Date.now() + pollCap;
			let lastLen = -1;
			let stable = 0;
			let finished = false;
			while (Date.now() < pollEndsAt) {
				const snap = await page.evaluate(pollDdgChatAnswer);
				if (snap.amMax > CHAT_MIN_ANSWER_LEN && !snap.abort) {
					stable = snap.amMax === lastLen ? stable + 1 : 0;
					lastLen = snap.amMax;
					if (stable >= CHAT_STABLE_POLLS) {
						finished = true;
						break;
					}
				} else {
					stable = 0;
					lastLen = snap.amMax;
				}
				const waited = await sleep(CHAT_POLL_INTERVAL_MS, signal);
				if (waited === "aborted") {
					if (opts.signal?.aborted) throw new GoogleSearchError("Abgebrochen (Signal).");
					break; // deadline gone → partial result.
				}
			}
			endPhase("ddgai-chat-stream", !finished);

					// Phase ddgai-chat-extract (kernel runs even after cap/deadline).
			opts.tracker?.start();
			step("DuckDuckGo AI: Chat-Antwort extrahieren…");
			chatExtract = await page.evaluate(extractDdgAiAnswer);
			opts.tracker?.end("ddgai-chat-extract", deadline.remainingMs() <= 0);
			deadline.notePhase("ddgai-chat-extract");
			const chat = chatExtract.chat;
			if (chat.answer !== null && chat.stats.answerLen >= CHAT_MIN_ANSWER_LEN) {
				answer = chat.answer;
				model = chat.model;
				source = "duckai";
			}
		}

			// ── Shape the answer: partial result summary:null beats throw ────────
		const assistStats = assistExtract?.assist.stats ?? ZERO_ASSIST_STATS;
		const chatStats = chatExtract?.chat.stats ?? ZERO_CHAT_STATS;
			// Canary of the delivering surface (chat first, if it ran);
			// otherwise the last assist flake driven.
		const canary =
			chatExtract !== null
				? chatExtract.chat.stats.canary
				: (assistExtract?.assist.stats.canary ?? "drift");
			// Raw HTML of the last page (before page.close(); empty on abort).
		let html = "";
		try {
			html = await page.content();
		} catch {
					// Page may be gone (abort in the middle of the navigation).
		}
		return {
			prompt,
			summary: answer,
			source,
			canary,
			stats: { assist: assistStats, chat: chatStats },
			sources,
			model,
			wallMs: wallMs(),
			html,
		};
	} finally {
		await page.close().catch(() => {});
		scheduleIdleClose();
	}
}