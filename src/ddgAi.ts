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
 * DuckDuckGo-AI-Suche (Schritt B1 aus plan-bing-ddg-ai.md): die
 * KI-Zusammenfassung von DuckDuckGo — DuckAssist-Antwort-Modul im
 * JS-SERP, Duck.ai-Chat als Fallback-Kette. Schlanker Bruder von
 * aiSearch.ts (googleAiSearch), aber mit der DDG-Robustheit aus
 * duckduckgo.ts (geteilte Deadline, raceAbort, Teilergebnis-statt-Wurf,
 * Canary).
 *
 * Quelle + Selektoren: B0-Quelle-Probe (tools/probe-ddg-ai.ts, volles
 * Dossier test-artifacts/probe-ddg-ai.md; Befund-Kopf in src/ddgAiDom.ts):
 *
 *  A) DuckAssist (primär, B0-Entscheidung §3): `https://duckduckgo.com/?q=…`
 *     — AI-Antwort-Modul im JS-SERP, SERP-nah, Quellen-Links, kein
 *     Streaming (exakte Google-AI-Overview-Analogie). Quote im Probe-Set:
 *     4/9 (44 %) Erstpass, 9/9 (100 %) MIT EINEM RETRY — der Miss ist
 *     transitiv pro Navigation (A/B-Bucketing), nicht query-
 *     deterministisch → Retry-Pflicht im Miss-Fall (billig, ~5 s).
 *     Stabilitäts-Regel: Textblock > 80 Zeichen + 2×1 s unverändert
 *     (Early-Break); Accept-Schwelle 20 Zeichen + Stabilität im
 *     Poll-Fenster für kürzere Factoid-Antworten (B1-Feinschliff nach
 *     Live-Lauf: B0-Set hatte komplette Antworten mit 32/65 Zeichen).
 *  B) Duck.ai-Chat (Fallback, B0-Entscheidung §3): `duckduckgo.com/chat`
 *     (Redirect auf duck.ai) → „Neuer Chat" → humanType + Enter →
 *     ToS-Gate („Fortsetzen", einmalig pro Profil) → Streaming-Poll.
 *     Finish-Signal = Inhaltsstabilität (amMax > 100 + 8×0.3 s stabil +
 *     kein „Abbrechen"-Button; der Stop-Button kippt NICHT nach FINISH,
 *     B0 §2). Latenz 2,5–6,6 s.
 *
 * Fallback-Kette (B0-Entscheidung): Assist → EIN Retry der SERP → bei
 * weiterem Miss und Rest-Budget > ~12 s Duck.ai-Chat → beides leer =
 * Teilergebnis summary:null (KEIN Fehler — analog Google „nicht jede
 * Query hat eine AI Overview").
 *
 * Lauf-Form (Spiegel duckduckgo.ts/aiSearch.ts):
 *   withBrowserLock (seriell gegen parallele Tool-Calls, wie aiSearch) →
 *   eigene Page im (warmen) Broker-Context via newPage() → Direkt-URL →
 *   Assist-Polls → evtl. Chat-Fallback → page.close() IMMER im finally +
 *   scheduleIdleClose().
 *
 * Deadline: eigener DeadlineController mit Default 30 s (Chat-Streaming
 * braucht mehr Budget als eine SERP-Suche), falls keiner mitgegeben —
 * wie für duckDuckGoSearch() verdrahtet B2 einen geteilten Controller
 * durch. Phasen-Caps klemmen aufs Rest-Budget; combinedSignal() verketttet
 * User-Signal + Rest-Budget (raceAbort-Muster aus runtime.ts): ein
 * User-Signal-Abbruch fliegt durch, eine Deadline-Überschreitung liefert
 * TEILERGEBNIS statt Wurf.
 *
 * Anomaly-Challenge (B0 #6): 0/14 Navigationen — der JS-SERP ist (anders
 * als html.duckduckgo.com) nicht IP-adressiert gedrosselt; Graceful
 * Degrade braucht nur den Canary-Mechanismus, keinen separaten Pfad.
 */

/** DuckAssist-SERP-Endpoint (JS-rendered; s. Modul-Doc + ddgAiDom.ts). */
const DDG_ASSIST_URL_BASE = "https://duckduckgo.com/";
/** Duck.ai-Chat-Einstieg (Redirect auf duck.ai/chat?chatID=…). */
const DDG_CHAT_URL = "https://duckduckgo.com/chat";
/** Assist-Modul-Canary (B0 §1: stabil in 9/9 Pass-Dumps). */
const ASSIST_ANSWER_SELECTOR = '[data-testid="duckassist-answer-content"]';
/** Default-Gesamtbudget, falls kein DeadlineController mitgegeben (B1). */
const AI_SEARCH_DEFAULT_DEADLINE_MS = 30_000;
/** Cap der Assist-Navigation (domcontentloaded). */
const ASSIST_GOTO_CAP_MS = 20_000;
/** Cap für das Assist-Modul-Selector (B0: Modul mountet ~2–8 s). */
const ASSIST_MODULE_CAP_MS = 12_000;
/** Stabilitäts-Poll: Raster + max. Iterationen (B0 §1: 2×1 s stabil). */
const ASSIST_POLL_INTERVAL_MS = 1_000;
/** Poll-Fenster mit mountetem Modul (B0: ausliefernde Navs 1–3 s, langsame Hits bis +17 s). */
const ASSIST_POLL_MAX_ITERATIONS = 8;
/**
 * Poll-Fenster OHNE mountetem Modul (Selector-Timeout): nur eine kurze
 * Gnadenfrist — erscheint das Modul nicht, erscheint die Antwort auch
 * nicht (B0: Misses zeigten block=0 über das ganze Fenster). Spart
 * ~5 s pro Miss → Rest-Budget für den Retry (B1-Feinschliff nach
 * Live-Lauf).
 */
const ASSIST_POLL_NO_MODULE_ITERATIONS = 3;
/**
 * Early-Break-Schwelle des Stabilitäts-Polls (B0 §1: len > 80 + 2×1 s
 * unverändert → fertig). Kürzere Antworten (Factoid, z. B. „Deutschland
 * hat 16 Bundesländer." = 32 Zeichen — B0-Probe-Set) brechen nicht früh
 * ab, laufen das Poll-Fenster durch und werden per Accept-Schwelle
 * unten angenommen.
 */
const ASSIST_MIN_ANSWER_LEN = 80;
/**
 * Accept-Schwelle: eine Assist-Antwort gilt als geliefert ab dieser
 * Länge (B1-Feinschliff nach Live-Lauf: B0 §1 nennt > 80 nur als
 * Early-Break-Regel — komplette Factoid-Antworten liegen teils bei
 * 32–65 Zeichen; unter 20 Zeichen sind es Stream-Fragmente).
 */
const ASSIST_ACCEPT_MIN_LEN = 20;
/**
 * Retry der SERP nur unter ~6 s Rest-Budget (B0: „Retry-Pflicht im
 * Miss-Fall" — der Retry bediente 5/5 transitiven Misses bei ~1,1 s;
 * das Gate fängt nur pathologisch knappe Budgets, B1-Feinschliff nach
 * Live-Lauf).
 */
const ASSIST_RETRY_MIN_REMAINING_MS = 6_000;
/** Chat-Fallback nur, wenn danach noch mindestens so viel Budget übrig. */
const CHAT_MIN_REMAINING_MS = 12_000;
/** Cap der Chat-Navigation. */
const CHAT_GOTO_CAP_MS = 20_000;
/** Streaming-Poll: Raster (B0 §2) + Stabilitäts-Zähler + Cap. */
const CHAT_POLL_INTERVAL_MS = 300;
const CHAT_STABLE_POLLS = 8;
const CHAT_POLL_CAP_MS = 60_000;
/** Chat-Antwort gilt als geliefert ab dieser Länge (B0-Finish-Gate). */
const CHAT_MIN_ANSWER_LEN = 100;
/** Zero-Stats für den Fall, dass eine Oberfläche nie lief. */
const ZERO_ASSIST_STATS: DdgAiAssistStats = {
	modules: 0,
	answerLen: 0,
	sources: 0,
	results: 0,
	canary: "drift",
};
const ZERO_CHAT_STATS: DdgAiChatStats = { messages: 0, answerLen: 0, canary: "drift" };

export interface DuckDuckGoAiSearchOptions {
	/** Der Prompt (die „Query" der KI-Suche). */
	prompt: string;
	/** Abbruch-Signal (z. B. Pi-Tool-Abbruch via Esc). */
	signal?: AbortSignal;
	/** Fortschritts-Callback für die Tool-UI. */
	onProgress?: (message: string) => void;
	/**
	 * Hard Deadline: geteilter DeadlineController (wie DDG-Suche) ODER
	 * weggelassen → eigener Controller mit Default 30 s (B1: Chat-
	 * Streaming braucht mehr Budget als eine SERP-Suche). Phasen-Caps
	 * klemmen aufs Rest-Budget; eine Deadline-Überschreitung liefert
	 * TEILERGEBNIS (summary:null bzw. letzte Flanke) statt eines Wurfs —
	 * ein User-Signal-Abbruch dagegen fliegt durch.
	 */
	deadline?: DeadlineController;
	/**
	 * Phase-Tracker: verzeichnet ddgai-navigate / ddgai-assist-wait /
	 * ddgai-extract / ddgai-chat-* (phaseTimings). Fehlt → kein Profiling.
	 */
	tracker?: PhaseTracker;
}

/**
 * DuckDuckGo-AI-Suche: liefert die KI-Zusammenfassung (DuckAssist
 * primär, Duck.ai-Chat als Fallback) + Diagnose.
 */
export async function duckDuckGoAiSearch(
	opts: DuckDuckGoAiSearchOptions,
): Promise<DdgAiSearchResponse> {
	// Seriell gegen parallele Tool-Calls (geteilter Browser-Context) —
	// wie googleAiSearch() (aiSearch.ts), weil der Chat-Pfad tippt.
	return withBrowserLock(() => duckDuckGoAiSearchUnlocked(opts));
}

async function duckDuckGoAiSearchUnlocked(
	opts: DuckDuckGoAiSearchOptions,
): Promise<DdgAiSearchResponse> {
	const prompt = opts.prompt.trim();
	if (!prompt) throw new GoogleSearchError("Prompt darf nicht leer sein.");

	const startedAt = Date.now();
	/** Schritt melden + Abbruch prüfen (step-Factory aus runtime.ts). */
	const step = makeStep({ onProgress: opts.onProgress, signal: opts.signal });
	/** Wall-Time seit Lauf-Start (für alle Rückgabe-Pfade). */
	const wallMs = (): number => Date.now() - startedAt;
	/** Geteilter Controller (B2-Verdrahtung) oder eigenes Default-Budget. */
	const deadline = opts.deadline ?? createDeadline(AI_SEARCH_DEFAULT_DEADLINE_MS);
	/** User-Signal + Rest-Budget als EIN Signal (raceAbort-Muster). */
	const signal = combinedSignal(opts.signal, deadline);
	/** Phase beenden + an die Deadline melden (capped-Flag fürs Timing). */
	const endPhase = (name: string, capped: boolean): void => {
		opts.tracker?.end(name, capped);
		deadline.notePhase(name);
	};
	/** User-Signal-Abbruch fliegt durch; Deadline-Überschreitung nicht. */
	const isUserAbort = (err: unknown): boolean =>
		opts.signal?.aborted === true && err instanceof GoogleSearchError;

	step("DuckDuckGo AI: Assist-SERP öffnen…");
	const page = await newPage();
	try {
		// ── DuckAssist (primär): max. 2 Versuche — der Miss ist transitiv
		// pro Navigation (B0 §1), EIN Retry brachte 9/9 (100 %). ──────────
		let assistExtract: DdgAiExtractResult | null = null;
		let answer: string | null = null;
		let sources: string[] = [];
		let source: "duckassist" | "duckai" = "duckassist";
		const url = `${DDG_ASSIST_URL_BASE}?q=${encodeURIComponent(prompt)}`;
		for (let attempt = 0; attempt < 2; attempt++) {
			// Retry nur, wenn das Rest-Budget ihn noch trägt (~5 s+).
			if (attempt === 1 && deadline.remainingMs() < ASSIST_RETRY_MIN_REMAINING_MS) break;

			// Phase ddgai-navigate: Cap aufs Rest-Budget; Deadline-
			// Überschreitung → TEILERGEBNIS, User-Abbruch fliegt.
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
				break; // Seite kam gar nicht erst an → Teilergebnis.
			}
			endPhase("ddgai-navigate", gotoCap < ASSIST_GOTO_CAP_MS);

			// Phase ddgai-assist-wait: Modul-Selector; Timeout ist kein
			// Fehler (transitiver Miss, B0 §1) — der Poll läuft trotzdem
			// (mit kurzer Gnadenfrist, wenn das Modul nie mountete).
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

			// Stabilitäts-Poll (B0 §1): len > 80 + 2×1 s unverändert →
			// Early-Break. Stability wird ZUSÄTZLICH bei jeder Länge
			// mitgezählt (stableAny) — kurze Factoid-Antworten brechen
			// nicht früh ab, laufen das Fenster durch und werden per
			// Accept-Schwelle angenommen (B1-Feinschliff nach Live-Lauf).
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
					break; // Deadline weg → Teilergebnis.
				}
			}

			// Phase ddgai-extract: der Kernel läuft auch nach Deadline-
			// Abbruch WENDESTENS einmal (Teilergebnis schlägt Wurf).
			opts.tracker?.start();
			step("DuckDuckGo AI: Assist-Antwort extrahieren…");
			assistExtract = await page.evaluate(extractDdgAiAnswer);
			opts.tracker?.end("ddgai-extract", deadline.remainingMs() <= 0);
			deadline.notePhase("ddgai-extract");
			const assist = assistExtract.assist;
			// Accept (B1-Feinschliff): Modul präsent + Antwort stabil im
			// Poll-Fenster + Länge ≥ Accept-Schwelle (Stream-Fragmente
			// unter 20 Zeichen fliegen raus).
			if (
				assist.stats.modules >= 1 &&
				assist.answer !== null &&
				assist.stats.answerLen >= ASSIST_ACCEPT_MIN_LEN &&
				stableAny
			) {
				answer = assist.answer;
				sources = assist.sources;
				break; // Treffer → Quellen + Text zurück (source: duckassist).
			}
			// Miss: attempt 0 → Retry-Schleife; attempt 1 → Chat-Fallback.
		}

		// ── Duck.ai-Chat (Fallback): nur bei weiterem Assist-Miss UND
		// Rest-Budget > ~12 s (B0-Entscheidung §3). ─────────────────────────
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

			// Chat-UI mountet ~3 s (B0 §2); danach explizit neuen Chat
			// (sonst resumpt /chat den letzten Chat).
			await sleep(3_000, signal);
			const newChat = page.locator('button:has-text("Neuer Chat")').first();
			if (await newChat.isVisible().catch(() => false)) {
				await newChat.click({ force: true });
				await sleep(1_000, signal);
			}
			// Prompt menschlich eintippen + Enter (B0 §2).
			await humanType(page, "textarea", prompt);
			await page.keyboard.press("Enter");
			// ToS-Gate (einmalig pro Profil): „Fortsetzen" klicken.
			await sleep(1_200, signal);
			const tos = page.locator('button[aria-label="Fortsetzen"]').first();
			if (await tos.isVisible().catch(() => false)) {
				step("DuckDuckGo AI: ToS-Gate bestätigen…");
				await tos.click({ force: true });
			}

			// Phase ddgai-chat-stream: Finish = Inhaltsstabilität (B0 §2):
			// amMax > 100 + 8×0.3 s unverändert + kein „Abbrechen"-Button.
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
					break; // Deadline weg → Teilergebnis.
				}
			}
			endPhase("ddgai-chat-stream", !finished);

			// Phase ddgai-chat-extract (Kernel läuft auch nach Cap/Deadline).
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

		// ── Antwort formen: Teilergebnis summary:null schlägt Wurf ────────
		const assistStats = assistExtract?.assist.stats ?? ZERO_ASSIST_STATS;
		const chatStats = chatExtract?.chat.stats ?? ZERO_CHAT_STATS;
		// Canary der liefernden Oberfläche (Chat zuerst, wenn er lief);
		// sonst die letzte gefahrene Assist-Flanke.
		const canary =
			chatExtract !== null
				? chatExtract.chat.stats.canary
				: (assistExtract?.assist.stats.canary ?? "drift");
		// Roh-HTML der letzten Seite (vor page.close(); leer beim Abbruch).
		let html = "";
		try {
			html = await page.content();
		} catch {
			// Page kann weg sein (Abbruch mitten in der Navigation).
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