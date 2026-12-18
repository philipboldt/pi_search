/**
 * DOM-Extraktion für die DuckDuckGo-Suchergebnisseite.
 *
 * WICHTIG: Diese Datei ist bewusst „erasable TS“ — Typen, Interfaces und
 * Annotationen werden von tsx/esbuild nur weggestrippt (tsconfig:
 * `erasableSyntaxOnly`), die Laufzeitstruktur bleibt identisch zu Plain JS.
 * Nur so serialisiert sich der Kernel für `page.evaluate()` sauber in den
 * Browser. page.evaluate nimmt `fn.toString()` wörtlich und überträgt NUR
 * die übergebene Funktion — Module-Scope-Werte überleben die
 * Serialisierung nicht. Deshalb:
 *  - keine Imports in KERNEL-RÜMPFEN (und damit auch keine Module-Scope-
 *    Referenzen aus dem Kernel); der einzige Import unten (scrubKernel)
 *    ist ein node-seitiger Top-Level-Aufruf beim Modul-Ladezeitpunkt und
 *    überlebt die Serialisierung, weil page.evaluate nur den
 *    Funktionsquelltext überträgt (Datenfluss-Doku: src/domKernel.ts).
 *  - DOM-Zugriffe strukturell typisiert (ElementLike unten — kein lib.dom,
 *    keine Node-Imports; gleiches Muster wie src/parserDom.ts).
 *
 * Konventions-Vertrag für DOM-Evaluate-Kernel-Dateien (parserDom.ts +
 * ddgDom.ts): erasable Syntax only, keine Module-Scope-Konstanten in
 * Kernel-Rümpfen, ein Kernel-Export pro Engine-Zweck, Scrub-Helpers nur
 * node-seitig — gemeinsamer Ort + Begründung: src/domKernel.ts.
 *
 * ⚠ Transpiler-Warnung (geerbt aus R4, siehe parserDom.ts): tsx ≥ 4.21
 * minified seine Transform-Ausgabe (keepNames: true) und schiebt bei
 * TS-Dateien `__name(...)`-Helper-Aufrufe IN die Funktionsrümpfe.
 * page.evaluate serialisiert den Quelltext 1:1 in den Browser, wo
 * `__name` nicht existiert. Abhilfe: am Datei-Ende wird der Kernel über
 * scrubKernel() (geteilter Helper aus src/domKernel.ts) gescrubt und per
 * new Function wieder aufgebaut — der EXPORT ist deshalb ein eager
 * gebauter, bereinigter Kernel, nicht die Rohfunktion.
 *
 * ---------------------------------------------------------------------------
 * Live-Verifikation der Quelle (Dez 2026, curl + Playwright):
 * ---------------------------------------------------------------------------
 * Gewählte Quelle: `https://html.duckduckgo.com/html/?q=<query>` —
 * servergerendertes, schlichtes HTML, keine JS-Pflicht, HTTP 200 mit
 * vollständigen `.result`-Blöcken. (`lite.duckduckgo.com/lite/` liefert
 * nur eine JS-challenge-artige Hülle bzw. ein einfacheres Markup und ist
 * damit der schlechtere Primärpfad; der html-Endpoint ist der Verlässliche.)
 * Anomalie-Fund bei der Verifikation: der Endpoint drosselt IP-adressiert
 * — nach ~2-3 Requests in kurzer Folge kommt ein HTTP 202 mit
 * „anomaly.js"-Challenge-Seite statt SERP. Ein echter Chrome (unser
 * Broker-Profil mit Stealth-Init-Script) wird diese Drossel deutlich
 * seltener treffen; der Canary („drift" bei 0 `.result`-Blöcken) meldet
 * sie ohnehin als Teilergebnis statt als Wurf.
 *
 * Markup-Befund (live, Query „titanic cast", 10 Treffer):
 *  - Trefferblock: <div class="result results_links results_links_deep
 *    web-result "> (Ad-Blöcke zusätzlich mit `result--ad`).
 *  - Titel + Link: <h2 class="result__title"><a class="result__a"
 *    href="//duckduckgo.com/l/?uddg=<urlencoded>&rut=<hash>">Titel</a></h2>
 *  - Snippet: <a class="result__snippet" href="…">…<b>Markierung</b>…</a>
 *  - Brotkrumen-URL: a.result__url (lesbar, aber schon im uddg-Href
 *    enthalten — wird nicht gebraucht).
 *  - Redirect-Format: JEGLICHER Treffer-Link (result__a, result__url,
 *    result__snippet, Icon) zeigt auf `//duckduckgo.com/l/?uddg=<enc>&rut=…`
 *    — der echte Ziel-URL steckt im URL-dekodierten `uddg`-Parameter
 *    (searchParams.get("uddg") dekodiert percent-encoding automatisch).
 *  - Ad-Marker: Klasse `result--ad` am Block plus Badge-Element
 *    (`result__badge` / Badge-Text „Ad"/„Anzeige"/„Sponsored"). In der
 *    Verifikation zeigten die Test-Queries keine Ads (Anzeigen schaltet
 *    DDG je nach Query/Region ein) — die Erkennung deckt beide Marker
 *    ab; der Fixture-Test nutzt ein nachgebauten Ad-Block-Markup.
 *
 * Extraktions-Strategie (ein Kernel, `extractDdgSerp`):
 *  - alle div.result-Blöcke einsammeln (Canary-Anker: mind. einer?),
 *  - Ad-Blöcke (result--ad / Badge) AUSSORTIEREN + im Zähler mitzählen,
 *  - a.result__a[href] → uddg-Redirect dekodieren (sonst direkte externe
 *    URLs akzeptieren; DDG-interne Links ohne uddg verwerfen),
 *  - Titel = Text von a.result__a, Snippet = Text von .result__snippet,
 *  - URL-Dedupe, Diagnose-Zähler (entries/dropped/ads/canary).
 */

// ---------------------------------------------------------------------------
// Schmale strukturelle DOM-Form (läuft im Browser, wird aber node-seitig
// von tsc geprüft — daher eigene Minimalform statt lib.dom/@types/node).
// ---------------------------------------------------------------------------

/** DOM-Element (strukturelle Minimalform; nur was der Kernel nutzt). */
interface ElementLike {
	querySelector(selector: string): ElementLike | null;
	querySelectorAll(selector: string): ElementLike[];
	getAttribute(name: string): string | null;
	textContent: string | null;
}

/**
 * Browser-Global des Kernels (document): strukturelles Deklarieren
 * (tsconfig hat kein lib.dom; zur Laufzeit stellt sie der Browser).
 * `location.href` wird NICHT mehr gebraucht (uddg-Hrefs sind immer
 * protokoll-relativ //duckduckgo.com/… und fallen so per Hostname-Muster
 * auf — der file://-Fixture-Pfad braucht keine location-Basis).
 */
declare const document: {
	querySelectorAll(selector: string): ElementLike[];
};

// ---------------------------------------------------------------------------
// Ergebnis-Typen (Spiegel der kanonischen Typen in src/types.ts; ddgDom.ts
// bleibt serialisierungsfest OHNE Imports — wie parserDom.ts werden die
// Typen hier lokal definiert; src/duckduckgo.ts typisiert gegen types.ts,
// strukturell deckungsgleich).
// ---------------------------------------------------------------------------

/** Ein roher DDG-Suchtreffer, wie aus dem DOM extrahiert. */
interface RawDdgResult {
	title: string;
	url: string;
	snippet: string;
}

/**
 * Diagnose-Zähler der DDG-DOM-Extraktion (Grundlage für Graceful Degrade
 * und D2's Engine-Sektion):
 */
interface DdgParseStats {
	/** `.result`-Blöcke im DOM (vor Ad-/URL-Verwerfung). */
	entries: number;
	/** Einträge ohne auflösbare Ziel-URL (verworfen). */
	dropped: number;
	/** Als Werbung erkannte und aussortierte Blöcke. */
	ads: number;
	/** "ok" = .result-Anker da; "drift" = DDG hat das Layout geändert (oder
	 * die Anomaly-Challenge ausgeliefert — beide Fälle: Parser-Selectoren
	 * bzw. Quelle prüfen). */
	canary: "ok" | "drift";
}

/** Roh-Ergebnis der DDG-DOM-Extraktion: Treffer + Diagnose-Zähler. */
interface RawDdgParseResult {
	results: RawDdgResult[];
	stats: DdgParseStats;
}

/**
 * Extrahiert Suchtreffer aus dem DDG-SERP-DOM (div.result-Blöcke).
 * Bewusst SYNCHRON (wie extractResultsFromDom): Reiner DOM-Lesepfad ohne
 * eigene Asynchronität — der page.evaluate-Contract bleibt Promise-förmig.
 */
function extractDdgSerpImpl(): RawDdgParseResult {
	/** Kollider-freie Text-Glättung (INNERHALB der Funktion: page.evaluate
	 * serialisiert nur diese Funktion, keine Module-Scope-Helpers). */
	function normText(text: string | null | undefined): string {
		return (text || "").replace(/\s+/g, " ").trim();
	}

	/**
	 * Echte Ziel-URL aus einem Treffer-Href:
	 *  - DDG-Redirect `//duckduckgo.com/l/?uddg=<enc>&rut=…` → uddg
	 *    dekodieren (searchParams.get() übernimmt das Percent-Decoding),
	 *  - direktes externes href (falls DDG je ungeredirectet liefert) →
	 *    zurückgeben,
	 *  - alles andere (DDG-intern ohne uddg, leeres href) → null.
	 */
	function resolveTargetUrl(rawHref: string | null): string | null {
		const raw = rawHref || "";
		if (!raw) return null;
		let url: URL;
		try {
			url = new URL(raw, "https://duckduckgo.com/");
		} catch {
			return null;
		}
		const isDdgHost = /(^|\.)duckduckgo\.com$/i.test(url.hostname);
		if (isDdgHost) {
			// Redirect-Pfad: uddg-Parameter ist die (encodete) Ziel-URL.
			const target = url.searchParams.get("uddg");
			if (!target || !/^https?:\/\//i.test(target)) return null;
			try {
				url = new URL(target);
			} catch {
				return null;
			}
			if (!/^https?:/i.test(url.href)) return null;
			if (/(^|\.)duckduckgo\.com$/i.test(url.hostname)) return null;
			return url.toString();
		}
		if (!/^https?:/i.test(url.href)) return null;
		return url.toString();
	}

	/**
	 * Ad-Warenerkennung: `result--ad`-Klasse am Block ODER Badge-Element
	 * mit Ad-Schriftzug („Ad"/„Anzeige"/„Sponsored"). Beides sind die von
	 * DDG eingesetzten Marker (result__badge / Badge-Text).
	 */
	function isAdBlock(block: ElementLike): boolean {
		const cls = block.getAttribute("class") || "";
		if (/(^|\s)result--ad(\s|$)/.test(cls)) return true;
		const badge = block.querySelector(".result__badge, [class*='badge']");
		if (badge && /^(ad|anzeige|sponsored)$/i.test(normText(badge.textContent))) return true;
		return false;
	}

	const blocks = document.querySelectorAll("div.result");
	const stats: DdgParseStats = {
		entries: blocks.length,
		dropped: 0,
		ads: 0,
		// Canary: Kommen .result-Blöcke überhaupt vor? Fehlen alle (leeres
		// HTML, Anomaly-Challenge, Layout-Drift) → "drift".
		canary: blocks.length > 0 ? "ok" : "drift",
	};

	const results: RawDdgResult[] = [];
	const seenUrls = new Set<string>();
	for (const block of blocks) {
		const anchor = block.querySelector("a.result__a");
		if (!anchor) continue; // Block ohne Treffer-Anker (sonstige Struktur)
		// Ads FIRST aussortieren (Ad-Blocks haben oft keinen auflösbaren
		// uddg-Href — sonst zählten sie fälschlich als dropped).
		if (isAdBlock(block)) {
			stats.ads++;
			continue;
		}
		const url = resolveTargetUrl(anchor.getAttribute("href"));
		if (!url) {
			stats.dropped++;
			continue;
		}
		if (seenUrls.has(url)) continue;
		seenUrls.add(url);
		const title = normText(anchor.textContent);
		if (!title || title.length < 2) continue;
		const snippetEl = block.querySelector("a.result__snippet, .result__snippet");
		results.push({
			title,
			url,
			snippet: normText(snippetEl ? snippetEl.textContent : ""),
		});
	}
	return { results, stats };
}

// ---------------------------------------------------------------------------
// Export: gescrubter, typisierter Kernel (Muster aus src/parser.ts) —
// tsx-__name-Scrub + new-Function-Rebuild, damit der Export direkt an
// page.evaluate() gehen kann (selfenthaltender Browser-Quelltext).
// ---------------------------------------------------------------------------

// Node-seitiger Import (top-level, nie im Kernel-Rumpf): gemeinsamer
// __name-Scrub, SSOT src/domKernel.ts.
import { scrubKernel } from "./domKernel.js";
import type { DdgParseResult } from "./types.js";

/**
 * DDG-SERP-Extraktions-Kernel: { results, stats } aus einem
 * page.evaluate-Rundlauf (src/duckduckgo.ts). Eager gebaut + bereinigt
 * (siehe Modul-Doc: __name-Falle, scrubKernel aus domKernel.ts).
 */
export const extractDdgSerp: () => Promise<DdgParseResult> =
	scrubKernel<() => Promise<DdgParseResult>>(extractDdgSerpImpl.toString());