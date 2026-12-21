/**
 * SERP-Pagination (R6, plan-r6-r8.md Teil 2): ?start=10-Multi-Page mit
 * URL-Dedupe über Seiten, Deadline-Budget-Regel und Page-2+-Degrade.
 *
 * Muster (pi-webaio bin/google-cdp-broker.mjs):
 *  - Stride 10: Seite n → `?start=` (n-1)*10 (Google-Pagination).
 *  - Budget-Regel: die nächste Seite wird NUR versucht, wenn das
 *    Rest-Budget der Hard-Deadline >= PAGE_BUDGET_FLOOR_MS ist —
 *    sonst Teilergebnis mit Status-Note (nächste Seite nur attempted,
 *    wenn Restbudget reicht).
 *  - Failure-Semantik: Page-1-Fehler propagiert wie bisher (Wurf);
 *    Page-2+-Fehler (Nav-Fehler, Wall, leere Seite) DEGRADIERT:
 *    gemergte Seite-1-Ergebnisse bleiben, Status-Note
 *    „pagination: Seite <n> fehlgeschlagen (<Grund>)", Level via
 *    classifyStatus() (status.ts — nicht-deferred-Note → degraded).
 *  - URL-Dedupe über Seiten via canonicalUrl() (src/urls.ts): gleiche
 *    URL (www-/Trailing-Slash-Varianten) wird nicht doppelt gelistet;
 *    URL-lose Treffer (url: "") bleiben immer erhalten.
 *
 * Der Loop ist bewusst browserfrei: das Laden einer Seite kommt als
 * injectiertes loadPage()-Callback (echt in search.ts, Fake in den
 * Tests), Tracker/Deadline/step ebenfalls — damit sind Budget-Regel,
 * Dedupe, Degrade und Early-Stop ohne Browser unit-testbar
 * (test/pagination.test.ts). DDG/Bing bleiben Seite-1-only
 * (DDG-`s=`/Bing-`first=` sind explizit out of scope).
 */
import { canonicalUrl } from "./urls.js";
import type { ParsedSerp, ParseStats } from "./types.js";

/** Google-Pagination-Stride: Seite n → `?start=` (n-1) * PAGE_STRIDE. */
export const PAGE_STRIDE = 10;
/**
 * Budget-Regel (webaio GOOGLE_PAGE_BUDGET_FLOOR_MS): nächste Seite nur
 * attempted, wenn Rest-Budget >= Floor — sonst Teilergebnis mit Note.
 */
export const PAGE_BUDGET_FLOOR_MS = 2_000;
/**
 * Extract-Cap pro Folge-Seite (webaio GOOGLE_PAGE_EXTRACT_BUDGET_MS):
 * eine sparse/langsame Seite 2+ soll die Suche nicht verbrennen.
 */
export const PAGE_EXTRACT_BUDGET_MS = 3_500;
/** Obergrenze von options.pages (1–3; 1 = Opt-in-Default, kein Lauf). */
export const PAGES_MAX = 3;

/**
 * options.pages clampen: 1–3 (floor); undefined/NaN/negative Werte → 1
 * (Opt-in-Default: ein Lauf, Rückwärtskompatibilität).
 */
export function clampPages(pages: number | undefined): number {
	if (pages === undefined || !Number.isFinite(pages)) return 1;
	return Math.min(Math.max(Math.floor(pages), 1), PAGES_MAX);
}

/** Diagnose-Eintrag einer (Folge-)Seite im Pagination-Lauf. */
export interface SerpPageRecord {
	/** 1-basierte Seiten-Nummer (2 = ?start=10, 3 = ?start=20). */
	page: number;
	/** `?start=`-Offset dieser Seite ((page-1) * PAGE_STRIDE). */
	start: number;
	/** Neu hinzugekommene (unique) Treffer nach URL-Dedupe. */
	added: number;
	/** Fehlergrund (Page-2+-Degrade: Nav-Fehler/Wall/leere Seite). */
	error?: string;
}

/** Minimale Phase-Tracker-Oberfläche (PhaseTracker aus phases.ts passt). */
export interface PaginationTracker {
	start(): void;
	end(name: string, capped?: boolean): void;
}

/** Input des Pagination-Loops (alles Injectierbare → Fake-testbar). */
export interface PaginationInput {
	/** Gewünschte Seiten (1–3; < 2 = kein Folge-Seiten-Lauf). */
	pages: number;
	/** numResults-Cap: bei >= unique Treffern wird nicht weitergepaggt. */
	numResults: number;
	/** Seite 1: volles ParsedSerp (Ergebnisse + Stats; nicht neu geladen). */
	page1: ParsedSerp;
	/** Rest-Budget der Hard-Deadline (Injected → Fake-Clock in Tests). */
	remainingMs: () => number;
	/** Eine Folge-Seite laden + extrahieren (echt: search.ts loadSerpPage). */
	loadPage: (start: number) => Promise<ParsedSerp>;
	/** Schritt melden (Tool-UI) — optional. */
	step?: (msg: string) => void;
	/** Phase-Timings (paginate-2/paginate-3) — optional. */
	tracker?: PaginationTracker;
	/** Deadline-Phasen-Notiz (cutPhase) — optional. */
	notePhase?: (name: string) => void;
}

/** Ergebnis des Pagination-Loops. */
export interface PaginationOutcome {
	/** Gemergte Roh-Treffer: Seite 1 + unique Treffer der Folge-Seiten. */
	results: ParsedSerp["results"];
	/** Über alle Seiten gemergte Diagnose-Zähler. */
	stats: ParseStats;
	/** Diagnose je GEFAHRENER Folge-Seite (Seite 1 ist implizit). */
	records: SerpPageRecord[];
	/** Status-Notes (Page-2+-Fehler/Budget-Skip; → classifyStatus). */
	notes: string[];
}

/** Page-2+-Degrade-Note: gemergte Ergebnisse bleiben, Seite fällt aus. */
export function paginationFailureNote(page: number, reason: string): string {
	return `pagination: Seite ${page} fehlgeschlagen (${reason})`;
}

/** Budget-Skip-Note: Restbudget unter dem Floor → Seite nur gemeldet. */
export function paginationBudgetNote(
	page: number,
	start: number,
	remainingMs: number,
): string {
	return (
		`pagination: Seite ${page} (start=${start}) übersprungen ` +
		`(Restbudget ${remainingMs} ms < ${PAGE_BUDGET_FLOOR_MS} ms)`
	);
}

/**
 * Pagination-Loop: Seite 1 liegt schon vor (page1); ab Seite 2 wird
 * pro Start-Offset versucht:
 *  1. Early-Stop: genug unique Treffer (< numResults verletzt) → Stopp
 *     (kein Fehler, keine Note).
 *  2. Budget-Regel: remainingMs() < PAGE_BUDGET_FLOOR_MS → Skip-Note, Stopp.
 *  3. loadPage(start): Erfolg → URL-Dedupe gegen das Seiten-1-Set (+
 *     bisherige Folge-Seiten), added-Zählung; Wurf → Degrade-Note, Stopp
 *     (keine weitere Seite nach einem Seiten-Fehler).
 * Phase-Timings heißen `paginate-2`/`paginate-3` (capped, wenn das
 * Budget am Phasen-Ende schon weg ist).
 */
export async function runPaginationPages(
	input: PaginationInput,
): Promise<PaginationOutcome> {
	const { page1 } = input;
	const merged: ParsedSerp["results"] = [...page1.results];
	/** Dedupe-Set: kanonische URLs aller bisher gehaltenen Treffer. */
	const seen = new Set<string>();
	for (const r of page1.results) {
		const key = canonicalUrl(r.url);
		if (key !== null) seen.add(key);
	}
	// Gemergte Stats: Summen über alle gefahrenen Seiten; canary drift,
	// wenn IRGENDEINE Seite driftet.
	let entries = page1.stats.entries;
	let dropped = page1.stats.dropped;
	let gotoPending = page1.stats.gotoPending;
	let canary: ParseStats["canary"] = page1.stats.canary;

	const records: SerpPageRecord[] = [];
	const notes: string[] = [];
	const pages = clampPages(input.pages);
	// Unique-Treffer-Zähler für den Early-Stop (Start: Seite 1).
	let kept = page1.results.length;

	for (
		let start = PAGE_STRIDE;
		start <= (pages - 1) * PAGE_STRIDE;
		start += PAGE_STRIDE
	) {
		const pageNo = start / PAGE_STRIDE + 1;
		const phase = `paginate-${pageNo}`;
		// Early-Stop: genug Treffer — weitere Seite kostet Budget ohne
		// Mehrwert (stiller Break, keine Note).
		if (kept >= input.numResults) break;
		// Budget-Regel (webaio): nächste Seite nur attempted, wenn das
		// Rest-Budget den Floor trägt — sonst Teilergebnis mit Note.
		const remaining = input.remainingMs();
		if (remaining < PAGE_BUDGET_FLOOR_MS) {
			notes.push(paginationBudgetNote(pageNo, start, remaining));
			break;
		}
		input.step?.(`Seite ${pageNo} laden (start=${start})…`);
		input.tracker?.start();
		try {
			const parsed = await input.loadPage(start);
			let added = 0;
			for (const r of parsed.results) {
				const key = canonicalUrl(r.url);
				if (key !== null) {
					// URL-Dedupe über Seiten: gleiche kanonische URL
					// (www-/Trailing-Slash-Varianten) zählt nur einmal.
					if (seen.has(key)) continue;
					seen.add(key);
				}
				// URL-lose Treffer (url: "") bleiben immer erhalten.
				merged.push(r);
				added++;
				kept++;
			}
			records.push({ page: pageNo, start, added });
			entries += parsed.stats.entries;
			dropped += parsed.stats.dropped;
			gotoPending += parsed.stats.gotoPending;
			if (parsed.stats.canary === "drift") canary = "drift";
		} catch (err) {
			// Page-2+-Degrade (webaio): gemergte Ergebnisse bleiben,
			// Fehler wird zur Status-Note — kein Wurf, keine weitere Seite.
			const reason = err instanceof Error ? err.message : String(err);
			records.push({ page: pageNo, start, added: 0, error: reason });
			notes.push(paginationFailureNote(pageNo, reason));
			input.tracker?.end(phase, true);
			input.notePhase?.(phase);
			break;
		}
		input.tracker?.end(phase, input.remainingMs() <= 0);
		input.notePhase?.(phase);
	}

	return {
		results: merged,
		stats: { entries, dropped, gotoPending, canary },
		records,
		notes,
	};
}