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
 *  3. /goto?url=<CAES-Blob> -> im Page-Kontext per fetch aufgelöst
 *     (same-origin, folgt dem Redirect; Timeout + 1 Retry +Concurrency-Limit)
 *  4. <cite>-Brotkrumen: "https://x.de › a › b" -> https://x.de/a/b
 *     (abgeschnittene/mittlere "…"-Segmente fallen auf die Domain zurück)
 */

/**
 * Extrahiert Suchtreffer (Link + Titel + Snippet) aus dem SERP-DOM.
 * @returns {Promise<{results: Array<{title: string, url: string, snippet: string, resolvedVia: string}>, stats: {entries: number, dropped: number, gotoPending: number, gotoResolved: number, gotoFailed: number, canary: string}}>}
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

	/**
	 * /goto-Blob im Page-Kontext auflösen: same-origin fetch folgt dem
	 * Redirect; die finale URL ist die echte Ziel-URL. Timeout + 1 Retry.
	 */
	async function resolveGoto(anchor) {
		const href = anchor.href;
		for (let attempt = 0; attempt < 2; attempt++) {
			try {
				const res = await fetch(href, {
					redirect: "follow",
					credentials: "omit",
					signal: AbortSignal.timeout(8_000),
				});
				const finalUrl = new URL(res.url);
				if (!/^https?:/i.test(finalUrl.protocol)) return null;
				if (/google\./i.test(finalUrl.hostname)) return null;
				return finalUrl.toString();
			} catch {
				if (attempt === 0) await new Promise((r) => setTimeout(r, 800));
			}
		}
		return null;
	}

	/** map mit begrenzter Parallelität (max. 4 gleichzeitige fetches). */
	async function mapLimit(items, limit, fn) {
		const out = new Array(items.length);
		let next = 0;
		async function worker() {
			while (next < items.length) {
				const i = next++;
				out[i] = await fn(items[i], i);
			}
		}
		await Promise.all(
			Array.from({ length: Math.min(limit, items.length) }, worker),
		);
		return out;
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
			// tragen vorsorglich "cite" (Brotkrume) oder "goto" (noch offen);
			// der Fetch-Pass hebt erfolgreiche Auflösungen auf "goto".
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

	// ---- /goto-Auflösung (nur im echten http(s)-Kontext sinnvoll) ----
	const pending = entries.filter((e) => e.needsGoto);
	// Canary: Sind die strukturellen Anker (yuRUbf/UWckNb) überhaupt noch da?
	// Fehlen beide -> Selector-Drift (Pass 2 lief nur über den Anker-Scan).
	const canary =
		document.querySelectorAll("div.yuRUbf").length > 0 ||
		document.querySelectorAll('a[jsname="UWckNb"]').length > 0
			? "ok"
			: "drift";
	const stats = {
		entries: entries.length,
		dropped: 0,
		gotoPending: pending.length,
		gotoResolved: 0,
		gotoFailed: 0,
		canary,
	};
	if (pending.length && /^https?:/i.test(location.protocol)) {
		// Dedupe: derselbe CAES-Token kann mehrfach auf einer SERP stehen
		// (z. B. News-Card + Originalseite) -> pro Token nur EIN fetch.
		const gotoCache = new Map();
		const resolved = await mapLimit(pending, 4, (e) => {
			if (!gotoCache.has(e.anchor.href)) {
				gotoCache.set(e.anchor.href, resolveGoto(e.anchor));
			}
			return gotoCache.get(e.anchor.href);
		});
		pending.forEach((e, i) => {
			if (resolved[i]) {
				e.url = resolved[i];
				e.via = "goto";
				stats.gotoResolved++;
			} else {
				stats.gotoFailed++;
				// e.via bleibt "cite", falls die Brotkrume als Fallback-URL
				// steht; sonst "goto" (Eintrag wird ohne URL verworfen).
			}
		});
	}

	// ---- Finale Liste: Reihenfolge erhalten, nach URL deduplizieren ----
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