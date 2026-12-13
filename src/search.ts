import * as path from "node:path";
import {
	newPage,
	handleConsentPage,
	warmUpProfile,
	scheduleIdleClose,
	closeBrowser,
	withBrowserLock,
	getBrowserContext,
	brokerWasCold,
} from "./browser.js";
import { ARTIFACT_DIR } from "./paths.js";
import { extractResultsFromDom, extractAiOverviewFromDom } from "./parser.js";
import { resolveGotoTargets, resolveDeferred, type PendingGoto } from "./resolveGoto.js";
import { throttleSearch } from "./rateLimit.js";
import { humanScroll, humanPause, humanType } from "./human.js";
import { detectCaptchaPrompt, resolveCaptchaPrompt } from "./captcha.js";
import { CaptchaError, GoogleSearchError } from "./errors.js";
import { saveSnapshot, loadCachedResponse, DEFAULT_CACHE_TTL_MS } from "./persist.js";
import type { Page } from "playwright";
import type { SearchOptions, SearchResponse, SearchResult } from "./types.js";

const GOOGLE_HOME = "https://www.google.com/";
const SEARCH_BOX = 'textarea[name="q"]';

/**
 * Google-Websuche: liefert die besten Treffer (Standard 5) als JSON-Struktur
 * UND die Zusammenfassung aus der Google-KI-Suche (AI Overview).
 *
 * Navigations-Strategie (wichtigstes Anti-Erkennungs-Paket):
 *  1. Warmup: frisches Profil zuerst auf der google-Startseite vorbeibringen
 *  2. Startseite laden (nicht direkt /search?q=… – Direct-SERP-Hits sind
 *     das stärkste Bot-Signal)
 *  3. Query wie ein Mensch ins Suchfeld TYPEN und Enter drücken
 *  4. Fallback auf Direkt-URL, falls das Suchfeld fehlt
 * Captcha wird früh erkannt und mit einem Recovery-Ladder behandelt
 * (menschlicher Klick → ggf. neuer Versuch → erst dann Abbruch).
 */
export async function googleSearch(
	query: string,
	options: SearchOptions = {},
): Promise<SearchResponse> {
	// Seriell gegen parallele Tool-Calls (Pi führt Calls parallel aus):
	// derselbe Chrome/Context verträgt nur einen Suchlauf zur Zeit.
	return withBrowserLock(() => googleSearchUnlocked(query, options));
}

async function googleSearchUnlocked(
	query: string,
	options: SearchOptions = {},
): Promise<SearchResponse> {
	const trimmed = query.trim();
	if (!trimmed) throw new GoogleSearchError("Query darf nicht leer sein.");

	const numResults = Math.min(Math.max(options.numResults ?? 10, 1), 10);
	const hl = options.language ?? "de";
	/** Schritt melden + Abbruch prüfen (Pi-Tool-Abbruch via Esc). */
	const step = (msg: string) => {
		options.onProgress?.(msg);
		if (options.signal?.aborted) throw new GoogleSearchError("Abgebrochen (Signal).");
	};

	// Cache: frische gespeicherte Response für dieselbe Query direkt ausliefern,
	// damit Google nicht unnötig oft kontaktiert wird. Standard: 24 h TTL,
	// per cacheTtlMs überschätzbar (0 = immer frisch suchen).
	const cached = await loadCachedResponse(trimmed, options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS);
	if (cached) {
		step("Aus dem Cache…");
		return { ...cached, results: cached.results.slice(0, numResults) };
	}

	// Rate-Limit nur bei Cold-Start (S3): Broker-Spawn oder Local-Launch-
	// Fallback = frischer Browser. Warm (Broker lief schon) = kein Throttle,
	// den Stagger übernimmt der Parallel-Runner (S7). Deshalb zuerst die
	// Verbindung aufbauen – erst dann liefert brokerWasCold() die Antwort.
	await getBrowserContext();
	if (brokerWasCold()) {
		step("Rate-Limit…");
		await throttleSearch();
	}
	// Cold-Profil? Erst die Startseite „anfahren", dann suchen.
	step("Profil aufwarmsen…");
	await warmUpProfile();

	step("Browser öffnen…");
	const page = await newPage();
	try {
		step("Startseite laden & Query eintippen…");
		await goToResultsPage(page, trimmed, hl);
		assertNoCaptchaPage(page);

		step("Ergebnisse abwarten…");
		await page.waitForSelector("#search, #rso", { timeout: 20_000 });
		// Kurze Ruhezeit, damit die KI-Zusammenfassung nachladen kann.
		await page.waitForTimeout(2_500);
		// Lazy-Loading: Google lädt weitere Treffer erst beim Scrollen nach.
		// Also so lange wie ein Mensch lesen würde weiterscrollen, bis keine
		// neuen Treffer mehr nachkommen (max. 6 Runden, 2 stabile Runden genügen).
		step("SERP scrollen…");
		await scrollUntilResultsStabilize(page);
		await humanPause();

		// Extraktion mit Retry: ein halb gerendertes SERP (Lazy-Loading,
		// Consent-Overlay) kann h3-Treffer ohne auflösbare URLs enthalten –
		// dann kurz warten und erneut parsen (mind. 3 Anläufe).
		step("Treffer extrahieren…");
		let parsed = await page.evaluate(extractResultsFromDom);
		for (let attempt = 0; parsed.results.length === 0 && attempt < 2; attempt++) {
			await page.waitForTimeout(2_500);
			parsed = await page.evaluate(extractResultsFromDom);
		}

		// /goto-Auflösung (node-seitig, src/resolveGoto.ts): der In-Page-Fetch
		// starb am CORS-Sieg des Cross-Origin-Redirects bzw. am Interstitial
		// ohne Session-Cookie. Node-fetch kennt kein CORS und bekommt die
		// Chrome-Profil-Cookies mit -> sauberer 302 bis ans Ziel.
		// Phase 1 fragt sofort; gehaltene Tokens (CAES-Reifezeit ~60 s)
		// laufen über resolveDeferred in die Runden-Logik (übergangsweise
		// noch blocking — S6 macht das non-blocking). Esc wird respektiert.
		const gotoHrefs = parsed.results
			.filter((r) => r.gotoHref)
			.map((r) => r.gotoHref as string);
		const gotoResolved =
			gotoHrefs.length > 0
				? await resolveGotoTargets(gotoHrefs, options.signal)
				: { map: new Map<string, string>(), pending: [] as PendingGoto[] };
		if (gotoResolved.pending.length > 0) {
			await resolveDeferred(gotoResolved.pending, {
				onResolved: (href, link) => gotoResolved.map.set(href, link),
				signal: options.signal,
			});
		}
		const gotoMap = gotoResolved.map;

		const results: SearchResult[] = parsed.results.slice(0, numResults).map((r, i) => {
			const target = r.gotoHref ? gotoMap.get(r.gotoHref) : undefined;
			return {
				position: i + 1,
				title: r.title,
				url: target ?? r.url,
				snippet: r.snippet,
				resolvedVia: target ? "goto" : r.resolvedVia,
			};
		});

		// Graceful Degrade: Teilausfälle werden annotiert statt geworfen.
		// Nur ein SERP, das überhaupt nicht gerendert hat (kein #rso/#search,
		// keine yuRUbf-Blöcke), ist ein echter Fehler.
		const notes: string[] = [];
		const gotoFailed = gotoHrefs.length - gotoMap.size;
		if (gotoFailed > 0) {
			notes.push(`${gotoFailed} /goto-URL(s) nicht auflösbar (cite-Fallback)`);
		}
		if (parsed.stats.dropped > 0) {
			notes.push(`${parsed.stats.dropped} Treffer ohne auflösbare URL verworfen`);
		}
		if (parsed.stats.canary === "drift") {
			notes.push(
				"Selector-Drift: keine yuRUbf/UWckNb-Anker mehr (Pass-2-Fallback aktiv) – Parser-Selectoren prüfen!",
			);
		}
		if (results.length === 0) {
			const serpPresent =
				(await page.locator("#search, #rso").count()) > 0 ||
				(await page.locator("div.yuRUbf").count()) > 0;
			if (serpPresent) {
				notes.push("0 Treffer extrahiert trotz vorhandenem SERP (DOM-Struktur geändert?)");
			} else {
				throw new GoogleSearchError(
					"Keine Suchtreffer gefunden (DOM-Struktur geändert?).",
				);
			}
		}

		const aiSummary = await page.evaluate(extractAiOverviewFromDom);

		// Snapshot für spätere Offline-Analyse (Parser-Tests, DOM-Debug)
		// und Cache-Auslieferung speichern. Darf die Suche nie kippen.
		const response: SearchResponse = {
			query: trimmed,
			results,
			aiSummary,
			searchedAt: new Date().toISOString(),
			source: "google",
			status: {
				level: notes.length > 0 ? "degraded" : "ok",
				notes,
			},
		};
		void saveSnapshot(trimmed, await page.content(), response);

		return response;
	} catch (err) {
		// Diagnose: Screenshot + URL + rohes HTML bei Fehler speichern.
		await saveDiagnostics(page, err, trimmed);
		throw err;
	} finally {
		await page.close().catch(() => {});
		scheduleIdleClose();
	}
}

/**
 * Scroll-Schleife für Lazy-Loaded Results: scrollt naturbelassen weiter,
 * bis die Treffer-Zahl zwei Runden stabil bleibt (oder das Limit greift).
 */
async function scrollUntilResultsStabilize(page: Page): Promise<void> {
	const countResults = () =>
		document.querySelectorAll(
			'a[href] h3, a[href] [role="heading"][aria-level="3"]',
		).length;

	let lastCount = await page.evaluate(countResults);
	let stableRounds = 0;
	for (let round = 0; round < 6 && stableRounds < 2; round++) {
		await humanScroll(page);
		await page.waitForTimeout(700 + Math.floor(Math.random() * 1_200));
		const count = await page.evaluate(countResults);
		if (count === lastCount) {
			stableRounds++;
		} else {
			stableRounds = 0;
			lastCount = count;
		}
	}
}

/**
 * Ankunft auf der Ergebnis-Seite:
 *  - Startseite laden, Consent bestätigen
 *  - Suchfeld finden und Query menschlich eintippen + Enter
 *  - Fallback: Direkt-URL (falls kein Suchfeld / seltsame Weiterleitung)
 */
async function goToResultsPage(page: Page, query: string, hl: string): Promise<void> {
	await page.goto(GOOGLE_HOME, { waitUntil: "domcontentloaded" });
	await handleConsentPage(page);

	const box = page.locator(SEARCH_BOX).first();
	const boxVisible = await box.isVisible({ timeout: 8_000 }).catch(() => false);

	if (boxVisible) {
		// Kurze „Landephähe"-Pause, dann wie ein Mensch: Maus-Approach + Tippen.
		await humanPause(400, 1_200);
		await humanType(page, SEARCH_BOX, query);
		await humanPause(200, 600); // kurze Pause vor Enter
		await page.keyboard.press("Enter");
		await page.waitForURL(/\/search\?/, { timeout: 15_000 }).catch(() => {});
		// Falls Google trotzdem auf der Startseite geblieben ist: Fallback.
		if (!page.url().includes("/search")) {
			await goToResultsViaUrl(page, query, hl);
		}
	} else {
		await goToResultsViaUrl(page, query, hl);
	}
}

/** Fallback: Direkt-Navigation auf die Ergebnis-Seite. */
async function goToResultsViaUrl(page: Page, query: string, hl: string): Promise<void> {
	const url = `https://www.google.com/search?q=${encodeURIComponent(query)}&hl=${encodeURIComponent(hl)}&num=20`;
	await page.goto(url, { waitUntil: "domcontentloaded" });
	await handleConsentPage(page);
}

/**
 * Captcha-Erkennung + Recovery-Ladder:
 *  1. Früh prüfen (URL ODER reCAPTCHA-Frame auf der Seite)
 *  2. Menschliche Checkbox-Lösung versuchen (captcha.ts)
 *  3. Ein Neustart der Suche auf frischer Seite
 *  4. Erst dann CaptchaError
 */
async function assertNoCaptchaPage(page: Page): Promise<void> {
	if (!(await detectCaptchaPrompt(page))) return;

	// Versuch 1: menschliche Lösung auf dieser Seite.
	try {
		await resolveCaptchaPrompt(page);
		await page.waitForSelector("#search, #rso", { timeout: 15_000 }).catch(() => {});
		if (!(await detectCaptchaPrompt(page))) return;
	} catch {
		// CaptchaError von resolveCaptchaPrompt -> Neustart-Versuch unten
	}

	// Versuch 2: Seite neu aufmachen und die Suche wiederholen (einmalig).
	await humanPause(2_000, 4_000); // wie ein Mensch, der kurz nachdenkt
	const query = new URL(page.url()).searchParams.get("q");
	if (query) {
		await goToResultsViaUrl(page, query, "de");
		if (!(await detectCaptchaPrompt(page))) {
			try {
				await resolveCaptchaPrompt(page);
			} catch {
				// durchgereicht unten
			}
		}
	}

	if (await detectCaptchaPrompt(page)) {
		throw new CaptchaError(
			"Google-Prüfung auch nach menschlichem Klick + Neustart nicht gelöst.",
		);
	}
}

/** Captcha-Prüfung an der URL (für aiSearch.ts, das die Seite selbst führt). */
export function assertNoCaptcha(url: string): void {
	if (/google\.[a-z.]+\/sorry\//i.test(url) || /[?&]captcha/i.test(url)) {
		throw new CaptchaError();
	}
}

/** Diagnose-Artefakte: Screenshot + URL/Text + HTML-Snapshot bei jedem Suchfehler. */
async function saveDiagnostics(page: Page, err: unknown, query: string): Promise<void> {
	try {
		const fs = await import("node:fs");
		const dir = ARTIFACT_DIR;
		fs.mkdirSync(dir, { recursive: true });
		const stamp = new Date().toISOString().replace(/[:.]/g, "-");
		const html = await page.content().catch(() => "");
		if (html) {
			fs.writeFileSync(path.join(dir, `error-${stamp}.html`), html);
			// Zusätzlich als Snapshot ablegen, damit debug-dom/offline ihn findet.
			void saveSnapshot(query, html);
		}
		await page.screenshot({ path: path.join(dir, `error-${stamp}.png`), fullPage: false });
		fs.writeFileSync(
			path.join(dir, `error-${stamp}.txt`),
			`URL: ${page.url()}\nFehler: ${err instanceof Error ? err.message : String(err)}`,
		);
		console.error(`[diagnose] Screenshot + URL in test-artifacts/ gespeichert (error-${stamp}.png)`);
	} catch {
		// Diagnose darf den Originalfehler nie verdecken
	}
}

/** processes sauberes Beenden: Browser bei Prozessende schließen. */
export function registerShutdownHooks(): void {
	const cleanup = () => void closeBrowser();
	process.once("beforeExit", cleanup);
	process.once("SIGINT", () => {
		cleanup();
		process.exit(130);
	});
}