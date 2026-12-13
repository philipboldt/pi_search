/**
 * DOM-Extraktion für die Google-Suchergebnisseite.
 *
 * WICHTIG: Diese Datei ist bewusst reines JavaScript ohne TS-Transformationen,
 * damit die Funktionen von `page.evaluate()` sauber serialisiert werden können
 * (Ts-Transpiler wie tsx/esbuild fügen sonst Helper wie __name ein, die im
 * Browser-Kontext nicht existieren). Die Funktionen sind komplett
 * selbstenthaltend – keine externen Referenzen.
 *
 * Zwei Layout-Pässe:
 *  Pass 1 (aktuelles SERP, seit ~2024): jede organische Ergebnis-URL steckt in
 *    einem <div class="yuRUbf"> mit <a jsname="UWckNb"> (Verschleierung:
 *    href="/goto?url=CAES…" oder /url?q=<Klartext>) plus <cite>-Brotkrume;
 *    der Snippet steht in einer Schwesterzelle mit class "VwiC3b".
 *    Sitelinks/„Weitere Ergebnisse"-Blöcke haben KEIN yuRUbf -> fallen raus.
 *  Pass 2 (Fallback, ältere/besondere Layouts): globale Anker-Scan nach h3.
 *
 * URL-Auflösung (Priorität):
 *  1. direktes externes href
 *  2. google.com/url?q=<echte-url> (Klartext-Redirect)
 *  3. /goto?url=<CAES-Blob> -> wird NICHT mehr im Page-Kontext gefetcht
 *     (der Redirect endet cross-origin ohne CORS -> "Failed to fetch";
 *     ohne Cookies kommt ein Interstitial statt 302). Stattdessen liefert
 *     der Parser gotoHref zurück; src/resolveGoto.ts löst node-seitig
 *     mit den Session-Cookies des Chrome-Profils auf.
 *  4. <cite>-Brotkrumen: "https://x.de › a › b" -> https://x.de/a/b
 *     (abgeschnittene/mittlere "…"-Segmente fallen auf die Domain zurück)
 *
 * Extraktions-Kernels (drei, alle selbstenthaltend):
 *  - extractResultsFromDom():   nur SERP-Treffer + Diagnose-Zähler
 *  - extractAiOverviewFromDom(): nur die KI-Zusammenfassung
 *  - extractSerpFromDom():      Kombi (L5) — BEIDES in einem einzigen
 *    page.evaluate-Rundlauf; wird aus den Kernel-QuellTexten verkettet
 *    (siehe Kopf-Kommentar unten).
 */

/**
 * Extrahiert Suchtreffer (Link + Titel + Snippet) aus dem SERP-DOM.
 * @returns {Promise<{results: Array<{title: string, url: string, snippet: string, resolvedVia: string, gotoHref?: string}>, stats: {entries: number, dropped: number, gotoPending: number, canary: string}}>}
 *   stats: Diagnose-Zähler — entries (gesammelte Einträge), dropped (ohne
 *   auflösbare URL verworfen), gotoPending (/goto-Kandidaten, werden
 *   node-seitig aufgelöst), canary (Selector-Drift-Screening).
 */
export async function extractResultsFromDom() {
	/** Kollider-freie Text-Glättung (muss INNERHALB der Funktion liegen:
	 * page.evaluate serialisiert nur diese Funktion, keine Module-Scope-Helpers). */
	function normText(text) {
		return (text || "").replace(/\s+/g, " ").trim();
	}

	/** Titel aus <h3> oder ARIA-Heading (role=heading). */
	function findTitle(anchor) {
		const h3 = anchor.querySelector("h3, [role='heading']");
		return h3 ? normText(h3.textContent) : "";
	}

	/**
	 * Echte Ziel-URL aus dem href (ohne /goto-Blobs):
	 *  - direktes href (externe URL)  -> zurückgeben
	 *  - google.com/url?q=<Klartext>  -> q-Parameter auflösen
	 *  - /goto-Blobs (CAES…) oder intern -> null (wird per fetch aufgelöst)
	 */
	function resolveDirectUrl(anchor) {
		const raw = anchor.getAttribute("href") || "";
		if (!raw) return null;
		let url;
		try {
			url = new URL(raw, location.href);
		} catch {
			return null;
		}
		if (/google\./i.test(url.hostname)) {
			// Nur Klartext-Redirects (/url?q=https://…) auflösen;
			// /goto-Blobs (CAES…) sind verschlüsselt -> fetch-Pass unten.
			const target = url.searchParams.get("q") || url.searchParams.get("url");
			if (!target || !/^https?:\/\//i.test(target)) return null;
			try {
				url = new URL(target);
			} catch {
				return null;
			}
		}
		if (!/^https?:/i.test(url.href)) return null;
		// Google-interne Links (SERP-Navigation, Login, /search?q=…) raus.
		if (/google\./i.test(url.hostname)) return null;
		if (/\/search\/?$/.test(url.pathname)) return null;
		return url.toString();
	}

	/** href ist ein verschlüsselter /goto-Redirect (CAES-Blob)? */
	function isGotoHref(anchor) {
		const raw = anchor.getAttribute("href") || "";
		if (!raw) return false;
		try {
			const pathname = new URL(raw, location.href).pathname;
			// endsWith statt ===: auf file://-Seiten (Tests) liefert
			// new URL("/goto?…", "file:///C:/…") den Pfad "/C:/goto".
			return /\/goto$/.test(pathname);
		} catch {
			return /^\/goto\?/i.test(raw);
		}
	}

	/**
	 * <cite>-Brotkrume -> URL: "https://x.de › a › b" -> https://x.de/a/b.
	 * Abgeschnittene End-Segmente ("…", "...") fallen weg; ein "…"/"..."
	 * MITTE der Krumme (Mittelweg unklar) -> nur die Domain zurück.
	 */
	function citeToUrl(anchor) {
		const cite = anchor.querySelector("cite");
		const text = normText(cite ? cite.textContent : "");
		if (!/^https?:\/\//i.test(text)) return null; // z. B. "vor 10 Monaten"
		const parts = text.split(/\s*›\s*/).map((s) => s.trim()).filter(Boolean);
		if (!parts.length) return null;
		// Abgeschnittene End-Segmente ("playw...", "…") verwerfen.
		while (parts.length > 1 && /(…|\.\.\.?)$/.test(parts[parts.length - 1])) parts.pop();
		// Mittel-"…" (z. B. "scrapfly.io › … › blocking"): Pfad unvollständig
		// -> nur die Domain behalten.
		for (let i = 1; i < parts.length; i++) {
			if (/^(\.\.\.?)$|^…$/.test(parts[i])) {
				try {
					return new URL(parts[0]).origin;
				} catch {
					return null;
				}
			}
		}
		const joined = parts.join("/");
		try {
			const url = new URL(joined);
			if (/google\./i.test(url.hostname)) return null;
			return url.toString();
		} catch {
			return null;
		}
	}

	/** Snippet aus der VwiC3b-Schwesterzelle; Fallback: Text-Heuristik. */
	function findSnippet(anchor, title) {
		// 1) Dediziertes Snippet-Element im Ergebnis-Block. .VwiC3b ist die
		//    klassische, jahrelang stabile Klasse; div.s/div.ITZIwc/span.aCOpRe
		//    sind Fallback-Kandidaten (crawl4ai-Fallback-Liste) für A/B-Layouts.
		const root = anchor.closest("[data-hveid]") || anchor.parentElement;
		if (root) {
			const el = root.querySelector(
				".VwiC3b, div[data-sncf] .VwiC3b, div.s, div.ITZIwc, span.aCOpRe",
			);
			if (el) {
				const text = normText(el.textContent);
				if (text.length > 30) return text.slice(0, 400);
			}
		}
		// 2) Heuristik: Text des umgebenden Containers ohne Titel, cite,
		//    Übersetzungs-Link, Site-Name und Meta-Zeile ("· vor 8 Monaten").
		const cite = anchor.querySelector("cite");
		const citeText = normText(cite ? cite.textContent : "");
		let node = anchor.parentElement;
		for (let depth = 0; depth < 6 && node; depth++, node = node.parentElement) {
			let text = normText(node.textContent);
			if (citeText.length > 4) text = text.split(citeText).join(" ");
			text = text.split(title).join(" ");
			text = text
				.split("Diese Seite übersetzen").join(" ")
				.split("Translate this page").join(" ")
				.replace(/\s+·\s+(vor\s+\S+|\d+\s+Kommentare|„Gefällt mir“).*$/i, "")
				.replace(/\s+/g, " ")
				.trim();
			if (text.length <= 40) continue;
			return text.slice(0, 400);
		}
		return "";
	}

	/** Ein Sammel-Eintrag vor der finalen URL-Auflösung. */
	// entries: { anchor, title, url: string|null, via, needsGoto: boolean }
	const entries = [];
	const seenTitles = new Set();

	function pushEntry(anchor, title) {
		if (!title || title.length < 2) return;
		if (seenTitles.has(title)) return;
		seenTitles.add(title);
		const raw = anchor.getAttribute("href") || "";
		const direct = resolveDirectUrl(anchor);
		const needsGoto = isGotoHref(anchor);
		const cite = citeToUrl(anchor);
		entries.push({
			anchor,
			title,
			// goto-Einträge bekommen vorsorglich die cite-Brotkrume; sie wird
			// beim Fetch-Pass durch die echte Redirect-Ziel-URL ersetzt.
			url: direct || cite,
			// finaler Auflösungs-Pfad: direct/url-q steht fest; goto-Einträge
			// tragen vorsorglich "cite" (Brotkrume als Fallback) oder "goto"
			// (nichts); gotoHref entscheidet node-seitig (resolveGoto.ts).
			via: direct
				? /^https?:\/\//i.test(raw)
					? "direct"
					: "url-q"
				: needsGoto
					? cite
						? "cite"
						: "goto"
				: "cite",
			needsGoto,
		});
	}

	// ---- Pass 1: aktuelles SERP-Layout (div.yuRUbf je Ergebnis) ----
	const blocks = document.querySelectorAll("div.yuRUbf");
	for (const block of blocks) {
		const anchor =
			block.querySelector('a[jsname="UWckNb"]') || block.querySelector("a[href]");
		if (!anchor) continue;
		pushEntry(anchor, findTitle(anchor));
	}

	// ---- Pass 2 (Fallback): Anker-Scan, falls kein yuRUbf-Block ----
	if (entries.length === 0) {
		const anchors = Array.from(document.querySelectorAll("a[href]"));
		for (const a of anchors) {
			pushEntry(a, findTitle(a));
		}
	}

	// ---- Diagnose + finale Liste ----
	// /goto-Auflösung happens NICHT mehr hier im Page-Kontext (CORS-Tod,
	// siehe Kopf-Kommentar): gotoHref wandert zurück nach Node,
	// src/resolveGoto.ts löst mit den Session-Cookies des Profils auf.
	const stats = {
		entries: entries.length,
		dropped: 0,
		gotoPending: entries.filter((e) => e.needsGoto).length,
		// Canary: Sind die strukturellen Anker (yuRUbf/UWckNb) überhaupt noch da?
		// Fehlen beide -> Selector-Drift (Pass 2 lief nur über den Anker-Scan).
		canary:
			document.querySelectorAll("div.yuRUbf").length > 0 ||
			document.querySelectorAll('a[jsname="UWckNb"]').length > 0
				? "ok"
				: "drift",
	};

	const results = [];
	const seenUrls = new Set();
	for (const e of entries) {
		if (!e.url || seenUrls.has(e.url)) {
			if (!e.url) stats.dropped++; // ohne URL unvermeidbar verworfen
			continue;
		}
		seenUrls.add(e.url);
		results.push({
			title: e.title,
			url: e.url,
			snippet: findSnippet(e.anchor, e.title),
			resolvedVia: e.via,
			gotoHref: e.needsGoto ? e.anchor.href : undefined,
		});
	}
	return { results, stats };
}

/**
 * Extrahiert die Google-KI-Zusammenfassung (AI Overview / KI-Modus-Antwort).
 * Sucht das Label im DOM und wandert bis zu einem Container mit
 * substantiellem Text hoch. Der Container-Text wird über Text-Nodes
 * gesammelt, die in script/style/noscript/template liegen werden
 * übersprungen (sonst landet Inline-JS im Snippet).
 * @returns {string | null}
 */
export function extractAiOverviewFromDom() {
	const LABELS = [
		"Antwort des KI-Modus",
		"Übersicht mit KI",
		"AI Overview",
		"KI-Übersicht",
		"AI-Übersicht",
		"KI-Zusammenfassung",
	];

	/** Liegt der Node in script/style/noscript/template? */
	function inHiddenSubtree(node) {
		return !!node.parentElement && !!node.parentElement.closest("script,style,noscript,template");
	}

	/** Sichtbarer Text eines Elements (ohne Inline-JS/Styles). */
	function visibleText(el) {
		let out = "";
		const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, {
			acceptNode(n) {
				return n.parentElement && n.parentElement.closest("script,style,noscript,template")
					? NodeFilter.FILTER_REJECT
					: NodeFilter.FILTER_ACCEPT;
			},
		});
		let node;
		while ((node = walker.nextNode())) out += node.textContent + " ";
		return out.replace(/\s+/g, " ").trim();
	}

	/** Labelzeile entfernen, Markierungs-Tags raus, Whitespace glätten. */
	function cleanAiText(text) {
		let cleaned = text;
		for (const label of LABELS) {
			cleaned = cleaned.split(label).join(" ");
		}
		// Google-Markierung um zitierte Passagen entfernen.
		cleaned = cleaned.replace(/\s*\[(?:Beginn|Ende) der Markierung\]\s*/g, " ");
		cleaned = cleaned.replace(/\s+/g, " ").trim();
		// Nach Label-Entfernung können Satzzeichen/Interpunktion über bleiben
		// ("Antwort des KI-Modus:" -> ": …").
		cleaned = cleaned.replace(/^[,:;•·–—\-\s]+/, "");
		return cleaned.slice(0, 4000);
	}

	// Labels über alle Text-Nodes finden (script-Inhalte ausgenommen).
	const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
	let node = walker.nextNode();
	while (node) {
		const text = (node.textContent || "").trim();
		if (!inHiddenSubtree(node) && text.length < 200 && LABELS.some((label) => text.includes(label))) {
			// Container hochsuchen, bis substanzieller sichtbarer Text da ist.
			let el = node.parentElement;
			while (el && el !== document.body) {
				const containerText = visibleText(el);
				if (containerText.length > 250) {
					return cleanAiText(containerText);
				}
				el = el.parentElement;
			}
		}
		node = walker.nextNode();
	}
	return null;
}

/**
 * Kombi-Extraktion (L5): SERP-Treffer UND AI-Overview in EINEM
 * page.evaluate-Rundlauf (ein DOM-Kernel statt zweier).
 *
 * page.evaluate serialisiert NUR die übergebene Funktion — Module-
 * Scope-Referenzen überleben die Serialisierung nicht. Ein handgeschriebener
 * Kombi-Körper müsste die Logik beider Kernel deshalb komplett duplizieren.
 * Stattdessen werden die beiden Kernel-Quelltexte hier zu EINER
 * selbstenthaltenden asynchronen Funktion verkettet: die Kernel bleiben
 * einzeln exportiert (aiSearch.ts nutzt extractAiOverviewFromDom,
 * test/offline.ts + Parser-Tests prüfen beide Pfade), extractSerpFromDom
 * ist deren Composition — im Browser-Kontext sind die Quelltexte mit-
 * eingebettet, es gibt keine externen Referenzen.
 */
// Bewusst new Function (statt handgeschrieben): verkettet die beiden
// Kernel-Quelltexte zu einem einzigen, selbstenthaltenden Browser-Kernel.
const buildSerpExtractor = new Function(
	`return async function extractSerpFromDom() {
		const extractResults = ${extractResultsFromDom.toString()};
		const extractAi = ${extractAiOverviewFromDom.toString()};
		const extracted = await extractResults();
		return {
			results: extracted.results,
			stats: extracted.stats,
			aiSummary: extractAi(),
		};
	};`,
);

/**
 * Kombi-Kernel (L5): liefert { results, stats, aiSummary } — läuft als
 * EINZELNES page.evaluate im Browser-Kontext (search.ts).
 * @returns {Promise<{results: Array, stats: Object, aiSummary: string | null}>}
 */
export const extractSerpFromDom = buildSerpExtractor();