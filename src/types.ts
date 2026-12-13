/** Ein einzelner Suchtreffer aus den Google-Ergebnissen. */
export interface SearchResult {
	/** Position in der Ergebnisliste, beginnend bei 1. */
	position: number;
	title: string;
	url: string;
	snippet: string;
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
