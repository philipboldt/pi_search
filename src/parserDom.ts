/**
 * DOM-Extraktion für die Google-Suchergebnisseite.
 *
 * WICHTIG: Diese Datei ist bewusst „erasable TS" — Typen, Interfaces und
 * Annotationen werden von tsx/esbuild nur weggestrippt (tsconfig:
 * `erasableSyntaxOnly`), die Laufzeitstruktur bleibt identisch zu Plain JS.
 * Nur so serialisieren sich die Funktionen für `page.evaluate()` sauber in
 * den Browser. page.evaluate nimmt `fn.toString()` wörtlich und überträgt
 * NUR die übergebene Funktion — Module-Scope-Werte überleben die
 * Serialisierung nicht. Deshalb:
 *  - keine Imports in KERNEL-RÜMPFEN (und damit auch keine Module-Scope-
 *    Referenzen aus den Kerneln). Ausnahmen sind node-seitige Top-Level-
 *    Aufrufer (der Import von stripNameHelpers aus src/domKernel.ts unten):
 *    page.evaluate serialisiert nur den Funktionsquelltext, nicht das Modul,
 *    also überleben solche Imports die Serialisierung — solang kein Rumpf
 *    sie referenziert (Datenfluss-Doku: src/domKernel.ts).
 *  - keine Helper-Konstanten im Module-Scope, die Kernel-Rümpfe
 *    referenzieren (NodeFilter-Konstanten als Literale 4/2/1 direkt in
 *    den Kerneln),
 *  - DOM-Zugriffe strukturell typisiert (ElementLike/TextLike unten —
 *    kein lib.dom, keine Node-Imports).
 *
 * Konventions-Vertrag für DOM-Evaluate-Kernel-Dateien (parserDom.ts +
 * ddgDom.ts): erasable Syntax only, keine Module-Scope-Konstanten in
 * Kernel-Rümpfen, ein Kernel-Export pro Engine-Zweck, Scrub-Helpers nur
 * node-seitig — gemeinsamer Ort + Begründung: src/domKernel.ts.
 *
 * ⚠ Transpiler-Warnung (R4-Fund): tsx ≥ 4.21 minified seine Transform-Ausgabe
 * (keepNames: true, für ALLE Loader) und schiebt bei TS-Dateien zusätzlich
 * `__name(...)`-Helper-Aufrufe IN die Funktionsrümpfe (bei Plain JS blieb
 * der Rumpf unangetastet). page.evaluate serialisiert den Quelltext 1:1 in
 * den Browser, wo `__name` nicht existiert („__name is not defined“).
 * Abhilfe: Der Kombi-Kernel unten schabt die Helper-Aufrufe beim Verketten
 * per stripNameHelpers (SSOT: src/domKernel.ts, node-seitiger Aufruf beim
 * Modul-Ladezeitpunkt) wieder ab; für die Einzel-Kernels
 * (extractResultsFromDom/extractAiOverviewFromDom) stellt src/parser.ts
 * dieselbe Bereinigung beim Export her (scrubKernel aus domKernel.ts),
 * bevor search.ts/aiSearch.ts/Tests sie an page.evaluate weiterreichen.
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
 *  5. keine URL (Q1-Rettung, plan-search-quality): Einträge ohne
 *     auflösbare URL werden NICHT mehr hart verworfen, sondern mit
 *     url: "" und resolvedVia: "title" bis zum Ende durchgereicht
 *     (Position + Titel/Snippet gehen nicht verloren). Verworfen werden
 *     sie nur noch, wenn auch Titel UND Snippet leer sind.
 *
 * Extraktions-Kernels (drei, alle selbstenthaltend):
 *  - extractResultsFromDom():   nur SERP-Treffer + Diagnose-Zähler
 *  - extractAiOverviewFromDom(): nur die KI-Zusammenfassung
 *  - extractSerpFromDom():      Kombi (L5) — BEIDES in einem einzigen
 *    page.evaluate-Rundlauf; wird aus den Kernel-QuellTexten verkettet
 *    (siehe Kopf-Kommentar unten).
 */

// ---------------------------------------------------------------------------
// Schmale strukturelle DOM-Formen (laufen im Browser, werden aber node-seitig
// von tsc geprüft — daher eigene Minimaltypen statt lib.dom/@types/node).
// ---------------------------------------------------------------------------

/** DOM-Element (strukturelle Minimalform; Node/Text-Knoten sind ebenfalls Elemente). */
interface ElementLike {
	querySelector(selector: string): ElementLike | null;
	querySelectorAll(selector: string): ElementLike[];
	getAttribute(name: string): string | null;
	textContent: string | null;
	/** Vollständig nur bei echten <a>-Elementen (fetter Anker). */
	href?: string;
	parentElement: ElementLike | null;
	closest(selector: string): ElementLike | null;
}

/** Text-Node, wie von den TreeWalker-Kernels genutzt (minimal, strukturell). */
interface TextLike {
	textContent: string | null;
	parentElement: ElementLike | null;
}

/** Minimalform des page-evaluate-Dokuments (querySelectorAll + TreeWalker). */
interface DocumentLike {
	querySelectorAll(selector: string): ElementLike[];
	body: ElementLike;
	createTreeWalker(root: ElementLike, whatToShow: number, filter?: TreeObjectFilter): TreeWalkerLike;
}

/** TreeWalker-Filter (acceptNode-Rückgabewerte NodeFilter.FILTER_*). */
interface TreeObjectFilter {
	acceptNode(node: TextLike): number;
}

/** Minimalform des TreeWalkers (nextNode-Schleifen). */
interface TreeWalkerLike {
	nextNode(): TextLike | null;
}

/** NodeFilter-Konstanten (whatToShow = NodeFilter.SHOW_TEXT, Filter-States):
 * die Werte (4/2/1) stehen in den Kerneln als Literale — Module-Scope-
 * Konstanten überleben die page.evaluate-Serialisierung nicht.
 */

/**
 * Browser-Globals der Kernels (document/location): strukturelles Deklarieren
 * (tsconfig hat kein lib.dom; zur Laufzeit stellt sie der Browser).
 */
declare const document: DocumentLike;
declare const location: { href: string };

// ---------------------------------------------------------------------------
// Ergebnis-Typen (Spiegel der kanonischen Typen in src/types.ts; page.evaluate
// liefert sie als JSON zurück, daher keine Klassenhierarchie nötig). Da
// parserDom.ts serialisierungsfest OHNE Imports bleiben muss (siehe Kopf),
// werden die Typen hier lokal definiert — src/parser.ts typisiert die
// Kernel-Signaturen gegen die Typen aus types.ts (strukturell deckungsgleich).
// ---------------------------------------------------------------------------

/** Auflösungs-Pfad einer Ergebnis-URL (Spiegel von types.ts#ResolvedVia). */
type ViaKind = "direct" | "url-q" | "goto" | "cite" | "title";

/** Ein roher Suchtreffer, wie aus dem DOM extrahiert. */
interface RawResult {
	title: string;
	snippet: string;
	/** Ziel-URL; "" bei URL-losen Rettungen (resolvedVia: "title", Q1). */
	url: string;
	/** Auflösungs-Pfad der URL (Diagnostik). */
	resolvedVia: ViaKind;
	/**
	 * CAES-Blob-Href (/goto) — nur bei goto-Kandidaten gesetzt, sonst
	 * explizit undefined (exactOptionalPropertyTypes).
	 */
	gotoHref?: string | undefined;
}

/**
 * Diagnose-Zähler der DOM-Extraktion (Grundlage für Graceful Degrade):
 * wie viele Einträge gesammelt/verworfen wurden und ob strukturelle
 * Anker noch vorhanden sind (Selector-Drift-Screening).
 */
interface ParseStats {
	/** Sammel-Einträge vor URL-Dedupe/Verwerfung. */
	entries: number;
	/**
	 * Einträge ohne auflösbare URL, die auch Titel UND Snippet leer hatten
	 * (verworfen). URL-lose Einträge mit Text werden als resolvedVia:
	 * "title" gerettet (Q1) und zählen nicht mehr mit.
	 */
	dropped: number;
	/** Einträge mit /goto-href (werden in search.ts node-seitig aufgelöst). */
	gotoPending: number;
	/** "ok" = strukturelle Anker da; "drift" = Google hat das Layout geändert. */
	canary: "ok" | "drift";
}

/** Roh-Ergebnis der DOM-Extraktion: Treffer + Diagnose-Zähler. */
interface RawParseResult {
	results: RawResult[];
	stats: ParseStats;
}

/** Roh-Ergebnis der Kombi-Extraktion (L5): Treffer + KI-Zusammenfassung. */
interface ParsedSerp {
	results: RawResult[];
	stats: ParseStats;
	/** Zusammenfassung aus der Google-KI-Suche (AI Overview), null wenn nicht gefunden. */
	aiSummary: string | null;
}

/**
 * Extrahiert Suchtreffer (Link + Titel + Snippet) aus dem SERP-DOM.
 * @returns Trefferliste + Diagnose-Zähler.
 *   stats: Diagnose-Zähler — entries (gesammelte Einträge), dropped
 *   (ohne auflösbare URL UND ohne Titel/Snippet verworfen; URL-lose
 *   Einträge mit Text werden als resolvedVia "title" gerettet),
 *   gotoPending (/goto-Kandidaten, werden node-seitig aufgelöst),
 *   canary (Selector-Drift-Screening).
 */
// Bewusst SYNCHRON (kein async): Reiner DOM-Lesepfad ohne eigene Asynchronität.
// Der page.evaluate-Contract bleibt trotzdem Promise-förmig (Evaluate/Caller
// awaiten beide Seiten) — require-await würde das async-Rümpfe sonst melden.
export function extractResultsFromDom(): RawParseResult {
	/** Kollider-freie Text-Glättung (muss INNERHALB der Funktion liegen:
	 * page.evaluate serialisiert nur diese Funktion, keine Module-Scope-Helpers). */
	function normText(text: string | null | undefined): string {
		return (text || "").replace(/\s+/g, " ").trim();
	}

	/** Titel aus <h3> oder ARIA-Heading (role=heading). */
	function findTitle(anchor: ElementLike): string {
		const h3 = anchor.querySelector("h3, [role='heading']");
		return h3 ? normText(h3.textContent) : "";
	}

	/**
	 * Echte Ziel-URL aus dem href (ohne /goto-Blobs):
	 *  - direktes href (externe URL)  -> zurückgeben
	 *  - google.com/url?q=<Klartext>  -> q-Parameter auflösen
	 *  - /goto-Blobs (CAES…) oder intern -> null (wird per fetch aufgelöst)
	 */
	function resolveDirectUrl(anchor: ElementLike): string | null {
		const raw = anchor.getAttribute("href") || "";
		if (!raw) return null;
		let url: URL;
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
	function isGotoHref(anchor: ElementLike): boolean {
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
	function citeToUrl(anchor: ElementLike): string | null {
		const cite = anchor.querySelector("cite");
		const text = normText(cite ? cite.textContent : "");
		if (!/^https?:\/\//i.test(text)) return null; // z. B. "vor 10 Monaten"
		const parts = text
			.split(/\s*›\s*/)
			.map((s) => s.trim())
			.filter(Boolean);
		if (!parts.length) return null;
		// Abgeschnittene End-Segmente ("playw...", "…") verwerfen.
		while (parts.length > 1 && /(…|\.\.\.?)$/.test(parts[parts.length - 1]!)) parts.pop();
		// Mittel-"…" (z. B. "scrapfly.io › … › blocking"): Pfad unvollständig
		// -> nur die Domain behalten.
		for (let i = 1; i < parts.length; i++) {
			if (/^(\.\.\.?)$|^…$/.test(parts[i]!)) {
				try {
					return new URL(parts[0]!).origin;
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
	function findSnippet(anchor: ElementLike, title: string): string {
		// 1) Dediziertes Snippet-Element im Ergebnis-Block. .VwiC3b ist die
		//    klassische, jahrelang stabile Klasse; div.s/div.ITZIwc/span.aCOpRe
		//    sind Fallback-Kandidaten (crawl4ai-Fallback-Liste) für A/B-Layouts.
		const block = anchor.closest("[data-hveid]");
		const root = block || anchor.parentElement;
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
		//    Q1: Liegt der Anker in einem data-hveid-Block, bleibt die
		//    Heuristik IM Block — sonst würde ein titel-loser Anker (Q1
		//    sammelt sie jetzt auch) den Text der ganzen Seite — inklusive
		//    benachbarter Ergebnisblöcke — als „Snippet“ zurücksammeln.
		const cite = anchor.querySelector("cite");
		const citeText = normText(cite ? cite.textContent : "");
		let node: ElementLike | null = root;
		const maxDepth = block ? 1 : 6;
		for (let depth = 0; depth < maxDepth && node; depth++, node = node.parentElement) {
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
	interface Entry {
		anchor: ElementLike;
		title: string;
		/** Vorläufige URL (direct/url-q/cite) oder null. */
		url: string | null;
		via: ViaKind;
		needsGoto: boolean;
	}

	const entries: Entry[] = [];
	const seenTitles = new Set<string>();

	function pushEntry(anchor: ElementLike, title: string): void {
		// Q1: auch AnKER OHNE Titel sammeln (nur mit href), damit der finale
		// Verwerfungspfad "Titel UND Snippet leer" überhaupt sehen kann;
		// ohne Titel UND ohne href ist nichts Verwertbares da.
		if (title && title.length < 2) return;
		if (!title && !anchor.getAttribute("href")) return;
		if (title) {
			if (seenTitles.has(title)) return;
			seenTitles.add(title);
		}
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
	const stats: ParseStats = {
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

	const results: RawResult[] = [];
	const seenUrls = new Set<string>();
	for (const e of entries) {
		const snippet = findSnippet(e.anchor, e.title);
		if (!e.url) {
			// Q1-Rettung (plan-search-quality): Eintrag ohne auflösbare
			// URL — bisher stats.dropped++ (hart verworfen). Jetzt nur noch
			// verwerfen, wenn auch Titel UND Snippet leer sind; sonst mit
			// url: "" + resolvedVia: "title" bis zum Ende durchreichen.
			if (!e.title && !snippet) {
				stats.dropped++;
				continue;
			}
			results.push({
				title: e.title,
				url: "",
				snippet,
				resolvedVia: "title",
				// gotoHref travels trotzdem mit: löst search.ts node-seitig
				// (Phase 1/Deferred) auf, upgraded die leere URL sotto voce.
				gotoHref: e.needsGoto ? e.anchor.href : undefined,
			});
			continue;
		}
		if (seenUrls.has(e.url)) continue;
		seenUrls.add(e.url);
		results.push({
			title: e.title,
			url: e.url,
			snippet,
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
 * @returns bereinigter Zusammenfassungstext oder null, wenn kein Label gefunden wurde.
 */
export function extractAiOverviewFromDom(): string | null {
	const LABELS = [
		"Antwort des KI-Modus",
		"Übersicht mit KI",
		"AI Overview",
		"KI-Übersicht",
		"AI-Übersicht",
		"KI-Zusammenfassung",
	];

	/** Liegt der Node in script/style/noscript/template? */
	function inHiddenSubtree(node: TextLike): boolean {
		return !!node.parentElement && !!node.parentElement.closest("script,style,noscript,template");
	}

	/** Sichtbarer Text eines Elements (ohne Inline-JS/Styles). */
	function visibleText(el: ElementLike): string {
		let out = "";
		// whatToShow/Filter-States als Literale: toString()-Serialisierung trägt
		// keine Module-Scope-Konstanten mit (tsx __name-Falle, siehe Kopf).
		const walker = document.createTreeWalker(el, 4 /* SHOW_TEXT */, {
			acceptNode(n: TextLike): number {
				return n.parentElement && n.parentElement.closest("script,style,noscript,template")
					? 2 /* FILTER_REJECT */
					: 1 /* FILTER_ACCEPT */;
			},
		});
		let node: TextLike | null;
		while ((node = walker.nextNode())) out += node.textContent + " ";
		return out.replace(/\s+/g, " ").trim();
	}

	/** Labelzeile entfernen, Markierungs-Tags raus, Whitespace glätten. */
	function cleanAiText(text: string): string {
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
	const walker = document.createTreeWalker(document.body, 4 /* SHOW_TEXT */);
	let node = walker.nextNode();
	while (node) {
		const text = (node.textContent || "").trim();
		if (
			!inHiddenSubtree(node) &&
			text.length < 200 &&
			LABELS.some((label) => text.includes(label))
		) {
			// Container hochsuchen, bis substanzieller sichtbarer Text da ist.
			let el: ElementLike | null = node.parentElement;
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
// stripNameHelpers (src/domKernel.ts) ist ein node-seitiger Top-Level-
// Aufruf beim Modul-Ladezeitpunkt — kein Kernel-Rumpf referenziert ihn,
// daher serialisierungsfest (siehe Kopf-Kommentar + domKernel.ts).
// eslint-disable-next-line @typescript-eslint/no-implied-eval -- Bewusste Textverkettung der Kernel-Quelltexte, Begründung: Kommentar oben.
const buildSerpExtractor = new Function(
	`return async function extractSerpFromDom() {
		const extractResults = ${stripNameHelpers(extractResultsFromDom.toString())};
		const extractAi = ${stripNameHelpers(extractAiOverviewFromDom.toString())};
		const extracted = extractResults();
		return {
			results: extracted.results,
			stats: extracted.stats,
			aiSummary: extractAi(),
		};
	};`,
) as () => () => Promise<ParsedSerp>;

/**
 * Kombi-Kernel (L5): liefert { results, stats, aiSummary } — läuft als
 * EINZELNES page.evaluate im Browser-Kontext (search.ts).
 */
export const extractSerpFromDom: () => Promise<ParsedSerp> = buildSerpExtractor();

// Node-seitiger Import (top-level, nie in einem Kernel-Rumpf): gemeinsamer
// __name-Scrub, SSOT src/domKernel.ts.
import { stripNameHelpers } from "./domKernel.js";