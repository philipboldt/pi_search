/**
 * DOM-Extraktion für die Google-Suchergebnisseite.
 *
 * Die Funktionen sind selbstenthaltend (keine externen Referenzen), damit sie
 * direkt per `page.evaluate()` im Browser-Kontext laufen.
 */

export interface RawResult {
	title: string;
	url: string;
	snippet: string;
}

/** Extrahiert Suchtreffer (Link + h3-Titel + Snippet) aus dem SERP-DOM. */
export function extractResultsFromDom(): RawResult[] {
	const results: RawResult[] = [];
	const seen = new Set<string>();

	const anchors = Array.from(document.querySelectorAll<HTMLAnchorElement>("a[href]"));
	for (const a of anchors) {
		const h3 = a.querySelector("h3") ?? a.parentElement?.querySelector(":scope > h3");
		if (!h3) continue;

		let url: string;
		try {
			url = new URL(a.href).toString();
		} catch {
			continue;
		}
		// Nur externe, echte Links; Google-Interne und Tracking-Links raus.
		if (!/^https?:/i.test(url)) continue;
		if (/google\.[a-z.]+/i.test(new URL(url).hostname)) continue;
		if (/\/url\?|\/search\?/i.test(a.getAttribute("href") ?? "")) continue;
		if (seen.has(url)) continue;

		const title = (h3.textContent ?? "").trim().replace(/\s+/g, " ");
		if (!title) continue;
		seen.add(url);

		results.push({ title, url, snippet: findSnippet(a, title) });
	}
	return results;
}

/** Snippet-Heuristik: Text des umgebenden Ergebnis-Containers, ohne Titelzeile. */
function findSnippet(anchor: Element, title: string): string {
	let node: Element | null = anchor.parentElement;
	for (let depth = 0; depth < 5 && node; depth++, node = node.parentElement) {
		const text = (node.textContent ?? "").replace(/\s+/g, " ").trim();
		if (text.length <= 40) continue;
		const lines = text
			.split(title)
			.join(" ")
			.trim();
		if (lines.length > 40) return lines.slice(0, 400);
	}
	return "";
}

/**
 * Extrahiert die Google-KI-Zusammenfassung (AI Overview / KI-Übersicht).
 * Sucht das Label im DOM und wandert bis zu einem Container mit
 * substantiellem Text hoch. Gibt null zurück, wenn nichts gefunden wurde.
 */
export function extractAiOverviewFromDom(): string | null {
	const LABELS = ["AI Overview", "AI-Übersicht", "KI-Übersicht", "KI-Zusammenfassung"];

	const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
	let node: Node | null;
	while ((node = walker.nextNode())) {
		const text = (node.textContent ?? "").trim();
		if (!LABELS.some((label) => text.includes(label))) continue;

		let el: Element | null = node.parentElement;
		while (el && el !== document.body) {
			const containerText = (el.textContent ?? "").replace(/\s+/g, " ").trim();
			if (containerText.length > 150) {
				return cleanAiText(containerText, LABELS);
			}
			el = el.parentElement;
		}
	}
	return null;
}

/** Labelzeile entfernen, Whitespace glätten, auf sinnvolle Länge begrenzen. */
function cleanAiText(text: string, labels: string[]): string {
	let cleaned = text;
	for (const label of labels) {
		cleaned = cleaned.split(label).join(" ");
	}
	cleaned = cleaned.replace(/\s+/g, " ").trim();
	return cleaned.slice(0, 4000);
}
