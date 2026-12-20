/**
 * DOM-Extraktion für die Bing-Suchergebnisseite.
 *
 * WICHTIG: Diese Datei ist bewusst „erasable TS" — Typen, Interfaces und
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
 *    keine Node-Imports; gleiches Muster wie src/ddgDom.ts).
 *  - Kernel-Rümpfe enthalten NUR Funktions-DEKLARATIONEN (keine
 *    Pfeilfunktionen): tsx ≥ 4.21 minifiziert Pfeilfunktionen zu
 *    `__name(sel => …, "q")`-AUSDRÜCKEN im Rumpf, und die scrubKernel-
 *    Regex erfasst verschachtelte Klammern nicht (A0-Befund §4,
 *    test-artifacts/probe-bing.md). Deklarations-Form `__name(q,"q");`
 *    wird dagegen sauber gscrubt.
 *
 * Konventions-Vertrag für DOM-Evaluate-Kernel-Dateien (parserDom.ts,
 * ddgDom.ts, bingDom.ts): erasable Syntax only, keine Module-Scope-
 * Konstanten in Kernel-Rümpfen, ein Kernel-Export pro Engine-Zweck,
 * Scrub-Helpers nur node-seitig — gemeinsamer Ort + Begründung:
 * src/domKernel.ts.
 *
 * ---------------------------------------------------------------------------
 * Live-Verifikation der Quelle (Dez 2026, Probe tools/probe-bing.ts):
 * ---------------------------------------------------------------------------
 * Gewählte Quelle: `https://www.bing.com/search?q=<query>&count=30&mkt=…`
 * — DOM-SERP mit 10× `li.b_algo`-Blöcken pro Seite. Der `count=`-Param ist
 * KEIN Seitenlängen-Steuerung (stets 10 Treffer), sondern der
 * deterministische Cloudflare-Turnstile-Bypass (A0-Befund §5.2/§7) —
 * Navigationsteil, nicht Kernel-Thema, hier nur der Vollständigkeit halber.
 *
 * Markup-Befund (live, Query „titanic cast", mkt=de-DE, 10 Treffer —
 * test-artifacts/probe-bing.md):
 *  - Trefferblock: <li class="b_algo" data-id="" iid="…" data-bm="…">.
 *  - Titel + Link: <h2><a href="…">…<strong>Markierung</strong>…</a></h2>
 *    (textContent lässt <strong> als reinen Text durchfließen).
 *  - Snippet: <div class="b_caption"><p class="b_lineclamp2">…</p></div>
 *    (kann ein `a.b_algoReadMore`-„Mehr lesen"-Anhängsel enthalten —
 *    textContent hängt dessen Text ohnehin sanft an, bleibt stehen).
 *  - Anzeige-URL: <cite> (bereinigte Pfad-Anzeige, z. B. „https://www.imdb.com
 *    › title › fullcredits") — NUR Anzeige, nicht die Ziel-URL.
 *  - Treffer-URLs sind Redirect-Wrapper (A0-Befund §2): JEGLICHER h2>a-href
 *    zeigt auf `https://www.bing.com/ck/a?!&&p=…&u=a1<base64url>&ntb=1` —
 *    die echte Ziel-URL steckt im Base64url-Decode des Werts nach `u=a1`.
 *    Der Plan (A2) ging zunächst von Direkt-URLs aus; der Probe-Befund
 *    widerlegt das → der Kernel dekodiert ck/a wie DDG dessen uddg-Parameter,
 *    akzeptiert sonst direkte externe URLs (defensiv, falls Bing je
 *    ungeredirectet liefert).
 *  - Ad-Marker (A0-Befund §3, DEFENSIV): in allen 5 beobachteten SERPs
 *    (inkl. 5 kommerzieller DE-Queries) lieferte Bing rein organisch aus —
 *    data-isalc/.b_adline/.c_sns/data-pup/li.b_ad traten 0× auf. Die
 *    Aussortierregel bleibt mitgeführt (Bing schaltet Ads je Query/Region
 *    ein); der Fixture-Test nutzt nachgebautes Ad-Markup.
 *  - Canary (A0-Befund §4): `li.b_algo`-Anzahl > 0 → "ok"; beim
 *    Turnstile-Wall („Noch ein letzter Schritt") bzw. Layout-Drift → "drift".
 *
 * Extraktions-Strategie (ein Kernel, `extractBingSerp` — Spiegel von
 * extractDdgSerp):
 *  - alle li.b_algo-Blöcke einsammeln (Canary-Anker: mind. einer?),
 *  - Ad-Blöcke (data-isalc/.b_adline/.c_sns/data-pup/b_ad/Badge-Text)
 *    AUSSORTIEREN + im Zähler mitzählen,
 *  - h2 > a → ck/a-Redirect: `u=a1`-Segment Base64url-dekodieren (sonst
 *    direkte externe URLs akzeptieren; Bing-interne Links ohne Decode
 *    verwerfen),
 *  - Titel = Text von h2 > a, Snippet = Text von .b_caption p,
 *  - URL-Dedupe, Diagnose-Zähler (entries/dropped/ads/canary).
 */

// ---------------------------------------------------------------------------
// Schmale strukturelle DOM-Form (läuft im Browser, wird aber node-seitig
// von tsc geprüft — daher eigene Minimalform statt lib.dom/@types/node;
// Spiegel src/ddgDom.ts).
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
 */
declare const document: {
	querySelectorAll(selector: string): ElementLike[];
};

/**
 * Browser-Global des Kernels (atob/TextDecoder): nur IM Browser aufgerufen
 * (page.evaluate-Kontext), strukturelles Deklarieren wie document.
 */
declare const atob: (binary: string) => string;
declare const TextDecoder: {
	new (): { decode(bytes: Uint8Array): string };
};

// ---------------------------------------------------------------------------
// Ergebnis-Typen (Spiegel der kanonischen Typen in src/types.ts; bingDom.ts
// bleibt serialisierungsfest OHNE Imports — wie ddgDom.ts werden die Typen
// hier lokal definiert; src/bing.ts (A3) typisiert gegen types.ts,
// strukturell deckungsgleich).
// ---------------------------------------------------------------------------

/** Ein roher Bing-Suchtreffer, wie aus dem DOM extrahiert. */
interface RawBingResult {
	title: string;
	url: string;
	snippet: string;
}

/**
 * Diagnose-Zähler der Bing-DOM-Extraktion (Grundlage für Graceful Degrade
 * und die Engine-Sektion):
 */
interface BingParseStats {
	/** `li.b_algo`-Blöcke im DOM (vor Ad-/URL-Verwerfung). */
	entries: number;
	/** Einträge ohne auflösbare Ziel-URL (verworfen). */
	dropped: number;
	/** Als Werbung erkannte und aussortierte Blöcke. */
	ads: number;
	/** "ok" = li.b_algo-Anker da; "drift" = Bing hat das Layout geändert
	 * (oder den Turnstile-Wall ausgeliefert — beide Fälle: Parser-Selectoren
	 * bzw. Quelle prüfen). */
	canary: "ok" | "drift";
}

/** Roh-Ergebnis der Bing-DOM-Extraktion: Treffer + Diagnose-Zähler. */
interface RawBingParseResult {
	results: RawBingResult[];
	stats: BingParseStats;
}

/**
 * Extrahiert Suchtreffer aus dem Bing-SERP-DOM (li.b_algo-Blöcke).
 * Bewusst SYNCHRON (wie extractDdgSerp): Reiner DOM-Lesepfad ohne eigene
 * Asynchronität — der page.evaluate-Contract bleibt Promise-förmig.
 */
function extractBingSerpImpl(): RawBingParseResult {
	/** Kollider-freie Text-Glättung (INNERHALB der Funktion: page.evaluate
	 * serialisiert nur diese Funktion, keine Module-Scope-Helpers). */
	function normText(text: string | null | undefined): string {
		return (text || "").replace(/\s+/g, " ").trim();
	}

	/**
	 * Base64url-Decode einer ck/a-`u=a1`-Payload-Ziel-URL (A0-Befund §2):
	 *  - Base64url → Base64 (Zeichensatz + Padding),
	 *  - atob → Byte-String, TextDecoder → UTF-8-Klartext,
	 *  - Validierung: http(s)-Schema, nicht Bing-intern, sonst null.
	 * Nur Funktions-Deklarationen (tsx-__name-Falle, Modul-Doc oben).
	 */
	function decodeCkPayload(payload: string): string | null {
		if (!payload) return null;
		let b64 = payload.replace(/-/g, "+").replace(/_/g, "/");
		while (b64.length % 4 !== 0) b64 += "=";
		let target: string;
		try {
			const bin = atob(b64);
			const bytes = new Uint8Array(bin.length);
			for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
			target = new TextDecoder().decode(bytes);
		} catch {
			return null; // ungültiges Base64 → wie nicht auflösbar behandeln
		}
		let url: URL;
		try {
			url = new URL(target);
		} catch {
			return null;
		}
		if (!/^https?:/i.test(url.href)) return null;
		if (/(^|\.)bing\.com$/i.test(url.hostname)) return null;
		return url.toString();
	}

	/**
	 * Echte Ziel-URL aus einem Treffer-Href (Spiegel von resolveTargetUrl
	 * in ddgDom.ts, aber Base64url statt uddg):
	 *  - Bing-Redirect `www.bing.com/ck/a?…&u=a1<base64url>&ntb=1` →
	 *    `u`-Parameter ab „a1" Base64url-dekodieren,
	 *  - direktes externes href (falls Bing je ungeredirectet liefert) →
	 *    zurückgeben,
	 *  - alles andere (Bing-intern ohne decodefähiges u, leeres href) → null.
	 */
	function resolveTargetUrl(rawHref: string | null): string | null {
		const raw = rawHref || "";
		if (!raw) return null;
		let url: URL;
		try {
			url = new URL(raw, "https://www.bing.com/");
		} catch {
			return null;
		}
		if (/(^|\.)bing\.com$/i.test(url.hostname)) {
			// Redirect-Pfad: u-Parameter beginnt mit "a1" + Base64url-Payload.
			const param = url.searchParams.get("u") || "";
			if (!param.startsWith("a1")) return null;
			return decodeCkPayload(param.slice(2));
		}
		if (!/^https?:/i.test(url.href)) return null;
		return url.toString();
	}

	/**
	 * Ad-Warenerkennung (A0-Befund §3, defensive Regel — in der beobachteten
	 * Session lief Bing nie Ads aus): `data-isalc`-/`data-pup`-Attribut ODER
	 * Ad-Badge-Element (`.b_adline`/`.c_sns`/`li.b_ad`) ODER Ad-Schriftzug
	 * („Ad"/„Anzeige"/„Sponsored"/„Gesponsert") in den ersten 200 Zeichen.
	 */
	function isAdBlock(block: ElementLike): boolean {
		if (block.getAttribute("data-isalc") !== null) return true;
		if (block.getAttribute("data-pup") !== null) return true;
		const badge = block.querySelector(
			".b_adline, .c_sns, .b_ad, [data-isalc], [data-pup]",
		);
		if (badge) return true;
		const head = normText(block.textContent).slice(0, 200);
		return /(^|\s)(Ad|Anzeige|Sponsored|Gesponsert)(\s|$)/.test(head);
	}

	const blocks = document.querySelectorAll("li.b_algo");
	const stats: BingParseStats = {
		entries: blocks.length,
		dropped: 0,
		ads: 0,
		// Canary: Kommen .b_algo-Blöcke überhaupt vor? Fehlen alle (leeres
		// HTML, Turnstile-Wall, Layout-Drift) → "drift".
		canary: blocks.length > 0 ? "ok" : "drift",
	};

	const results: RawBingResult[] = [];
	const seenUrls = new Set<string>();
	for (const block of blocks) {
		const anchor = block.querySelector("h2 a");
		if (!anchor) continue; // Block ohne Treffer-Anker (sonstige Struktur)
		// Ads FIRST aussortieren (Ad-Blocks haben oft keinen decodefähigen
		// ck/a-Href — sonst zählten sie fälschlich als dropped).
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
		const snippetEl = block.querySelector(".b_caption p");
		results.push({
			title,
			url,
			snippet: normText(snippetEl ? snippetEl.textContent : ""),
		});
	}
	return { results, stats };
}

// ---------------------------------------------------------------------------
// Export: gescrubter, typisierter Kernel (Muster aus src/ddgDom.ts) —
// tsx-__name-Scrub + new-Function-Rebuild, damit der Export direkt an
// page.evaluate() gehen kann (selfenthaltender Browser-Quelltext).
// ---------------------------------------------------------------------------

// Node-seitiger Import (top-level, nie im Kernel-Rumpf): gemeinsamer
// __name-Scrub, SSOT src/domKernel.ts.
import { scrubKernel } from "./domKernel.js";
import type { BingParseResult } from "./types.js";

/**
 * Bing-SERP-Extraktions-Kernel: { results, stats } aus einem
 * page.evaluate-Rundlauf (src/bing.ts, A3). Eager gebaut + bereinigt
 * (siehe Modul-Doc: __name-Falle, scrubKernel aus domKernel.ts).
 */
export const extractBingSerp: () => Promise<BingParseResult> =
	scrubKernel<() => Promise<BingParseResult>>(extractBingSerpImpl.toString());