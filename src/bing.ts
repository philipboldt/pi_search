import { handleConsentPage, newPage, scheduleIdleClose } from "./browser.js";
import { extractBingSerp } from "./bingDom.js";
import type { DeadlineController } from "./deadline.js";
import { GoogleSearchError } from "./errors.js";
import { PhaseTracker } from "./phases.js";
import { combinedSignal, makeStep, raceAbort } from "./runtime.js";
import type { BingParseResult, BingParseStats, BingResult, TimeRange } from "./types.js";

/**
 * Bing-Websuche (dritte Engine, Schritt A3 aus plan-bing-ddg-ai.md).
 *
 * Nahezu 1:1 das DDG-Muster (src/duckduckgo.ts): eigene Page im (warmen)
 * Broker-Context via newPage() → Direkt-URL mit goto → waitForSelector
 * (natürliches Cap, Timeout ≠ Fehler) → page.evaluate(extractBingSerp) →
 * Mapping auf BingResult[] → page.close() IMMER im finally +
 * scheduleIdleClose().
 *
 * Quelle: `https://www.bing.com/search?q=<query>` — DOM-SERP mit 10×
 * `li.b_algo`-Blöcken. Markup-Befunde, URL-Decode (ck/a-Wrapper) und
 * Ad-Marker stehen in src/bingDom.ts; hier geht es nur um die
 * Navigationsteil (Befunde: test-artifacts/probe-bing.md):
 *
 *  - **Direkt-URL als Primärpfad** (Bing braucht kein Tippen, wie Google
 *    im balanced-Modus): `q` + `count=30` + `mkt`/`setlang` + optional
 *    `filters`.
 *  - **`count=30` IMMER mitsetzen** (A0-Befund §5.2/§7): der Param ist
 *    KEINE Seitenlängen-Steuerung (stets 10 Treffer), sondern der
 *    deterministische Cloudflare-Turnstile-Bypass — Plain-`?q=…`-URLs
 *    landen manchmal im „Noch ein letzter Schritt"-Interstitial,
 *    `count=`-URLs laufen deterministisch durch (~0.2–0.4 s).
 *  - **`mkt`/`setlang` aus `language`** (A0-Befund §7, Ableitung wie
 *    glFromHl(), nur einfacher): "de" → mkt=de-DE + setlang=de,
 *    "en" → mkt=en-US + setlang=en; bereits regionalisiert ("de-AT") →
 *    1:1 übernommen (Sprache klein, Region groß).
 *  - **Zeitfilter** `filters=ex1:"…"` (A0-Befund §6, über die Toolbar-
 *    Links von #b_tween live verifiziert): day→ez1, week→ez2,
 *    month→ez3, year→ez5_<von>_<bis> (Bing-interne Tages-Indizes =
 *    Unix-Tage; die Probe am 2026-12-20 lieferte ez5_20442_20807 =
 *    [heute-365, heute]). Underscore-Formen und die qft-Legacy-Form
 *    werden von Bing ignoriert → verworfen. Unbekannte Werte →
 *    KEIN Filter (Google-Default-Regel). Wirkung auf die organischen
 *    Top-Titel ist nachweislich schwach (Befund §6) — mitführen, aber
 *    nicht auf sichtbare Ergebnis-Veränderung wetten.
 *  - **Consent-Guard** (A0-Befund §5.1): der bnp-Cookie-Banner erscheint
 *    nur bei der ERSTEN Navigation der Browser-Session und persistiert
 *    danach — kein Zwang zum Klick, aber handleConsentPage() aus
 *    browser.ts ist der billige Guard und läuft als No-op, wenn kein
 *    Banner sichtbar ist. Die größere Hürde ist Turnstile (§5.2), die
 *    löst `count=` — nicht Consent-Handling.
 *
 * Graceful Degrade statt Wurf (Spiegel DDG): Turnstile-Wall / Layout-
 * Drift liefern keine `li.b_algo`-Blöcke → der Kernel meldet canary
 * "drift" mit 0 Treffern als TEILERGEBNIS; ein Navigation-Timeout unter
 * geteilter Deadline (Rest-Budget-AbortSignal) liefert ebenso ein
 * Teilergebnis statt eines Wurfs. Ein User-Signal-Abbruch dagegen fliegt
 * durch. A4/Extension verdrahtet die Engine-Sektion (degraded-Note bei
 * canary=drift oder 0 Treffern); der Runner meldet die nackten Notes.
 *
 * D2-Verdrahtung (Spiegel DDG, src/engines.ts + search.ts):
 *  - `deadline`: geteilte DeadlineController-Instanz aus search.ts
 *    (gemeinsames Absolut-Budget): goto/Selector-Caps klemmen aufs
 *    Rest-Budget; notePhase() meldet überschnittene Phasen für die
 *    cutPhase-Note.
 *  - `tracker`: eigener PhaseTracker — Phasen bing-navigate / bing-wait /
 *    bing-extract landen in der Engine-Sektion (phaseTimings), NICHT im
 *    Top-Level-Timing-Array (Rückwärtskompatibilität der Reports).
 *  - `html`: Roh-HTML der Bing-Seite (vor page.close()) — der Snapshot
 *    wählt es referenz-first aus den Engine-Slots (search.ts).
 */

/** Bing-Endpoint (DOM-SERP; s. Modul-Doc + bingDom.ts). */
const BING_ENDPOINT = "https://www.bing.com/search";
/** Timeout der Navigation (domcontentloaded; Bing rendert schnell). */
const GOTO_TIMEOUT_MS = 20_000;
/**
 * Natürliches Cap für waitForSelector("li.b_algo") (Spiegel DDG: 10 s —
 * Bing rendert die Trefferblöcke serverseitig im DOM; ein Timeout ist
 * kein Fehler, der Kernel meldet drift/leer).
 */
const RESULT_SELECTOR_CAP_MS = 10_000;
/**
 * `count`-Param Wert (A0-Befund §5.2/§7): KEIN Seitenlängen-Steuerung
 * (stets 10 Treffer), sondern der deterministische Turnstile-Bypass —
 * jede SERP-URL bekommt ihn immer mit.
 */
const TURNSTILE_BYPASS_COUNT = "30";

export interface BingSearchOptions {
	/** Die Suchanfrage. */
	query: string;
	/** Maximale Anzahl Treffer (1–10, Standard 10; Bing liefert 10/Page). */
	numResults?: number;
	/**
	 * Sprach-/Regions-Parameter (Spiegel SearchOptions.language, z. B.
	 * "de", "en", "de-AT") → `mkt`/`setlang` (A0-Befund §7). Standard "de".
	 */
	language?: string;
	/**
	 * Zeitfilter → `filters=ex1:"ez…"`-Mapping (A0-Befund §6);
	 * unbekannt/weggelassen → kein Filter.
	 */
	timeRange?: TimeRange;
	/** Abbruch-Signal (z. B. Pi-Tool-Abbruch via Esc). */
	signal?: AbortSignal;
	/** Fortschritts-Callback für die Tool-UI. */
	onProgress?: (message: string) => void;
	/**
	 * Hard Deadline (D2): geteilte DeadlineController-Instanz aus search.ts
	 * (gemeinsames Absolut-Budget). goto/Selector-Caps klemmen aufs
	 * Rest-Budget; läuft die Deadline in goto/warten über, kommt ein
	 * TEILERGEBNIS (0 Treffer, canary drift) statt eines Wurfs — ein
	 * User-Signal-Abbruch dagegen fliegt durch.
	 */
	deadline?: DeadlineController;
	/**
	 * Phase-Tracker (D2): verzeichnet bing-navigate / bing-wait /
	 * bing-extract in der Engine-Sektion (phaseTimings). Fehlt → kein
	 * Profiling.
	 */
	tracker?: PhaseTracker;
}

/** Ergebnis einer Bing-Suche (A3-Form; search.ts bettet sie in eine EngineSearchSection ein). */
export interface BingSearchResponse {
	/** Treffer, positioniert und auf numResults gecappt. */
	results: BingResult[];
	/** Selector-Canary der Extraktion ("ok" | "drift"; s. BingParseStats). */
	canary: BingParseStats["canary"];
	/** Diagnose-Zähler der DOM-Extraktion (entries/dropped/ads/canary). */
	stats: BingParseStats;
	/** Wall-Time des Laufs in Millisekunden. */
	wallMs: number;
	/**
	 * Roh-HTML der Bing-Seite (vor page.close()). Leer beim
	 * Deadline-Teilergebnis (Navigation wurde abgebrochen).
	 */
	html: string;
}

/**
 * Sprach-/Regions-Parameter für Bing ableiten (A0-Befund §7, Muster
 * glFromHl() aus navigate.ts, aber einfach): bereits regionalisiertes
 * `language` ("de-AT") → 1:1 (Sprache klein, Region groß); reiner
 * Sprachcode → Default-Region ("de"→DE, "en"→US, sonst Regionen-Code
 * = Sprachcode in Großbuchstaben — Bing interpretiert kulant).
 */
export function bingMktFromLanguage(
	language: string,
): { mkt: string; setlang: string } {
	const parts = language.split("-");
	const lang = (parts[0] ?? "").toLowerCase();
	if (lang === "") return { mkt: "de-DE", setlang: "de" };
	if (parts.length > 1) {
		return { mkt: `${lang}-${(parts[1] ?? "").toUpperCase()}`, setlang: lang };
	}
	const DEFAULT_REGION: Record<string, string> = { de: "DE", en: "US" };
	const region = DEFAULT_REGION[lang] ?? lang.toUpperCase();
	return { mkt: `${lang}-${region}`, setlang: lang };
}

/**
 * timeRange → Bing-`filters`-Wert (A0-Befund §6, über die Toolbar-Links
 * von #b_tween live verifiziert): day→ez1, week→ez2, month→ez3,
 * year→ez5_<von>_<bis> mit Bing-internen Tages-Indizes (= Unix-Tage ab
 * 1970-01-01; die Probe am 2026-12-20 lieferte ez5_20442_20807 =
 * [heute-365, heute]). Laufzeit-Unbekanntes (z. B. roheinput) →
 * undefined → der Aufrufer hängt KEINEN filters-Param an
 * (Google-Default-Regel, Spiegel timeRangeToTbs()).
 */
export function bingTimeRangeFilter(
	timeRange: TimeRange | undefined,
): string | undefined {
	switch (timeRange) {
		case "day":
			return 'ex1:"ez1"';
		case "week":
			return 'ex1:"ez2"';
		case "month":
			return 'ex1:"ez3"';
		case "year": {
			const to = Math.floor(Date.now() / 86_400_000);
			return `ex1:"ez5_${to - 365}_${to}"`;
		}
		default:
			return undefined;
	}
}

/**
 * Bing-SERP-Direkt-URL bauen (Spiegel buildSearchUrl() aus navigate.ts):
 * q + count=30 (Turnstile-Bypass, A0-Befund §5.2) + mkt/setlang aus
 * language + optional filters aus timeRange. Bewusst www.bing.com
 * (nicht bing.de) — ein Konsultations-Endpoint wie bei Google.
 */
export function buildBingUrl(
	query: string,
	// `| undefined` explizit: exactOptionalPropertyTypes — der Runner
	// reicht opts.language/opts.timeRange direkt durch.
	opts: { language?: string | undefined; timeRange?: TimeRange | undefined } = {},
): string {
	const params = new URLSearchParams({ q: query, count: TURNSTILE_BYPASS_COUNT });
	const { mkt, setlang } = bingMktFromLanguage(opts.language ?? "de");
	params.set("mkt", mkt);
	params.set("setlang", setlang);
	const filter = bingTimeRangeFilter(opts.timeRange);
	if (filter !== undefined) params.set("filters", filter);
	return `${BING_ENDPOINT}?${params.toString()}`;
}

/**
 * Bing-Suche: liefert die besten organischen Treffer als positionierte
 * Liste (Ads aussortiert) + Diagnose.
 */
export async function bingSearch(
	opts: BingSearchOptions,
): Promise<BingSearchResponse> {
	const trimmed = opts.query.trim();
	if (!trimmed) throw new GoogleSearchError("Query darf nicht leer sein.");
	const numResults = Math.min(Math.max(opts.numResults ?? 10, 1), 10);

	const startedAt = Date.now();
	/** Schritt melden + Abbruch prüfen (S5/V5: step-Factory aus runtime.ts). */
	const step = makeStep({ onProgress: opts.onProgress, signal: opts.signal });

	/** Wall-Time seit Lauf-Start (für alle Rückgabe-Pfade). */
	const wallMs = (): number => Date.now() - startedAt;
	/** Zero-Stats für das Deadline-Teilergebnis (Navigation wurde abgebrochen). */
	const zeroStats = (): BingParseStats => ({ entries: 0, dropped: 0, ads: 0, canary: "drift" });
	/** Phase beenden + an die Deadline melden (capped-Flag fürs Timing). */
	const endPhase = (name: string, capped: boolean): void => {
		opts.tracker?.end(name, capped);
		opts.deadline?.notePhase(name);
	};

	step("Bing: Seite öffnen…");
	const page = await newPage();
	try {
		const url = buildBingUrl(trimmed, {
			language: opts.language,
			timeRange: opts.timeRange,
		});
		// User-Signal + Rest-Budget-Deadline als EIN Signal verkettet
		// (combinedSignal() aus runtime.ts — dieselbe Verkettung wie DDG):
		// raceAbort() bricht bei beidem; der Catch unten unterscheidet.
		const signal = combinedSignal(opts.signal, opts.deadline);

		// Phase bing-navigate: Cap aufs Rest-Budget; Deadline-Überschreitung
		// → TEILERGEBNIS (die Seite kam gar nicht erst an), User-Abbruch fliegt.
		opts.tracker?.start();
		const gotoCap = opts.deadline ? opts.deadline.phaseCap(GOTO_TIMEOUT_MS) : GOTO_TIMEOUT_MS;
		try {
			await raceAbort(
				page.goto(url, { waitUntil: "domcontentloaded", timeout: Math.max(1, gotoCap) }),
				signal,
			);
		} catch (err) {
			if (opts.signal?.aborted && err instanceof GoogleSearchError) throw err;
			endPhase("bing-navigate", true);
			return {
				results: [],
				canary: "drift",
				stats: zeroStats(),
				wallMs: wallMs(),
				html: "",
			};
		}
		endPhase("bing-navigate", gotoCap < GOTO_TIMEOUT_MS);

		// Consent-Guard (A0-Befund §5.1): der bnp-Cookie-Banner erscheint nur
		// bei der ersten Navigation der Session und persistiert danach —
		// handleConsentPage() ist der billige Guard (No-op ohne Banner; die
		// Selector-Liste deckt die bnp-Buttons via Text/aria-label ab).
		await handleConsentPage(page);

		// Phase bing-wait: Selector-Timeout ist kein Fehler (Turnstile-Wall,
		// leeres SERP, Deadline): der Kernel läuft trotzdem und meldet
		// drift/leer. Ein Signal-Abbruch dagegen fliegt durch.
		opts.tracker?.start();
		step("Bing: Treffer abwarten…");
		const waitCap = opts.deadline ? opts.deadline.phaseCap(RESULT_SELECTOR_CAP_MS) : RESULT_SELECTOR_CAP_MS;
		try {
			await raceAbort(
				page.waitForSelector("li.b_algo", { timeout: Math.max(1, waitCap) }),
				signal,
			);
		} catch (err) {
			if (opts.signal?.aborted && err instanceof GoogleSearchError) throw err;
		}
		endPhase("bing-wait", waitCap < RESULT_SELECTOR_CAP_MS);

		// Phase bing-extract: der Kernel läuft auch nach Deadline-Abbruch
		// WENDESTENS einmal (Teilergebnis schlägt Wurf, wie in search.ts).
		opts.tracker?.start();
		step("Bing: Treffer extrahieren…");
		const parsed: BingParseResult = await page.evaluate(extractBingSerp);
		opts.tracker?.end("bing-extract", (opts.deadline?.remainingMs() ?? 1) <= 0);
		opts.deadline?.notePhase("bing-extract");

		const results = parsed.results.slice(0, numResults).map((r, i) => ({
			position: i + 1,
			title: r.title,
			url: r.url,
			snippet: r.snippet,
		}));
		const html = await page.content();
		return {
			results,
			canary: parsed.stats.canary,
			stats: parsed.stats,
			wallMs: wallMs(),
			html,
		};
	} finally {
		await page.close().catch(() => {});
		scheduleIdleClose();
	}
}