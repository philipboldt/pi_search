/**
 * DOM-Extraktion für die Google-Suchergebnisseite.
 *
 * WICHTIG: Diese Datei ist bewusst reines JavaScript ohne TS-Transformationen,
 * damit die Funktionen von `page.evaluate()` sauber serialisiert werden können
 * (Ts-Transpiler wie tsx/esbuild fügen sonst Helper wie __name ein, die im
 * Browser-Kontext nicht existieren). Die Funktionen sind komplett
 * selbstenthaltend – keine externen Referenzen.
 */

/**
 * Extrahiert Suchtreffer (Link + Titel + Snippet) aus dem SERP-DOM.
 *
 * Titel-Quelle: <h3> ODER [role="heading"][aria-level="3"].
 * URL-Quelle (Priorität):
 *  1. direktes externes href
 *  2. google.com/url?q=<echte-url> (Klartext-Redirect)
 *  3. <cite>-Brotkrumen: "https://x.de › a › b" -> https://x.de/a/b
 *     ( abgeschnittene End-Segmente mit "…" fallen weg)
 *  4. google.com/goto?url=<verschlüsseltes Blob> -> im Page-Kontext
 *     per fetch aufgelöst (same-origin, folgt dem Redirect)
 *
 * @returns {Promise<Array<{title: string, url: string, snippet: string}>}>
 */
export async function extractResultsFromDom() {
	/** Snippet-Heuristik: Text des umgebenden Ergebnis-Containers, ohne
	 * Titelzeile, ohne cite-Brotkrumen und ohne deren Duplikate. */
	function findSnippet(anchor, title) {
		const cite = anchor.querySelector("cite");
		const citeText = cite && cite.textContent ? cite.textContent.replace(/\s+/g, " ").trim() : "";
		let node = anchor.parentElement;
		for (let depth = 0; depth < 6 && node; depth++, node = node.parentElement) {
			let text = (node.textContent || "").replace(/\s+/g, " ").trim();
			// cite-Brotkrume entfernen (erscheint im Container oft doppelt).
			if (citeText.length > 4) text = text.split(citeText).join(" ");
			// Titel entfernen.
			text = text.split(title).join(" ");
			text = text.replace(/\s+/g, " ").trim();
			if (text.length <= 40) continue;
			return text.slice(0, 400);
		}
		return "";
	}

	/**
	 * Echte Ziel-URL aus dem href (ohne /goto-Blobs):
	 *  - direktes href (externe URL)  -> zurückgeben
	 *  - google.com/url?q=<Klartext>  -> q-Parameter auflösen
	 *  - /goto?url=<Blob> oder intern -> null (wird per fetch aufgelöst)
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

	/**
	 * <cite>-Brotkrumen -> URL: "https://x.de › a › b" -> https://x.de/a/b.
	 * Abgeschnittene End-Segmente ("…", "...") fallen weg:
	 * "https://claude.com › plugins › pl..." -> https://claude.com/plugins
	 */
	function citeToUrl(anchor) {
		const cite = anchor.querySelector("cite");
		const text = (cite && cite.textContent ? cite.textContent : "").trim();
		if (!/^https?:\/\//i.test(text)) return null; // z. B. "vor 10 Monaten"
		const parts = text.split(/\s*›\s*/).map((s) => s.trim()).filter(Boolean);
		while (parts.length > 1 && /(…|\.\.\.)$/.test(parts[parts.length - 1])) {
			parts.pop();
		}
		return parts.join("/");
	}

	/** Titel aus <h3> oder ARIA-Heading (role=heading, aria-level=3). */
	function findTitle(anchor) {
		const h3 = anchor.querySelector("h3");
		if (h3) return (h3.textContent || "").trim().replace(/\s+/g, " ");
		const aria = anchor.querySelector('[role="heading"][aria-level="3"]');
		if (aria) return (aria.textContent || "").trim().replace(/\s+/g, " ");
		return "";
	}

	const results = [];
	const seen = new Set();
	/** Treffer ohne URL (nur /goto-Blob): zweiter Pass per fetch. */
	const unresolved = [];

	const anchors = Array.from(document.querySelectorAll("a[href]"));
	for (const a of anchors) {
		const title = findTitle(a);
		if (!title) continue;

		const url = resolveDirectUrl(a) || citeToUrl(a);
		if (url) {
			if (seen.has(url)) continue;
			seen.add(url);
			results.push({ title, url, snippet: findSnippet(a, title) });
		} else {
			unresolved.push({ anchor: a, title });
		}
	}

	// Zweiter Pass: /goto-Blobs im Page-Kontext auflösen (same-origin fetch
	// folgt dem Redirect; die finale URL ist die echte Ziel-URL).
	if (unresolved.length) {
		const resolved = await Promise.all(
			unresolved.map(async ({ anchor, title }) => {
				try {
					const res = await fetch(anchor.href, { redirect: "follow" });
					const finalUrl = new URL(res.url);
					if (!/^https?:/i.test(finalUrl.protocol)) return null;
					if (/google\./i.test(finalUrl.hostname)) return null;
					return { title, url: finalUrl.toString(), snippet: findSnippet(anchor, title) };
				} catch {
					return null;
				}
			}),
		);
		for (const r of resolved) {
			if (r && !seen.has(r.url)) {
				seen.add(r.url);
				results.push(r);
			}
		}
	}
	return results;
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
