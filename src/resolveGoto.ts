import { getBrowserContext } from "./browser.js";
import { searchLog } from "./log.js";
import { sleep } from "./runtime.js";

/**
  * Node-side resolution of google.com/goto?url=CAES… redirects.
 *
  * The CAES blob is not decodable (opaque reference) — Google names the target
  * only in the `Location` header of the redirect (automdev/google-goto-url-fix).
  * Therefore: do NOT follow the redirect, but ask with `redirect: "manual"`
  * and read `Location` — also applies to non-3xx responses with Location.
  * Referer/Accept/Accept-Language are sent along like the browser does.
 *
  * Why NOT in the page context (page.evaluate + fetch)?
  *  The /goto redirect ends on a FOREIGN domain without CORS headers ->
  *  the in-page fetch dies at "TypeError: Failed to fetch". Node-fetch
  *  knows no CORS; the Chrome profile cookies come along per header.
 *
  * "Verifying your request" interstitial (fresh tokens, diagnostics 7/9/10):
  *  Fresh CAES tokens are held: the interstitial names its own wait time in
  *  the script (`delayMillis=` + `autoContinueMillis=`; diagnostics 10:
  *  42–87 s over 10 tokens, the meta-refresh variant is missing for us) —
  *  plus an EMPTY `challengeString=''`, which is no real challenge (serpmaven
  *  checks truthy, not mere presence). Procedure per serpmaven
  *  (nodemaven/serpmaven, src/serpmaven/links.py):
  *   - Phase 1: ask all tokens immediately; 302+Location -> target,
  *     interstitial -> parse delay, non-empty challengeString -> give up.
  *   - Phase 2: ask held tokens again in parallel (max. 4 chains) in their
  *     own rounds — each after the delay the interstitial names
  *     (+ margin), max. 4 rounds per token, delay cap 120 s,
  *     budget 400 s.
  *  Diagnostics 9: with redirect=manual + Referer all 27 tokens resolved
  *  cleanly with 302 (including the ones hanging in diagnostics 8) — the
  *  blind poll of v2 (30/90 s) is dropped in favor of the page-declared delay.
  *  Diagnostics 13: delayMillis = remaining hold duration at ask time (the
  *  hold is not re-issued per ask); ask after delay+1 s -> 302.
  *  Smoke v3.2 (2/8): the re-fetch is held AFRESH for 25–44 s —
  *  every ask extends the window. From round 2 on, ask with
  *  +5 s slack (diag13s 302 had 2 s slack, the smoke 1.5 s).
  *  Diag15/Smoke v3.4 (6/10, 190 s): the re-arm delays run toward null
  *  at the end of their windows — "held 29937ms" in round 4, seconds later
  *  the same token with 302 -> mop-up phase (8 s + last ask).
  *  Challenge variant (challengeString ~595 chars, window ~10 min):
  *  is not waited out but reported (cite fallback) — backlog:
  *  browser-tab resolution or deferred resolution.
  *  Every ask logs its outcome via stderr (serpmaven-like
  *  outcomes telemetry), so hanging runs explain themselves.
 *
  * Refusal: Location points to /sorry (or is missing entirely) -> Google blocks
  * this exit; further asks save (resolver is switched off for the run).
 *
  * Dedupe: identical CAES tokens (occur multiple times on one SERP)
  * are only resolved once.
 *
  * Split (S4): resolveGotoTargets() is only phase 1 (immediate-ask)
  * now; held tokens travel as pending list into resolveDeferred()
  * (round/slack/mop-up logic unchanged). S6 hangs resolveDeferred
  * non-blocking behind it (job registry in deferred.ts, since R3). L4: phase 1 is
  * abortable (signal chained with the deadline signal via AbortSignal.any in
  * search.ts); aborted tokens count as pending.
  * L6 (goto phase-1 tuning): phase 1 is PURELY an immediate-ask — per
  * token exactly ONE fetch with ~2-s timeout, overall cap PHASE1_DEADLINE_MS
  * (internal, independent of the outer signal). 302+Location -> map;
  * everything else (interstitial with heldDelayMs, timeout, abort) ->
  * IMMEDIATELY into the deferred job (pending with dueAt) — no held rounds
  * blocking in phase 1 anymore. The deferred job polls until ripeness
  * (built for exactly that): due-at semantics unchanged (resolveDeferred
  * waits until dueAt + margin and then asks).
 */

/**
  * Max. parallelism (mapLimit) — phase 1 AND deferred chains (Q2):
  * 4→6. Phase 1 is pure immediate-ask (~2 s timeout), phase 2 runs
  * over its own chains anyway — 6 in parallel tighten the runtime
  * without noticeably holding more load on Google.
 */
export const MAX_PARALLEL = 6;
const TIMEOUT_MS = 8_000;
/**
  * Phase-1 fetch timeout per ask (L6): phase 1 is pure immediate-ask —
  * an ask that doesn't answer in ~2 s counts as „nicht sofortauflösbar"
  * and travels into the deferred job (aborted semantics, fallback ripeness).
  * Phase 2 (resolveDeferred) keeps the more generous TIMEOUT_MS.
 */
const PHASE1_FETCH_TIMEOUT_MS = 2_000;
/**
  * Overall cap of phase 1 (L6): after PHASE1_DEADLINE_MS every open
  * ask dies (aborted -> pending with fallback ripeness). The cap is
  * chained INTERNALLY in resolveGotoTargets (AbortSignal.any) — it also
  * applies to callers without their own signal (e.g. tests/bench).
  * search.ts caps phase 1 additionally against the remaining deadline budget (GOTO_PHASE1_CAP_MS).
 */
const PHASE1_DEADLINE_MS = 2_500;
/**
  * Fallback ripeness for /goto tokens whose phase-1 ask was aborted by
  * abort signal (L4: deadline cap of the goto phase). The interstitial
  * doesn't name the hold duration (ask died before the answer) —
  * fresh tokens are typically held 42–87 s (diagnostics 10), so a
  * medium value is assumed; the round logic of resolveDeferred()
  * follows up and corrects via declared delay.
 */
export const ABORTED_HELD_FALLBACK_MS = 60_000;
/**
  * Longest delay the interstitial names and we still wait out.
  * Diagnostics 10 (fresh tokens): delayMillis ran 42–87 s — serpmavens
  * 60-s cap came from their ping path; our direct path needs more headroom.
 */
const HELD_WAIT_MAX_MS = 120_000;
/**
  * Rounds per held token (retry after delay).
  * Smoke v3.3: the delays shrink per round (42 s -> 27 s -> 14 s ->
  * 302); those released in round 3 had the smallest round-2 delays,
  * the rest hang with 4–14 s in round 3 — round 4 collects them.
 */
const HELD_ROUNDS = 4;
/**
  * Safety margin to the delay the interstitial names (first re-fetch).
  * Diagnostics 13 resolved with +1 s; in the smoke (margin 0.5 s) tokens
  * stayed hanging — a re-fetch just before ripeness may get held afresh by Google. 1.5 s cost that saves none.
 */
const HELD_MARGIN_MS = 1500;
/**
  * Additional slack from the second re-fetch on: the re-fetch is held
  * AFRESH for 25–44 s (smoke v3.2), every ask extends the window.
  * diag13s 302s had 2 s slack beyond the declared delay —
  * round 2+ asks with +5 s so the ask lands safely BEYOND the window.
 */
const HELD_SLACK_MS = 5000;
/** Overall budget for phase 2: three rounds à ≤120 s delay + margin/slack. */
const PHASE2_BUDGET_MS = 400_000;
/**
  * Mop-up: ask still-held tokens once more after the rounds.
  * Diag15: one token reported "held 29937ms" in round 4 — seconds later
  * the same token delivered 302. The re-arm delays run toward null at
  * the end of the windows; 8 s of waiting + one ask collect the rest.
 */
const MOPUP_WAIT_MS = 8_000;
const USER_AGENT =
	"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const REFERER = "https://www.google.com/search";

/** Interstitial declarations (serpmaven links.py): meta-refresh OR script. */
const RE_META_REFRESH = /<meta[^>]*content="(\d+);url=(\/goto\?[^"]+)"/i;
const RE_DELAY_MILLIS = /\bdelayMillis=(\d+)/;
const RE_CONTINUE_MILLIS = /\bautoContinueMillis=(\d+)/;
const RE_CHALLENGE = /\bchallengeString='([^']*)'/;
const RE_REDIRECT_URL = /\bredirectUrl='([^']+)'/;

/** Cookie header of the running browser session (google.com domain). */
async function googleCookieHeader(): Promise<string> {
	try {
		const context = await getBrowserContext();
		const cookies = await context.cookies("https://www.google.com");
		return cookies.map((c) => `${c.name}=${c.value}`).join("; ");
	} catch {
		return ""; // browser not there yet -> try without cookies
	}
}

/** One /goto response, evaluated. */
interface GotoAnswer {
		/** Final target (external host from Location). */
	link?: string;
		/** Wait time declared by the interstitial in ms (held). */
	heldDelayMs?: number;
	/**
	  * Ask was aborted via signal (L4: deadline cap of the goto phase
	  * or Esc) — neither refusal nor hold, but „später wieder fragen"
	  * (counts as pending in the deferred job).
	 */
	aborted?: boolean;
}

/** Refusal state across the entire run (serpmaven: disables resolver). */
interface ResolveState {
		/** Exit blocked (/sorry or similar) — further asks save. */
	refused: boolean;
}

/** Is the Location value a block redirect (/sorry, consent.*)? */
function isRefusalLocation(location: string): boolean {
	try {
		const u = new URL(location);
		return u.pathname.includes("/sorry") || /^(sorry|consent)\./i.test(u.hostname);
	} catch {
		return location.includes("/sorry");
	}
}

/** Location value counts as target only if external (not google/Google-own). */
function isDestination(url: string): boolean {
	try {
		const parts = new URL(url);
		if (!/^https?:$/i.test(parts.protocol)) return false;
			// about.google (feedback links etc.): never a target (diag15).
		if (/^about\.google$/i.test(parts.hostname)) return false;
			// Google-own hoppers: /goto, /url, /sorry, consent-* — no targets.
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

/** Short-grip for logs: CAES token head instead of a 200-char URL. */
function shortHref(href: string): string {
	const token = href.match(/goto\?url=([^&]+)/)?.[1] ?? href;
	return `${token.slice(0, 10)}…(${token.length})`;
}

/** Outcome log of a /goto ask (serpmaven: outcomes telemetry). */
function logAnswer(href: string, outcome: string): void {
	searchLog(`[goto] ${shortHref(href)} ${outcome}`);
}

/**
  * Ask one /goto (redirect=manual). Delivers link, heldDelayMs, aborted
  * or empty. Refusal (exit blocked) is noted in the shared `state`:
  * Location points to /sorry, or the body names neither target nor
  * interstitial. `tag` sits in the outcome log (e.g. p1 / p2#2) and makes
  * the run readable.
 *
  * Abort (L4): `signal` is chained with the ask-internal fetch timeout
  * via AbortSignal.any() — if the outer signal breaks (deadline cap or
  * Esc), the ask dies as `{ aborted: true }` instead of error/refusal.
  * The same applies to the ask-internal timeout (L6, phase 1: ~2 s): one
  * that doesn't answer immediately is „später wieder fragen" (pending), not
  * „nicht auflösbar". The caller counts aborted tokens as pending
  * (deferred job), never as „nicht auflösbar".
 *
  * @param timeoutMs fetch timeout of this ask (phase 1: ~2 s, L6;
  *        phase 2/mop-up: TIMEOUT_MS).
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
	// Ask-internal timeout + outer signal chained into ONE signal —
	// the catch block then distinguishes „timeout/abort" (-> pending)
	// from a real fetch error (-> unresolved).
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
					// Secure relative resolution (Google uses absolute Location, but sure is sure).
			const abs = new URL(location, href).toString();
			if (isDestination(abs)) {
				logAnswer(href, `${tag} 302 -> ${abs.slice(0, 64)}`);
				return { link: abs };
			}
					// Redirect onto a Google-own page: no target, but also no hold.
			logAnswer(href, `${tag} hop(google)`);
		}
			// 200/402/…: check the body for interstitial declarations.
		const body = await res.text();
			// Substance gate (serpmaven: no-Location-without-destination = refusal):
			// refusal only if the body carries NO interstitial marker —
			// body variants without the literal "/goto?" must not misfire.
		const interstitial =
			body.includes("/goto?") || body.includes("delayMillis") || body.includes("challengeString");
		if (!interstitial) {
			state.refused = true;
			logAnswer(href, `${tag} refused(body ${body.length}B)`);
			return {};
		}
			// JS challenge evaluated ONLY with non-empty challengeString — diagnostics 10:
			// the hold pages carry challengeString='' (empty), and an empty
			// challenge string is no challenge (serpmaven: group(1) truthy check).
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
			// Abort (phase-1 cap/Esc) OR ask-internal timeout (L6) are no
			// error outcomes: the caller grades the token as pending
			// (deferred job asks again).
		if (signal?.aborted || fetchTimeout.aborted) {
			logAnswer(href, `${tag} ${signal?.aborted && !fetchTimeout.aborted ? "aborted" : "timeout"}`);
			return { aborted: true };
		}
		logAnswer(href, `${tag} error(${err instanceof Error ? err.message : "?"})`);
		return {};
	}
}

/** map with bounded parallelism. */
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
					// noUncheckedIndexedAccess: the loop invariant secures the range,
					// but doesn't narrow an array element.
			if (item !== undefined) out[i] = await fn(item);
		}
	}
	await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
	return out;
}

// sleep() comes from src/runtime.ts (S5/V5: edge duplicate consolidated;
// identical "done"|"aborted" semantics, chosen here as the base).

/** One token held in phase 1 with due time (ms since epoch). */
export interface PendingGoto {
	href: string;
	dueAt: number;
}

/** Options of resolveDeferred(). */
interface DeferredOptions {
		/** Fired on every success (href -> final target URL). */
	onResolved: (href: string, link: string) => void;
	signal?: AbortSignal;
}

/**
  * Phase 1 (L6, pure immediate-ask): all /goto hrefs are asked EXACTLY
  * ONCE (dedupe, max. MAX_PARALLEL in parallel, ~2-s fetch timeout
  * per ask; Q2: 4→6).
  * 302+Location -> map; interstitial with heldDelayMs -> pending with the
  * ripeness declared in the interstitial (dueAt; margin/slack come only
  * in resolveDeferred); otherwise -> unresolved. Overall cap:
  * PHASE1_DEADLINE_MS (chained internally) — after that every open
  * ask dies and counts as pending with fallback ripeness.
  * Refusal (exit blocked) -> pending stays empty.
  * At the end: outcome summary on stderr.
 *
  * Held-round blocking is gone (L6): held tokens make no second round
  * in phase 1 anymore — they travel IMMEDIATELY into the
  * deferred job (resolveDeferred polls until ripeness, built for exactly that).
 *
  * Abort (L4): `signal` is SHARP from phase 1 on — search.ts chains the
  * search signal with the deadline signal (AbortSignal.any) and caps phase 1
  * with it. Aborted + timed-out asks count as pending with the
  * fallback ripeness (ABORTED_HELD_FALLBACK_MS) in the deferred job,
  * NEVER as „nicht auflösbar" — the cite fallback shall not
  * displace them.
  * @param signal abort/deadline signal (Esc or phase-1 cap).
  * @returns { map, pending } — map: href -> target (successes only; the rest
  *          falls back to the cite fallback in parserDom.ts), pending:
  *          held + aborted/timed-out tokens for resolveDeferred().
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

	// Phase-1 cap (L6): internal deadline + outer signal chained into ONE
	// signal — every open ask dies at the latest PHASE1_DEADLINE_MS
	// after start and then counts as pending (deferred job).
	const phaseDeadline = AbortSignal.timeout(PHASE1_DEADLINE_MS);
	const phaseSignal = signal ? AbortSignal.any([phaseDeadline, signal]) : phaseDeadline;

	// Phase 1: ask all tokens immediately — per token exactly ONE ask.
	const first = await mapLimit(unique, MAX_PARALLEL, (href) =>
		askGoto(href, cookie, state, "p1", phaseSignal, PHASE1_FETCH_TIMEOUT_MS),
	);
	const pending: PendingGoto[] = [];
	unique.forEach((href, i) => {
		const ans = first[i];
		if (ans?.link) resolved.set(href, ans.link);
		else if (ans?.heldDelayMs) pending.push({ href, dueAt: Date.now() + ans.heldDelayMs });
		else if (ans?.aborted) {
					// Phase-1 cap/deadline/Esc/ask timeout killed the ask:
					// treat as pending (deferred job), not as refusal/
					// unresolvable.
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
  * Phase 2 (deferred): ask held tokens again after their declared delay
  * (due-time order, one own chain per token, max. MAX_PARALLEL in
  * parallel, max. 4 rounds, budget 400 s, abortable via Esc), then
  * mop-up round. Every success is reported via onResolved().
  * At the end: outcome summary on stderr.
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

	// Due-time order, but one own chain per token, max. MAX_PARALLEL in
	// parallel (Q2: 4→6; a sequential take = sum of all waits instead of
	// maximum; smoke v3.3).
	const held = [...pending].sort((a, b) => a.dueAt - b.dueAt);
	const budgetEnd = Date.now() + PHASE2_BUDGET_MS;
	/** One token chain: rounds until 302, refusal or round end. */
	async function resolveHeldChain(href: string, startDueAt: number): Promise<string | undefined> {
		let dueAt = startDueAt;
		for (let round = 1; round <= HELD_ROUNDS; round++) {
					// From the second re-fetch on (+5 s slack): the ask should land
					// safely BEYOND the (extended by the last ask) window.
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

	// Mop-up: the re-arm delays run toward null at the end of their windows
	// (diag15: "held 29937ms" in round 4 -> seconds later 302). Let unresolved
	// tokens ripen 8 s and ask one last time.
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