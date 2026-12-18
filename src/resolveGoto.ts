import { getBrowserContext } from "./browser.js";
import { searchLog } from "./log.js";

/**
 * Node-seitige Auflösung von google.com/goto?url=CAES…-Redirects.
 *
 * Der CAES-Blob ist nicht dekodierbar (opaker Verweis) —Google nennt das Ziel
 * ausschließlich im `Location`-Header des Redirects (automdev/google-goto-url-fix).
 * Deshalb: NICHT den Redirect folgen, sondern mit `redirect: "manual"` fragen
 * und `Location` lesen — gilt auch für Nicht-3xx-Antworten mit Location.
 * Referer/Accept/Accept-Language werden wie beim Browser mitgeschickt.
 *
 * Warum NICHT im Page-Kontext (page.evaluate + fetch)?
 *  Der /goto-Redirect endet auf einer FREMDEN Domain ohne CORS-Header ->
 *  der In-Page-Fetch stirbt an "TypeError: Failed to fetch". Node-fetch
 *  kennt kein CORS; die Chrome-Profil-Cookies kommen per Header mit.
 *
 * "Verifying your request"-Interstitial (Frisch-Tokens, Diagnose 7/9/10):
 *  Frische CAES-Tokens werden gehalten: der Interstitial nennt seine eigene
 *  Wartezeit im Script (`delayMillis=` + `autoContinueMillis=`; Diagnose 10:
 *  42–87 s über 10Tokens, meta-refresh-Variante fehlt bei uns) — dazu ein
 *  LEERER `challengeString=''`, der keine echte Challenge ist (serpmaven
 *  checkt truthy, nicht bloß presence). Vorgehen nach serpmaven
 *  (nodemaven/serpmaven, src/serpmaven/links.py):
 *   - Phase 1: alle Tokens sofort fragen; 302+Location -> Ziel,
 *     Interstitial -> Delay parsen, nicht-leerer challengeString -> aufgeben.
 *   - Phase 2: gehaltene Tokens parallel (max. 4 Ketten) in eigenen
 *     Rounds erneut fragen — jeweils nach dem im Interstitial genannten
 *     Delay (+ Margin), max. 4 Runden pro Token, Delay-Cap 120 s,
 *     Budget 400 s.
 *  Diagnose 9: mit redirect=manual + Referer lösten ALLE 27 Tokens
 *  (auch die in Diagnose 8 hangenden) sauber mit 302 — der Blind-Poll
 *  von v2 (30/90 s) entfällt zugunsten des page-deklarierten Delays.
 *  Diagnose 13: delayMillis = Resthaltedauer beim Ask-Zeitpunkt (der Hold
 *  wird nicht pro Ask neu ausgestellt); Ask nach delay+1 s -> 302.
 *  Smoke v3.2 (2/8): der Re-Fetch wird mit 25–44 s NEU gehalten —
 *  jeder Ask verlängert das Fenster. Ab Runde 2 wird deshalb mit
 *  +5 s Slack gefragt (diag13s 302 hatte 2 s Slack, der Smoke 1.5 s).
 *  Diag15/Smoke v3.4 (6/10, 190 s): die Re-Arm-Delays laufen gegen Ende
 *  ihrer Fenster gegen null — "held 29937ms" in Runde 4, Sekunden später
 *  derselbe Token mit 302 -> Mop-Up-Phase (8 s + letzter Ask).
 *  Challenge-Variante (challengeString ~595 Zeichen, Fenster ~10 min):
 *  wird nicht gewartet, sondern gemeldet (cite-Fallback) — Backlog:
 *  Browser-Tab-Resolution oder Deferred Resolution.
 *  Jeder Ask loggt sein Outcome per stderr (serpmaven-artige
 *  Outcomes-Telemetrie), damit hängende Läufe sich selbst erklären.
 *
 * Refusal: Location zeigt auf /sorry (oder fehlt ganz) -> Google blockt
 * diesen Exit; weitere Fragen sparen (Resolver wird für den Lauf ab).
 *
 * Dedupe: identische CAES-Tokens (kommen mehrfach auf einer SERP vor)
 * werden nur einmal aufgelöst.
 *
 * Split (S4): resolveGotoTargets() ist nur noch Phase 1 (sofort-Fragen);
 * gehaltene Tokens wandern als pending-Liste in resolveDeferred()
 * (Runden-/Slack-/Mop-Up-Logik unverändert). S6 hängt resolveDeferred
 * non-blocking dahinter (Job-Registry in deferred.ts, seit R3). L4: Phase 1 ist
 * abortfähig (signal wird per AbortSignal.any in search.ts mit dem
 * Deadline-Signal verkettet); abgebrochene Tokens zählen als pending.
 * L6 (Goto-Phase-1-Tuning): Phase 1 ist REIN ein sofort-Fragen — pro
 * Token genau EIN Fetch mit ~2-s-Timeout, Gesamt-Cap PHASE1_DEADLINE_MS
 * (intern, unabhängig vom äußeren Signal). 302+Location -> map; alles
 * andere (Interstitial mit heldDelayMs, Timeout, Abbruch) -> SOFORT in
 * den Deferred-Job (pending mit dueAt) — keine Held-Runden mehr
 * blocking in Phase 1. Der Deferred-Job pollt nach Reife (genau dafür
 * gebaut): Due-At-Semantik unverändert (resolveDeferred wartet bis
 * dueAt + Margin und fragt dann).
 */

/**
 * Max. Parallelität (mapLimit) — Phase 1 UND Deferred-Ketten (Q2):
 * 4→6. Phase 1 ist reines Sofort-Fragen (~2 s Timeout), Phase 2 läuft
 * ohnehin über eigene Ketten — 6 parallel straffen die Durchlaufzeit,
 * ohne Google spürbar mehr Last aufzuhalten.
 */
export const MAX_PARALLEL = 6;
const TIMEOUT_MS = 8_000;
/**
 * Phase-1-Fetch-Timeout pro Ask (L6): Phase 1 ist reines Sofort-Fragen —
 * ein Ask, der in ~2 s nicht antwortet, gilt als „nicht sofortauflösbar"
 * und wandert in den Deferred-Job (aborted-Semantik, Fallback-Reifezeit).
 * Phase 2 (resolveDeferred) behält den großzügigeren TIMEOUT_MS.
 */
const PHASE1_FETCH_TIMEOUT_MS = 2_000;
/**
 * Gesamt-Cap von Phase 1 (L6): nach PHASE1_DEADLINE_MS stirbt jeder
 * offene Ask (aborted -> pending mit Fallback-Reifezeit). Der Cap wird
 * INTERN in resolveGotoTargets verkettet (AbortSignal.any) — gilt auch
 * für Aufrufer ohne eigenes Signal (z.B. Tests/Bench). search.ts cappt
 * Phase 1 zusätzlich gegen das Rest-Deadline-Budget (GOTO_PHASE1_CAP_MS).
 */
const PHASE1_DEADLINE_MS = 2_500;
/**
 * Fallback-Reifezeit für /goto-Tokens, deren Phase-1-Fragi per Abort-
 * Signal abgebrochen wurde (L4: Deadline-Cap der Goto-Phase). Der
 * Interstitial nennt die Haltedauer nicht (Ask starb vor der Antwort) —
 * frische Tokens werden typischerweise 42–87 s gehalten (Diagnose 10),
 * also ein mittlerer Wert angesetzt; die Runden-Logik von resolveDeferred()
 * fragt nach und korrigiert via deklariertem Delay.
 */
export const ABORTED_HELD_FALLBACK_MS = 60_000;
/**
 * Längstes Delay, das der Interstitial nennt und wir noch abwarten.
 * Diagnose 10 (frische Tokens): delayMillis liefen 42–87 s — serpmavens
 * 60-s-Cap kam von ihrem Ping-Pfad; unser direkter Pfad braucht mehr Kopf.
 */
const HELD_WAIT_MAX_MS = 120_000;
/**
 * Runden pro gehaltenem Token (erneuter Versuch nach Delay).
 * Smoke v3.3: die Delays schrumpfen pro Runde (42 s -> 27 s -> 14 s ->
 * 302); die bei Runde 3 Gelösten hatten die kleinsten Runde-2-Delays,
 * die Übrigen hängen mit 4–14 s in Runde 3 — Runde 4 holt sie nach.
 */
const HELD_ROUNDS = 4;
/**
 * Sicherheitsabstand zum im Interstitial genannten Delay (erster Re-Fetch).
 * Diagnose 13 löste mit +1 s; im Smoke (Margin 0.5 s) blieben Tokens hängen —
 * Re-Fetch knapp vor Reife hängt Google ggf. neu. 1.5 s Kosten, die keinen.
 */
const HELD_MARGIN_MS = 1500;
/**
 * Zusätzlicher Slack ab dem zweiten Re-Fetch: der Re-Fetch wird mit
 * 25–44 s NEU gehalten (Smoke v3.2), jeder Ask verlängert das Fenster.
 * diag13s 302 hatten 2 s Slack über das deklarierte Delay hinaus —
 * Runde 2+ fragt mit +5 s, damit der Ask sicher JENSEITIGS Fenster landet.
 */
const HELD_SLACK_MS = 5000;
/** Gesamtbudget für Phase 2: drei Runden à ≤120 s Delay + Margin/Slack. */
const PHASE2_BUDGET_MS = 400_000;
/**
 * Mop-Up: unverändert gehaltene Tokens nach den Runden noch einmal fragen.
 * Diag15: ein Token meldete in Runde 4 "held 29937ms" — Sekunden später
 * lieferte derselbe Token 302. Die Re-Arm-Delays laufen gegen Ende der
 * Fenster gegen null; 8 s Warten + ein Ask holen die Reste.
 */
const MOPUP_WAIT_MS = 8_000;
const USER_AGENT =
	"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const REFERER = "https://www.google.com/search";

/** Interstitial-Deklarationen (serpmaven links.py): meta-refresh ODER Script. */
const RE_META_REFRESH = /<meta[^>]*content="(\d+);url=(\/goto\?[^"]+)"/i;
const RE_DELAY_MILLIS = /\bdelayMillis=(\d+)/;
const RE_CONTINUE_MILLIS = /\bautoContinueMillis=(\d+)/;
const RE_CHALLENGE = /\bchallengeString='([^']*)'/;
const RE_REDIRECT_URL = /\bredirectUrl='([^']+)'/;

/** Cookie-Header der laufenden Browser-Session (google.com-Domain). */
async function googleCookieHeader(): Promise<string> {
	try {
		const context = await getBrowserContext();
		const cookies = await context.cookies("https://www.google.com");
		return cookies.map((c) => `${c.name}=${c.value}`).join("; ");
	} catch {
		return ""; // Browser noch nicht da -> ohne Cookies versuchen
	}
}

/** Eine /goto-Antwort, ausgewertet. */
interface GotoAnswer {
	/** Finales Ziel (externer Host aus Location). */
	link?: string;
	/** Vom Interstitial deklarierte Wartezeit in ms (gehalten). */
	heldDelayMs?: number;
	/**
	 * Ask wurde per Signal abgebrochen (L4: Deadline-Cap der Goto-Phase
	 * oder Esc) — kein Refusal und kein Hold, sondern „später wieder
	 * fragen" (zählt als pending in den Deferred-Job).
	 */
	aborted?: boolean;
}

/** Refusal-Zustand über den gesamten Lauf (serpmaven: disables resolver). */
interface ResolveState {
	/** Exit blockiert (/sorry o.ä.) — weitere Fragen sparen. */
	refused: boolean;
}

/** Location-Wert = Blockade-Redirect (/sorry, consent.*)? */
function isRefusalLocation(location: string): boolean {
	try {
		const u = new URL(location);
		return u.pathname.includes("/sorry") || /^(sorry|consent)\./i.test(u.hostname);
	} catch {
		return location.includes("/sorry");
	}
}

/** Location-Wert nur dann ein Ziel, wenn extern (nicht google/Google-eigen). */
function isDestination(url: string): boolean {
	try {
		const parts = new URL(url);
		if (!/^https?:$/i.test(parts.protocol)) return false;
		// about.google (Feedback-Links etc.): nie ein Ziel (diag15).
		if (/^about\.google$/i.test(parts.hostname)) return false;
		// Google-eigene Hopper: /goto, /url, /sorry, consent-* — keine Ziele.
		if (/^google\.[a-z.]+$/i.test(parts.hostname) && /\/(goto|url|sorry)\//i.test(parts.pathname)) {
			return false;
		}
		if (/google\.[a-z.]+$/i.test(parts.hostname) && /\/(goto|url|sorry)\b/i.test(parts.pathname)) {
			return false;
		}
		return true;
	} catch {
		return false;
	}
}

/** Kurzzungengriff für Logs: CAES-Token-Anfang statt 200-Zeichen-URL. */
function shortHref(href: string): string {
	const token = href.match(/goto\?url=([^&]+)/)?.[1] ?? href;
	return `${token.slice(0, 10)}…(${token.length})`;
}

/** Outcome-Log eines /goto-Asks (serpmaven: outcomes-Telemetrie). */
function logAnswer(href: string, outcome: string): void {
	searchLog(`[goto] ${shortHref(href)} ${outcome}`);
}

/**
 * Ein /goto fragen (redirect=manual). Liefert link, heldDelayMs, aborted
 * oder leer. Refusal (Exit blockiert) wird im geteilten `state` vermerkt:
 * Location zeigt auf /sorry, oder der Body nennt weder Ziel noch
 * Interstitial. `tag` steht im Outcome-Log (z.B. p1 / p2#2) und macht den
 * Lauf lesbar.
 *
 * Abort (L4): `signal` wird per AbortSignal.any() mit dem ask-internen
 * Fetch-Timeout verkettet — bricht das äußere Signal (Deadline-Cap oder
 * Esc), stirbt der Ask als `{ aborted: true }` statt als Fehler/Refusal.
 * Dasselbe gilt für den ask-internen Timeout (L6, Phase 1: ~2 s): ein
 * nicht sofort Antwortender ist „später wieder fragen" (pending), nicht
 * „nicht auflösbar". Der Aufrufer zählt abgebrochene Tokens als pending
 * (Deferred-Job), nie als „nicht auflösbar".
 *
 * @param timeoutMs Fetch-Timeout dieses Asks (Phase 1: ~2 s, L6;
 *        Phase 2/Mop-Up: TIMEOUT_MS).
 */
async function askGoto(
	href: string,
	cookie: string,
	state: ResolveState,
	tag = "p1",
	signal?: AbortSignal,
	timeoutMs = TIMEOUT_MS,
): Promise<GotoAnswer> {
	if (state.refused) {
		logAnswer(href, `${tag} skip(refused)`);
		return {};
	}
	// Ask-interner Timeout + äußeres Signal in EIN Signal verkettet —
	// so unterscheidet der catch-Block „Timeout/Abbruch" (-> pending)
	// von einem echten Fetch-Fehler (-> unresolved).
	const fetchTimeout = AbortSignal.timeout(timeoutMs);
	const fetchSignal = signal ? AbortSignal.any([fetchTimeout, signal]) : fetchTimeout;
	try {
		const res = await fetch(href, {
			redirect: "manual",
			signal: fetchSignal,
			headers: {
				...(cookie ? { cookie } : {}),
				"accept": "text/html",
				"accept-language": "de-DE,de;q=0.9",
				"referer": REFERER,
				"user-agent": USER_AGENT,
			},
		});
		const location = res.headers.get("location");
		if (location) {
			if (isRefusalLocation(location)) {
				state.refused = true;
				logAnswer(href, `${tag} refused(sorry)`);
				return {};
			}
			// Relativ-Auflösung absichern (Google nutzt absolute Location, aber sicher ist sicher).
			const abs = new URL(location, href).toString();
			if (isDestination(abs)) {
				logAnswer(href, `${tag} 302 -> ${abs.slice(0, 64)}`);
				return { link: abs };
			}
			// Redirect auf Google-eigene Seite: kein Ziel, aber auch kein Hold.
			logAnswer(href, `${tag} hop(google)`);
		}
		// 200/402/…: Body auf Interstitial-Deklarationen prüfen.
		const body = await res.text();
		// Substance-Gate (serpmaven: no-Location-without-destination = refusal):
		// nur refusal, wenn der Body KEINEN Interstitial-Marker trägt —
		// Body-Varianten ohne das Literal "/goto?" dürfen nicht fälschen.
		const interstitial =
			body.includes("/goto?") || body.includes("delayMillis") || body.includes("challengeString");
		if (!interstitial) {
			state.refused = true;
			logAnswer(href, `${tag} refused(body ${body.length}B)`);
			return {};
		}
		// JS-Challenge NUR bei nicht-lehem challengeString werten — Diagnose 10:
		// die Halted-Seiten tragen challengeString='' (leer), und ein leerer
		// Challenge-String ist keine Challenge (serpmaven: group(1) truthy-Check).
		const challengeGroup = body.match(RE_CHALLENGE)?.[1];
		if (challengeGroup !== undefined && challengeGroup.length > 0) {
			logAnswer(href, `${tag} challenge(${challengeGroup.length})`);
			return {};
		}
		const metaDelay = body.match(RE_META_REFRESH)?.[1];
		if (metaDelay !== undefined) {
			const delay = Number.parseInt(metaDelay, 10) * 1000;
			if (delay > 0 && delay <= HELD_WAIT_MAX_MS) {
				logAnswer(href, `${tag} held ${delay}ms`);
				return { heldDelayMs: delay };
			}
			logAnswer(href, `${tag} held ${delay}ms>cap`);
			return {};
		}
		const delayGroup = body.match(RE_DELAY_MILLIS)?.[1];
		if (delayGroup !== undefined) {
			const contGroup = body.match(RE_CONTINUE_MILLIS)?.[1];
			const ms =
				Number.parseInt(delayGroup, 10) +
				(contGroup !== undefined ? Number.parseInt(contGroup, 10) : 0);
			if (ms > 0 && ms <= HELD_WAIT_MAX_MS) {
				logAnswer(href, `${tag} held ${ms}ms`);
				return { heldDelayMs: ms };
			}
			logAnswer(href, `${tag} held ${ms}ms>cap`);
			return {};
		}
		const redirUrl = body.match(RE_REDIRECT_URL)?.[1];
		if (redirUrl !== undefined) {
			const abs = new URL(redirUrl, href).toString();
			if (isDestination(abs)) {
				logAnswer(href, `${tag} bodyredir -> ${abs.slice(0, 64)}`);
				return { link: abs };
			}
		}
		logAnswer(href, `${tag} empty(${body.length}B)`);
		return {};
	} catch (err) {
		// Abbruch (Phase-1-Cap/Esc) ODER ask-interner Timeout (L6) sind
		// keine Fehler-Outcomes: der Aufrufer stuft den Token als pending
		// ein (Deferred-Job fragt nach).
		if (signal?.aborted || fetchTimeout.aborted) {
			logAnswer(href, `${tag} ${signal?.aborted && !fetchTimeout.aborted ? "aborted" : "timeout"}`);
			return { aborted: true };
		}
		logAnswer(href, `${tag} error(${err instanceof Error ? err.message : "?"})`);
		return {};
	}
}

/** map mit begrenzter Parallelität. */
export async function mapLimit<T, R>(
	items: T[],
	limit: number,
	fn: (item: T) => Promise<R>,
): Promise<R[]> {
	const out = new Array<R>(items.length);
	let next = 0;
	async function worker(): Promise<void> {
		while (next < items.length) {
			const i = next++;
			const item = items[i];
			// noUncheckedIndexedAccess: Loop-Invariante sichert den Bereich,
			// narrowed aber kein Array-Element.
			if (item !== undefined) out[i] = await fn(item);
		}
	}
	await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
	return out;
}

/** Signal-fähiger Sleep: löst früh ab (abgebrochen) statt der vollen Dauer. */
function sleep(ms: number, signal?: AbortSignal): Promise<"done" | "aborted"> {
	if (signal?.aborted) return Promise.resolve("aborted");
	return new Promise((resolve) => {
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve("done");
		}, ms);
		function onAbort(): void {
			clearTimeout(timer);
			resolve("aborted");
		}
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

/** Ein in Phase 1 gehaltenes Token mit Due-Zeit (ms seit Epoch). */
export interface PendingGoto {
	href: string;
	dueAt: number;
}

/** Optionen von resolveDeferred(). */
interface DeferredOptions {
	/** Wird bei jedem Erfolg gefeuert (href -> finale Ziel-URL). */
	onResolved: (href: string, link: string) => void;
	signal?: AbortSignal;
}

/**
 * Phase 1 (L6, reines Sofort-Fragen): alle /goto-hrefs werden GENAU EIN
 * Mal gefragt (Dedupe, max. MAX_PARALLEL parallel, ~2-s-Fetch-Timeout
 * pro Ask; Q2: 4→6).
 * 302+Location -> map; Interstitial mit heldDelayMs -> pending mit der
 * im Interstitial deklarierten Reifezeit (dueAt; Margin/Slack kommen
 * erst in resolveDeferred); sonst -> unresolved. Gesamt-Cap:
 * PHASE1_DEADLINE_MS (intern verkettet) — danach stirbt jeder offene
 * Ask und zählt als pending mit Fallback-Reifezeit.
 * Refusal (Exit blockiert) -> pending bleibt leer.
 * Am Ende: Outcome-Summary auf stderr.
 *
 * Held-Runden-Blocking entfällt (L6): gehaltene Tokens machen in Phase 1
 * keinen zweiten Rundenlauf mehr — sie wandern SOFORT in den
 * Deferred-Job (resolveDeferred pollt nach Reife, genau dafür gebaut).
 *
 * Abort (L4): `signal` ist ab Phase 1 SCHARF — search.ts verkettet das
 * Such-Signal mit dem Deadline-Signal (AbortSignal.any) und cappt Phase 1
 * damit. Abgebrochene + getimeoute Asks zählen als pending mit der
 * Fallback-Reifezeit (ABORTED_HELD_FALLBACK_MS) in den Deferred-Job,
 * NIEMALS als „nicht auflösbar" — der cite-Fallback soll sie nicht
 * verdrängen.
 * @param signal Abbruch-/Deadline-Signal (Esc oder Phase-1-Cap).
 * @returns { map, pending } — map: href -> Ziel (nur Erfolge; der Rest
 *          fällt über den cite-Fallback auf parserDom.ts zurück), pending:
 *          gehaltene + abgebrochene/getimeoute Tokens für resolveDeferred().
 */
export async function resolveGotoTargets(
	hrefs: string[],
	signal?: AbortSignal,
): Promise<{ map: Map<string, string>; pending: PendingGoto[] }> {
	const unique = [...new Set(hrefs)];
	if (unique.length === 0) return { map: new Map(), pending: [] };

	const cookie = await googleCookieHeader();
	const resolved = new Map<string, string>();
	const state: ResolveState = { refused: false };

	// Phase-1-Cap (L6): interne Deadline + äußeres Signal in EIN Signal
	// verkettet — jeder offene Ask stirbt spätestens PHASE1_DEADLINE_MS
	// nach Start und zählt dann als pending (Deferred-Job).
	const phaseDeadline = AbortSignal.timeout(PHASE1_DEADLINE_MS);
	const phaseSignal = signal ? AbortSignal.any([phaseDeadline, signal]) : phaseDeadline;

	// Phase 1: alle Tokens sofort fragen — pro Token genau EIN Ask.
	const first = await mapLimit(unique, MAX_PARALLEL, (href) =>
		askGoto(href, cookie, state, "p1", phaseSignal, PHASE1_FETCH_TIMEOUT_MS),
	);
	const pending: PendingGoto[] = [];
	unique.forEach((href, i) => {
		const ans = first[i];
		if (ans?.link) resolved.set(href, ans.link);
		else if (ans?.heldDelayMs) pending.push({ href, dueAt: Date.now() + ans.heldDelayMs });
		else if (ans?.aborted) {
			// Phase-1-Cap/Deadline/Esc/Ask-Timeout hat den Ask gekillt:
			// als pending treaten (Deferred-Job), nicht als Refusal/
			// nicht auflösbar.
			pending.push({ href, dueAt: Date.now() + ABORTED_HELD_FALLBACK_MS });
		}
	});

	searchLog(
		`[goto] done ${resolved.size}/${unique.length}` +
			`${pending.length > 0 ? ` (+${pending.length} pending)` : ""}` +
			`${state.refused ? " (exit refused)" : ""}`,
	);
	return { map: resolved, pending: state.refused ? [] : pending };
}

/**
 * Phase 2 (Deferred): gehaltene Tokens nach ihrem deklarierten Delay
 * erneut fragen (Due-Zeit-Reihenfolge, je Token eine eigene Kette,
 * max. MAX_PARALLEL parallel, max. 4 Runden, Budget 400 s, Esc-abrechbar), dann
 * Mop-Up-Runde. Jeder Erfolg wird per onResolved() gemeldet.
 * Am Ende: Outcome-Summary auf stderr.
 */
export async function resolveDeferred(
	pending: PendingGoto[],
	{ onResolved, signal }: DeferredOptions,
): Promise<void> {
	if (pending.length === 0) return;

	const cookie = await googleCookieHeader();
	const state: ResolveState = { refused: false };
	const resolved = new Set<string>();
	const summary = (): void => {
		searchLog(
			`[goto] deferred done ${resolved.size}/${pending.length}${state.refused ? " (exit refused)" : ""}`,
		);
	};

	// Due-Zeit-Reihenfolge, aber je Token eine eigene Kette, max. MAX_PARALLEL
	// parallel (Q2: 4→6; sequentielle Fassung = Summe aller Waits statt
	// Maximum; Smoke v3.3).
	const held = [...pending].sort((a, b) => a.dueAt - b.dueAt);
	const budgetEnd = Date.now() + PHASE2_BUDGET_MS;
	/** Eine Token-Kette: Runden bis 302, Refusal oder Runden-Ende. */
	async function resolveHeldChain(href: string, startDueAt: number): Promise<string | undefined> {
		let dueAt = startDueAt;
		for (let round = 1; round <= HELD_ROUNDS; round++) {
			// Ab dem zweiten Re-Fetch (+5 s Slack): der Ask soll sicher
			// JENSEITIGS (vom letzten Ask verlängerte) Fenster landen.
			const slack = round > 1 ? HELD_SLACK_MS : 0;
			const waitMs = Math.max(0, dueAt - Date.now()) + HELD_MARGIN_MS + slack;
			if (Date.now() + waitMs > budgetEnd) return undefined;
			const outcome = await sleep(waitMs, signal);
			if (outcome === "aborted") return undefined;
			const ans = await askGoto(href, cookie, state, `p2#${round}`);
			if (ans.link) return ans.link;
			if (state.refused || !ans.heldDelayMs) return undefined;
			dueAt = Date.now() + ans.heldDelayMs;
		}
		return undefined;
	}
	const chains = await mapLimit(held, MAX_PARALLEL, (item) =>
		resolveHeldChain(item.href, item.dueAt),
	);
	chains.forEach((link, i) => {
		const item = held[i];
		if (link && item !== undefined) {
			resolved.add(item.href);
			onResolved(item.href, link);
		}
	});

	// Mop-Up: die Re-Arm-Delays laufen gegen Ende ihrer Fenster gegen null
	// (diag15: "held 29937ms" in Runde 4 -> Sekunden später 302). Ungelöste
	// Tokens 8 s reifen lassen und ein letztes Mal fragen.
	const unresolved = held.filter((h) => !resolved.has(h.href) && !state.refused);
	if (unresolved.length > 0) {
		const outcome = await sleep(MOPUP_WAIT_MS, signal);
		if (outcome === "done") {
			const mop = await mapLimit(unresolved, MAX_PARALLEL, (h) =>
				askGoto(h.href, cookie, state, "mop"),
			);
			mop.forEach((ans, i) => {
				const item = unresolved[i];
				if (ans.link && item !== undefined) {
					resolved.add(item.href);
					onResolved(item.href, ans.link);
				}
			});
		}
	}

	summary();
}