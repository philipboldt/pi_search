/** Ein einzelner Suchtreffer aus den Google-Ergebnissen. */
export interface SearchResult {
	/** Position in der Ergebnisliste, beginnend bei 1. */
	position: number;
	title: string;
	url: string;
	snippet: string;
	/**
	 * Wie die URL aufgelöst wurde (Diagnostik):
	 *  - "direct": direktes externes href
	 *  - "url-q":  google.com/url?q=<Klartext>-Redirect
	 *  - "goto":   /goto-CAES-Blob node-seitig mit Chrome-Session-Cookies
	 *             aufgelöst (src/resolveGoto.ts)
	 *  - "cite":   <cite>-Brotkrume als Fallback (goto fehlgeschlagen)
	 */
	resolvedVia?: ResolvedVia;
	/**
	 * Der /goto-CAES-Href des Treffers (falls vorhanden) — vom Parser
	 * (RawResult) schon mitgeliefert. Dient der Diagnostik und dem
	 * Deferred-Upgrade: persist.upgradeSnapshot() setzt damit in alten
	 * Cache-Snapshots nachträglich die aufgelöste Ziel-URL ein.
	 */
	gotoHref?: string;
}

/** Auflösungs-Pfad einer Ergebnis-URL. */
export type ResolvedVia = "direct" | "url-q" | "goto" | "cite";

/**
 * Qualitäts-Status einer Suche (Graceful Degrade):
 * Teilausfälle (z. B. unverlösbare /goto-Tokens, Treffer ohne URL)
 * machen die Suche nicht kaputt, sondern werden hier annotiert –
 * Vorbild: pi-webaio `googleStatus`.
 */
export interface SearchStatus {
	level: "ok" | "degraded";
	/** Menschlich lesbare Diagnose-Hinweise (leer bei "ok"). */
	notes: string[];
}

/** Vollständige Antwort einer Websuche. */
export interface SearchResponse {
	query: string;
	/** Die besten Treffer (Standard: 5). */
	results: SearchResult[];
	/** Zusammenfassung aus der Google-KI-Suche (AI Overview), null wenn nicht gefunden. */
	aiSummary: string | null;
	/** ISO-8601-Zeitstempel der Suche. */
	searchedAt: string;
	source: "google";
	/** Qualitäts-Status (feHLT in alten Cache-Snapshots → als "ok" behandeln). */
	status?: SearchStatus;
}

export interface SearchOptions {
	/** Maximale Anzahl Treffer (1–10, Standard 10). */
	numResults?: number;
	/** Sprachparameter für Google (z. B. "de", "en"). Standard "de". */
	language?: string;
	/**
	 * Cache-Alter in Millisekunden: Eine gespeicherte Response für dieselbe
	 * Query, die nicht älter ist, wird direkt ausgeliefert (kein Google-
	 * Besuch). Standard: 24 h (aus persist.ts). 0 = immer frisch suchen.
	 * Snapshots werden in beiden Fällen nach jeder Suche gespeichert.
	 */
	cacheTtlMs?: number;
	/** Abbruch-Signal (z. B. Pi-Tool-Abbruch via Esc). */
	signal?: AbortSignal;
	/** Fortschritts-Callback für die Tool-UI (Browser startet, tippt, scrollt…). */
	onProgress?: (message: string) => void;
}
