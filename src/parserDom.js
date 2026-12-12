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
 * Extrahiert Suchtreffer (Link + h3-Titel + Snippet) aus dem SERP-DOM.
 * @returns {Array<{title: string, url: string, snippet: string}>}
 */
export function extractResultsFromDom() {
	/** Snippet-Heuristik: Text des umgebenden Ergebnis-Containers, ohne Titelzeile. */
	function findSnippet(anchor, title) {
		let node = anchor.parentElement;
		for (let depth = 0; depth < 5 && node; depth++, node = node.parentElement) {
			const text = (node.textContent || "").replace(/\s+/g, " ").trim();
			if (text.length <= 40) continue;
			const lines = text.split(title).join(" ").trim();
			if (lines.length > 40) return lines.slice(0, 400);
		}
		return "";
	}

	const results = [];
	const seen = new Set();

	const anchors = Array.from(document.querySelectorAll("a[href]"));
	for (const a of anchors) {
		const h3 = a.querySelector("h3") || (a.parentElement && a.parentElement.querySelector(":scope > h3"));
		if (!h3) continue;

		let url;
		try {
			url = new URL(a.href).toString();
		} catch {
			continue;
		}
		// Nur externe, echte Links; Google-Interne und Tracking-Links raus.
		if (!/^https?:/i.test(url)) continue;
		if (/google\.[a-z.]+/i.test(new URL(url).hostname)) continue;
		if (/\/url\?|\/search\?/i.test(a.getAttribute("href") || "")) continue;
		if (seen.has(url)) continue;

		const title = (h3.textContent || "").trim().replace(/\s+/g, " ");
		if (!title) continue;
		seen.add(url);

		results.push({ title, url, snippet: findSnippet(a, title) });
	}
	return results;
}

/**
 * Extrahiert die Google-KI-Zusammenfassung (AI Overview / KI-Übersicht).
 * Sucht das Label im DOM und wandert bis zu einem Container mit
 * substantiellem Text hoch. Gibt null zurück, wenn nichts gefunden wurde.
 * @returns {string | null}
 */
export function extractAiOverviewFromDom() {
	/** Labelzeile entfernen, Whitespace glätten, auf sinnvolle Länge begrenzen. */
	function cleanAiText(text, labels) {
		let cleaned = text;
		for (const label of labels) {
			cleaned = cleaned.split(label).join(" ");
		}
		cleaned = cleaned.replace(/\s+/g, " ").trim();
		return cleaned.slice(0, 4000);
	}

	const LABELS = ["AI Overview", "AI-Übersicht", "KI-Übersicht", "KI-Zusammenfassung"];

	const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
	let node = walker.nextNode();
	while (node) {
		const text = (node.textContent || "").trim();
		if (LABELS.some((label) => text.includes(label))) {
			let el = node.parentElement;
			while (el && el !== document.body) {
				const containerText = (el.textContent || "").replace(/\s+/g, " ").trim();
				if (containerText.length > 150) {
					return cleanAiText(containerText, LABELS);
				}
				el = el.parentElement;
			}
		}
		node = walker.nextNode();
	}
	return null;
}
