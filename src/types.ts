/** Ein einzelner Suchtreffer aus den Google-Ergebnissen. */
export interface SearchResult {
	/** Position in der Ergebnisliste, beginnend bei 1. */
	position: number;
	title: string;
	/**
	 * Ziel-URL des Treffers. Darf `""` sein: ein Treffer ohne auflösbare
	 * URL, aber mit Titel/Snippet, wird als Teiltreffer RETTET
	 * (resolvedVia: "title") statt verworfen — Position und Text gehen
	 * trotzdem verloren.
	 */
	url: string;
	snippet: string;
	/**
	 * Wie die URL aufgelöst wurde (Diagnostik):
	 *  - "direct": direktes externes href
	 *  - "url-q":  google.com/url?q=<Klartext>-Redirect
	 *  - "goto":   /goto-CAES-Blob node-seitig mit Chrome-Session-Cookies
	 *             aufgelöst (src/resolveGoto.ts)
	 *  - "cite":   <cite>-Brotkrume als Fallback (goto fehlgeschlagen)
	 *  - "title":  keine auflösbare URL (url = "") — der Treffer wird
	 *             allein über Titel + Snippet gerettet (Q1, plan-search-quality)
	 */
	resolvedVia?: ResolvedVia;
	/**
	 * Engines, die denselben (kanonisch normalisierten) Treffer gebracht
	 * haben (R8, plan-r6-r8.md Teil 1.4 — src/consensus.ts rankConsensus()).
	 * Nur im Consensus-Ranking-Modus (options.ranking: "consensus") gesetzt;
	 * im Referenz-Modus (Default) fehlt das Feld.
	 */
	foundIn?: EngineId[];
	/**
	 * Der /goto-CAES-Href des Treffers (falls vorhanden) — vom Parser
	 * (RawResult) schon mitgeliefert. Dient der Diagnostik und dem
	 * Deferred-Upgrade: persist.upgradeSnapshot() setzt damit in alten
	 * Cache-Snapshots nachträglich die aufgelöste Ziel-URL ein.
	 */
	gotoHref?: string;
}

/** Auflösungs-Pfad einer Ergebnis-URL ("title" = URL-lose Rettung, url = ""). */
type ResolvedVia = "direct" | "url-q" | "goto" | "cite" | "title";

/**
 * Ein roher Suchtreffer, wie aus dem DOM extrahiert (parserDom.ts).
 * Struktur-Spiegel in src/parserDom.ts — die Datei läuft als
 * page.evaluate-Kernel im Browser-Kontext und darf dort nur erasable TS
 * nutzen (keine Imports); die Typen sind deshalb dort lokal definiert.
 */
interface RawResult {
	title: string;
	/** Ziel-URL; `""` bei URL-losen Rettungen (resolvedVia: "title"). */
	url: string;
	snippet: string;
	/** Auflösungs-Pfad der URL (Diagnostik). */
	resolvedVia?: ResolvedVia;
	/** CAES-Blob-Href (/goto) — von search.ts node-seitig aufzulösen. */
	gotoHref?: string | undefined;
}

/**
 * Diagnose-Zähler der DOM-Extraktion (Grundlage für Graceful Degrade):
 * wie viele Einträge gesammelt/verworfen wurden und wie die
 * /goto-Auflösung lief.
 */
export interface ParseStats {
	/** Sammel-Einträge vor URL-Dedupe/Verwerfung. */
	entries: number;
	/**
	 * Einträge ohne auflösbare URL, die auch TITEL UND SNIPPET leer hatten
	 * (verworfen). URL-lose Einträge mit Text werden als resolvedVia:
	 * "title" gerettet und zählen nicht mehr mit.
	 */
	dropped: number;
	/** Einträge mit /goto-href (werden in search.ts node-seitig aufgelöst). */
	gotoPending: number;
	/**
	 * Selector-Canary: "ok" = strukturelle Anker (div.yuRUbf /
	 * a[jsname=UWckNb]) vorhanden; "drift" = Google hat das Layout geändert
	 * und Pass 2 (Anker-Scan) ist allein gelaufen.
	 */
	canary: "ok" | "drift";
}

/** Roh-Ergebnis der DOM-Extraktion: Treffer + Diagnose-Zähler. */
export interface RawParseResult {
	results: RawResult[];
	stats: ParseStats;
}

/**
 * Roh-Ergebnis der Kombi-Extraktion (L5): Treffer + KI-Zusammenfassung +
 * Diagnose-Zähler — aus einem einzigen page.evaluate-Rundlauf.
 */
export interface ParsedSerp {
	results: RawResult[];
	/** Zusammenfassung aus der Google-KI-Suche (AI Overview), null wenn nicht gefunden. */
	aiSummary: string | null;
	stats: ParseStats;
}

/**
 * Qualitäts-Status einer Suche (Graceful Degrade):
 * Teilausfälle (z. B. unverlösbare /goto-Tokens, Treffer ohne URL)
 * machen die Suche nicht kaputt, sondern werden hier annotiert –
 * Vorbild: pi-webaio `googleStatus`.
 *
 * Status-Semantik (Q2, plan-search-quality.md — Deferred-Honesty):
 *  - `level: "degraded"` bedeutet ECHTER Teilausfall: canary drift,
 *    0 Treffer trotz SERP, Parse-/Deadline-Fehler, verlorene Engine,
 *    nicht auflösbare /goto-URLs (cite-Fallback), verworfene Treffer.
 *  - Reine Deferred-Notes („X /goto-Token(s) deferred
 *    (Hintergrund-Job)“) sind INFO: die Tokens lösen im Hintergrund-
 *    Job ohnehin auf. Sie machen den Status NICHT degraded — level
 *    bleibt "ok" und die Note steht trotzdem im Array (sichtbar,
 *    aber nicht bewertend). Maßgeblich ist die Klassifikation
 *    status.ts classifyStatus() (SSOT).
 *  - Cache-Hit-Honesty (Q2): ein Snapshot kann durch upgradeSnapshot()
 *    geglättet sein; der Cache-Hit-Pfad glätzt den Level zusätzlich
 *    (status.ts smoothStatus()) — kein Nachladen im Hotpath.
 */
export interface SearchStatus {
	level: "ok" | "degraded";
	/**
	 * Menschlich lesbare Diagnose-Hinweise (leer bei "ok"). Dürfen
	 * auch bei "ok" Einträge tragen (Q2: reine deferred-Notes sind
	 * Info-Notes und degradieren den Level nicht mehr).
	 */
	notes: string[];
}

/**
 * Eine gemessene Phase eines Suchlaufs (L1-Latency-Profiling):
 * googleSearch() steckt pro Phase (connect, warmup, navigate, …) die
 * gemessene Dauer hier ab — Messbasis für tools/bench-latency.ts und den
 * Latency-Plan (plan-latency.md, abgeschlossen — Historie; der refactoring-
 * Stand steht in plan-refactoring.md). Optional, damit alte Cache-
 * Snapshots und Tests nicht brechen.
 */
export interface PhaseTiming {
	/** Phasen-Name (z. B. "connect", "warmup", "navigate", "serp-wait", "scroll", "extract", "goto-phase1", "snapshot", "cache"). */
	name: string;
	/** Dauer der Phase in Millisekunden. */
	ms: number;
	/**
	 * Phase wurde durch das Deadline-Budget (L4) gestutzt oder abgeschnitten
	 * (optional — fehlt bei unbegrenzten Läufen).
	 */
	capped?: boolean;
}

// ---------------------------------------------------------------------------
// Parallele Engines (Schritt D2, plan-ddg-parallel.md): Engine-Identifikation
// + Sektions-Aufbau. Top-Level results/aiSummary/status bleiben die
// Referenz-Sektion (Google, bzw. DDG wenn DDG allein konfiguriert) — alte
// Consumer, Cache-Snapshots und Tools brechen nicht.
// ---------------------------------------------------------------------------

/**
 * Identifikation einer Such-Engine (googleSearch-Option `engines`):
 *  - "google":     Google-SERP (Referenz-Engine, liefert aiSummary),
 *  - "duckduckgo": DDG-SERP (uddg-Decode im Parser),
 *  - "bing":       Bing-SERP (`li.b_algo`; ck/a-Redirect-Wrapper werden
 *                  in src/bing.ts decodiert — plan-bing-ddg-ai.md, A1–A3).
 */
export type EngineId = "google" | "duckduckgo" | "bing";

/**
 * Ergebnis-Sektion einer einzelnen Engine (D2): Treffer, Status, eigene
 * Phasen-Timings + Wall-Time. additiv am SearchResponse (Feld `engines`),
 * damit alte Snapshots/Consumer gültig bleiben.
 */
export interface EngineSearchSection {
	/** Treffer dieser Engine (positioniert, ab 1). */
	results: SearchResult[];
	/**
	 * KI-Zusammenfassung (AI Overview) — liefert sie (zuerst) die
	 * Google-Engine. DDG- und Bing-Sektion LASSEN das Feld weg (sauberere
	 * Form unter exactOptionalPropertyTypes statt `aiSummary: null`-
	 * Platzhalter); Google setzt string | null. Die Bing-Sektion KANN
	 * den aiSummary-Slot (wie Google) tragen, liefert aber vorerst
	 * null/weg (plan-bing-ddg-ai.md).
	 */
	aiSummary?: string | null;
	/**
	 * Qualitäts-Status dieser Engine (Q2-Semantik: degraded nur bei
	 * echten Teilausfällen — reine deferred-Notes bleiben Info bei "ok").
	 */
	status: SearchStatus;
	/** Phasen-Breakdown dieser Engine (Google: Top-Level-Namen; DDG: `ddg-`-Präfix). */
	phaseTimings: PhaseTiming[];
	/** Wall-Time dieses Engine-Laufs in Millisekunden. */
	wallTimeMs: number;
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
	/**
	 * Per-Engine-Sektionen (D2; fehlt in alten Cache-Snapshots → nicht
	 * verpflichtend). Partial<Record<…>> statt Voll-Record: es existiert nur
	 * eine Sektion pro TATSÄCHLICH gefahrener Engine (ddg-only → nur
	 * duckduckgo). Bei engines=["google"] wird die google-Sektion trotzdem
	 * gesetzt (Konsistenz). DDG-URLs sind schon Klartext → kein
	 * goto-Upgrade-Pfad für die DDG-Sektion nötig. Bing-URLs sind
	 * ck/a-Wrapper, werden aber schon im Runner zu Klartext decodiert.
	 */
	engines?: Partial<Record<EngineId, EngineSearchSection>>;
	/** Qualitäts-Status (feHLT in alten Cache-Snapshots → als "ok" behandeln). */
	status?: SearchStatus;
	/**
	 * Ranking-Modus der top-level results (R8, plan-r6-r8.md Teil 1.4):
	 *  - "reference": Referenz-Sektion (Default, Rückwärtskompatibilität
	 *    und alte Cache-Snapshots ohne das Feld),
	 *  - "consensus": über Engines gemergte Liste (src/consensus.ts
	 *    rankConsensus — Consensus-Bonus für multi-engine-Treffer, Domain-
	 *    Cap als Reorder-Pass); die Per-Engine-Sektionen bleiben erhalten.
	 */
	ranking?: RankingMode;
	/**
	 * Phasen-Breakdown des Suchlaufs (L1-Profiling; fehlt in alten Cache-
	 * Snapshots und bei Suchen ohne Timing → nicht verpflichtend).
	 */
	phaseTimings?: PhaseTiming[];
	/** Wall-Time der Suche in Millisekunden (L1-Profiling; optional). */
	wallTimeMs?: number;
}

/**
 * Ranking-Modus der top-level results (R8, plan-r6-r8.md Teil 1.4):
 * "reference" = Referenz-Sektion (Default), "consensus" = über Engines
 * gemergte + konsensus-gewichtete Liste (src/consensus.ts).
 */
export type RankingMode = "reference" | "consensus";

/**
 * Stealth-/Navigations-Modus (L3): steuert, wie googleSearch() auf die
 * Ergebnis-Seite kommt — "balanced" = Direkt-URL als Primärpfad mit
 * Human-Fallback, "human" = klassische Startseite + Tippen.
 */
export type StealthMode = "balanced" | "human";

/**
 * Zeitfilter einer Suche (Q3, plan-search-quality.md): wird vom
 * Navigations-Layer auf den Google-`tbs`-Parameter gemappt
 * (src/navigate.ts timeRangeToTbs): day→qdr:d, week→qdr:w,
 * month→qdr:m, year→qdr:y. Frische News ohne Legacy-Artikel-Dominanz.
 * Unbekannte/weggelassene Werte → kein tbs-Parameter (Google-Default).
 */
export type TimeRange = "day" | "week" | "month" | "year";

// ---------------------------------------------------------------------------
// DuckDuckGo-Engine (Schritt D1, plan-ddg-parallel.md): Typen der DDG-
// Suchfunktion. Struktur-Spiegel in src/ddgDom.ts — die Datei läuft als
// page.evaluate-Kernel im Browser-Kontext und darf dort nur erasable TS
// nutzen (keine Imports); die Typen sind deshalb dort lokal definiert.
// ---------------------------------------------------------------------------

/** Ein DDG-Suchtreffer, wie aus dem DOM extrahiert (ddgDom.ts). */
interface RawDdgResult {
	title: string;
	url: string;
	snippet: string;
}

/**
 * Diagnose-Zähler der DDG-DOM-Extraktion (Grundlage für Graceful Degrade).
 */
export interface DdgParseStats {
	/** `.result`-Blöcke im DOM (vor Ad-/URL-Verwerfung). */
	entries: number;
	/** Einträge ohne auflösbare Ziel-URL (verworfen). */
	dropped: number;
	/** Als Werbung erkannte und aussortierte Blöcke (result--ad/Badge). */
	ads: number;
	/**
	 * Selector-Canary: "ok" = div.result-Anker vorhanden; "drift" = DDG hat
	 * das Layout geändert oder die Anomaly-Challenge ausgeliefert.
	 */
	canary: "ok" | "drift";
}

/** Roh-Ergebnis der DDG-DOM-Extraktion: Treffer + Diagnose-Zähler. */
export interface DdgParseResult {
	results: RawDdgResult[];
	stats: DdgParseStats;
}

/** Ein DDG-Suchtreffer (positioniert, von duckDuckGoSearch() gemappt). */
export interface DdgResult {
	/** Position in der Ergebnisliste, beginnend bei 1. */
	position: number;
	title: string;
	/** Klartext-Ziel-URL (uddg-Redirect im Parser dekodiert). */
	url: string;
	snippet: string;
}

// ---------------------------------------------------------------------------
// Bing-Engine (Schritt A2, plan-bing-ddg-ai.md): Typen der Bing-SERP-
// Extraktion. Struktur-Spiegel in src/bingDom.ts — die Datei läuft als
// page.evaluate-Kernel im Browser-Kontext und darf dort nur erasable TS
// nutzen (keine Imports); die Typen sind deshalb dort lokal definiert
// (gleichen Muster wie ddgDom.ts ↔ types.ts).
// ---------------------------------------------------------------------------

/** Ein Bing-Suchtreffer, wie aus dem DOM extrahiert (bingDom.ts). */
interface RawBingResult {
	title: string;
	url: string;
	snippet: string;
}

/**
 * Diagnose-Zähler der Bing-DOM-Extraktion (Grundlage für Graceful Degrade).
 */
export interface BingParseStats {
	/** `li.b_algo`-Blöcke im DOM (vor Ad-/URL-Verwerfung). */
	entries: number;
	/** Einträge ohne auflösbare Ziel-URL (verworfen). */
	dropped: number;
	/** Als Werbung erkannte und aussortierte Blöcke (data-isalc/Ad-Badge). */
	ads: number;
	/**
	 * Selector-Canary: "ok" = li.b_algo-Anker vorhanden; "drift" = Bing hat
	 * das Layout geändert oder den Turnstile-Wall ausgeliefert — beide Fälle:
	 * Parser-Selectoren bzw. Quelle prüfen (A0-Befund §4/§5).
	 */
	canary: "ok" | "drift";
}

/** Roh-Ergebnis der Bing-DOM-Extraktion: Treffer + Diagnose-Zähler. */
export interface BingParseResult {
	results: RawBingResult[];
	stats: BingParseStats;
}

/** Ein Bing-Suchtreffer (positioniert, von bingSearch() gemappt; A3). */
export interface BingResult {
	/** Position in der Ergebnisliste, beginnend bei 1. */
	position: number;
	title: string;
	/** Klartext-Ziel-URL (ck/a-Redirect im Parser dekodiert). */
	url: string;
	snippet: string;
}

// ---------------------------------------------------------------------------
// DuckDuckGo-AI-Suche (Schritt B1, plan-bing-ddg-ai.md): Typen der
// DuckAssist-/Duck.ai-Extraktion (src/ddgAi.ts) + Kombi-Kernel
// src/ddgAiDom.ts. Struktur-Spiegel in ddgAiDom.ts — die Datei läuft als
// page.evaluate-Kernel im Browser-Kontext und darf dort nur erasable TS
// nutzen (keine Imports); die Typen sind deshalb dort lokal definiert
// (gleiches Muster wie ddgDom.ts/bingDom.ts ↔ types.ts).
// ---------------------------------------------------------------------------

/**
 * Poll-Snapshot einer DuckAssist-Antwort (Stabilitäts-Regel B0 §1):
 * der Runner pollt im 1-s-Raster, bis der Textblock > 80 Zeichen ist
 * und sich 2×1 s nicht mehr ändert.
 */
export interface DdgAiAssistPoll {
	/** Länge des Antwort-Textblocks (Zeichen). */
	len: number;
	/**
	 * aria-busy des Busy-Wrappers (Parent-Chain ≤ 8 hoch) — "true" beim
	 * Streamen, "false" bei fertiger Antwort, null = Modul fehlt ganz
	 * (B0-Doku-Hinweis: „busy=?" heißt „Modul fehlte", nicht „unbekannt").
	 */
	busy: string | null;
}

/**
 * Poll-Snapshot einer Duck.ai-Streaming-Antwort (Finish-Signal B0 §2):
 * der Stop-Button „Aufhören zu generieren" kippt NICHT nach FINISH und
 * aria-busy fehlt im Chat-DOM → Finish = Inhaltsstabilität
 * (amMax > 100 + 8×0.3 s unverändert + kein „Abbrechen"-Button).
 */
export interface DdgAiChatPoll {
	/** Größte textContent-Länge aller Assistant-Messages. */
	amMax: number;
	/** Präsenz eines Button aria-label="Abbrechen" (Streaming läuft). */
	abort: boolean;
	/** Lottie-Spinner-Zahl (nur Sekundär-Telemetrie, kein Gate). */
	lottie: number;
}

/** Diagnose-Zähler der DuckAssist-Seite (B1). */
export interface DdgAiAssistStats {
	/** `duckassist-answer-content`-Module im DOM (0 = Modul fehlt). */
	modules: number;
	/** Länge des Antwort-Textblocks (Zeichen); 0 = Modul fehlt/leer. */
	answerLen: number;
	/** Quellen-Links im Antwort-Modul (http(s), dedupliziert). */
	sources: number;
	/** Organische SERP-Treffer (`[data-testid="result"]`) — Canary-B. */
	results: number;
	/**
	 * "ok" = Assist-Modul ODER organische Treffer präsent; "drift" =
	 * keins von beiden (Challenge-Hülle/Layout-Drift). Modul fehlt bei
	 * intakter SERP → "ok" (transitiver Miss, B0 §1: der Miss ist pro
	 * Navigation probabilistisch, ein Retry bediente 5/5 Misses).
	 */
	canary: "ok" | "drift";
}

/** Diagnose-Zähler der Duck.ai-Chat-Seite (B1). */
export interface DdgAiChatStats {
	/** Assistant-Messages im DOM (`div[id*="assistant-message"]`). */
	messages: number;
	/** Länge des Antwort-Blocks (größtes Direct-Child-DIV der Message). */
	answerLen: number;
	/** "ok" = Assistant-Message präsent; "drift" = Chat leer/gestruct. */
	canary: "ok" | "drift";
}

/** Diagnose-Zähler der DDG-AI-Extraktion (beide Oberflächen). */
export interface DdgAiParseStats {
	/** DuckAssist-Seite (Zero-Werte, wenn der Assist-Pfad nicht lief). */
	assist: DdgAiAssistStats;
	/** Duck.ai-Chat (Zero-Werte, wenn der Chat-Fallback nicht lief). */
	chat: DdgAiChatStats;
}

/** DuckAssist-Flanke des Extraktions-Kernels (src/ddgAiDom.ts). */
export interface DdgAiAssistExtraction {
	/** Glattgestrichener Antworttext (null = Modul fehlt oder leer). */
	answer: string | null;
	/** Quellen-Links im Antwort-Modul (http(s), dedupliziert). */
	sources: string[];
	/** aria-busy des Busy-Wrappers ("true"/"false"/null; s. DdgAiAssistPoll). */
	busy: string | null;
	stats: DdgAiAssistStats;
}

/** Duck.ai-Flanke des Extraktions-Kernels (src/ddgAiDom.ts). */
export interface DdgAiChatExtraction {
	/** Glattgestrichener Antworttext (null = keine Assistant-Message). */
	answer: string | null;
	/**
	 * Modell-Badge-Text aus dem Antwort-Header (erstes `<strong>` der
	 * Assistant-Message, z. B. "GPT-6 Luna" — B0-Befund: der Picker hat
	 * kein data-testid, sondern aria-label="Modell wechseln"; das Badge
	 * steht im Header-DIV über dem Antwort-Block).
	 */
	model: string | null;
	/** „Im Web suchen"-Block in der Message (Duck.ai-Suche im Chat). */
	webSearchBlock: boolean;
	stats: DdgAiChatStats;
}

/**
 * Roh-Ergebnis des DDG-AI-Kombi-Kernels: BEIDE Oberflächen aus einem
 * page.evaluate-Rundlauf (eine Seite trägt typischerweise nur eine der
 * beiden; die fehlende Flanke liefert Zero-Stats + answer null).
 */
export interface DdgAiExtractResult {
	assist: DdgAiAssistExtraction;
	chat: DdgAiChatExtraction;
}

/** Ergebnis der DuckDuckGo-AI-Suche (B1-Form; B2 verdrahtet pi_ai_search). */
export interface DdgAiSearchResponse {
	/** Der Prompt (getrimmt). */
	prompt: string;
	/**
	 * Zusammenfassungstext; null = keine Quelle lieferte eine Antwort —
	 * bewusst TEILERGEBNIS, kein Fehler (analog Google: „nicht jede Query
	 * hat eine AI Overview"; B0-Entscheidung §3).
	 */
	summary: string | null;
	/** Liefernde Quelle: DuckAssist-Modul (SERP) oder Duck.ai-Chat. */
	source: "duckassist" | "duckai";
	/** Canary der liefernden (bzw. zuletzt gefahrenen) Oberfläche. */
	canary: "ok" | "drift";
	/** Diagnose-Zähler beider Oberflächen. */
	stats: DdgAiParseStats;
	/** Quellen-Links (Assist-Pfad; leer beim Chat-Pfad). */
	sources: string[];
	/** Modell-Badge (Chat-Pfad; sonst null). */
	model: string | null;
	/** Wall-Time des Laufs in Millisekunden. */
	wallMs: number;
	/** Roh-HTML der letzten Seite (vor page.close(); leer beim Abbruch). */
	html: string;
}

export interface SearchOptions {
	/** Maximale Anzahl Treffer (1–20, Standard 10). */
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
	/**
	 * Stealth-/Navigations-Modus (L3):
	 *  - "balanced" (Default): Direkt-URL `/search?q=…` als Primärpfad
	 *    (Consent ggf. auf der SERP-Seite behandeln); Homepage + Tippen
	 *    nur als Fallback, falls die Direkt-URL nichts Renderbares liefert.
	 *  - "human": wie bisher — Startseite laden, Query menschlich eintippen.
	 */
	stealth?: StealthMode;
	/**
	 * Gesamt-Budget der Suche in Millisekunden (L4, Hard Deadline): ab
	 * Such-Start (nach Cache-Check) bis zum Antwort-Objekt. Phasen-Caps
	 * (SERP-Wait, Readiness-Poll, Scroll, Extraction-Retry, Goto-Phase-1)
	 * werden auf das Rest-Budget geklemmt; läuft die Deadline in einer
	 * Phase über, wird sie übersprungen/abgebrochen und die Suche liefert
	 * ein Teilergebnis mit Status-Note statt zu werfen. Standard: 15_000.
	 */
	deadlineMs?: number;
	/** Fortschritts-Callback für die Tool-UI (Browser startet, tippt, scrollt…). */
	onProgress?: (message: string) => void;
	/**
	 * Zeitfilter (Q3): Google-`tbs`-Parameter (qdr:d|w|m|y) für frische
	 * Treffer — frische News ohne Legacy-Artikel-Dominanz. Unbekannte
	 * Werte fallen bewusst auf „kein tbs" zurück (navigate.ts).
	 * DDG-Sektion: vorläufig Google-only (DDG-Filter nicht mitgeführt).
	 */
	timeRange?: TimeRange;
	/**
	 * Regions-Parameter `gl` (Q3): Ländercode der Suche (z. B. "DE").
	 * Default wird aus `language` abgeleitet (hl-Mapping, de→DE —
	 * src/navigate.ts glFromHl). Bewusst NUR Parameter, kein Domain-
	 * Umbau auf google.de: die Domain würde Consent-/Redirect-Ketten
	 * (google.de → www.google.de/NCSU…) und ein anderes Layout ziehen;
	 * `gl` steuert die Region ohne navigationsseitiges Risiko.
	 */
	gl?: string;
	/**
	 * Engines, die parallel gefahren werden (D2, plan-ddg-parallel.md;
	 * Bing dazu: plan-bing-ddg-ai.md):
	 *  - Default / fehlt: ["google"] (Rückwärtskompatibilität),
	 *  - ["google", "duckduckgo"] bzw. ["google", "bing"]: beide Läufe
	 *    parallel via Promise.allSettled (src/engines.ts), je eigener Page;
	 *    Google bleibt Referenz-Engine (top-level + Wurf bei Ausfall),
	 *    DDG-/Bing-Ausfall degradiert nur (Status-Note).
	 *  - Ohne google gilt die Referenz-Regel: erstes Element der Liste
	 *    (["bing"] → bing; ["bing", "duckduckgo"] → bing).
	 *  - Die Bing-Sektion kann (wie Google) den aiSummary-Slot tragen,
	 *    liefert aber vorerst null/weg.
	 * Duplikate und Unbekanntes werden gefiltert; leer nach Filter →
	 * Fallback ["google"] mit Status-Note (src/engines.ts parseEngines).
	 */
	engines?: EngineId[];
	/**
	 * Seiten, die gefahren werden (R6, plan-r6-r8.md Teil 2): 1–3,
	 * Default 1 (Opt-in — kein Auto-Upgrade bei numResults > 10,
	 * Deadline-Risiko). pages > 1 lädt weitere SERP-Seiten per
	 * `?start=`10/20…` (Stride 10) auf DERSelben Page; URL-Dedupe über
	 * Seiten (src/urls.ts canonicalUrl); Budget-Regel: nächste Seite nur
	 * attempted, wenn Rest-Budget >= 2 s (PAGE_BUDGET_FLOOR_MS) — sonst
	 * Teilergebnis mit Status-Note; Page-2+-Fehler degradiert (Note
	 * statt Wurf). Google-only (src/pagination.ts; DDG/Bing bleiben
	 * Seite-1-only). Vorschlag: pages: 2, wenn numResults > 10.
	 */
	pages?: number;
	/**
	 * Fallback-Auto-Switch (R8, plan-r6-r8.md Teil 1.3): fällt die
	 * Referenz-Engine aus (google wirft — Captcha/Wall — oder liefert
	 * ein degrade-Teilergebnis mit 0 Treffern/Selector-Drift), läuft
	 * die Fallback-Kette (bing → duckduckgo) innerhalb des Rest-
	 * Budgets; der erste Nachlauf mit ≥1 Treffer wird die neue
	 * Referenz (Teilergebnis mit Status-Note
	 * "fallback: <ref> → <new> (<Grund>)" statt Wurf). Engines im
	 * Engine-Health-Cooldown werden übersprungen (.cache/engine-
	 * health.json; src/health.ts). Default: true, wenn google
	 * konfiguriert ist (fallback: false = bisheriger harter Wurf-
	 * Pfad — für reine Vergleichsläufe/Tests).
	 */
	fallback?: boolean;
	/**
	 * Ranking-Modus der top-level results (R8, plan-r6-r8.md Teil 1.4):
	 *  - "reference" (Default): die Referenz-Sektion füllt results
	 *    (Rückwärtskompatibilität),
	 *  - "consensus": über alle Engine-Sektionen gemergte Liste
	 *    (src/consensus.ts rankConsensus — URL-Normalisierung + Dedupe,
	 *    Score = Gewichtssumme + Consensus-Bonus (n−1)×2, Domain-Cap als
	 *    Reorder-Pass); die Per-Engine-Sektionen bleiben erhalten, jeder
	 *    Treffer trägt foundIn (die bringenden Engines).
	 */
	ranking?: RankingMode;
}
