> **Status: erledigt, archiviert (Schritt V7, 2026-12).** D1–D3 (DuckDuckGo als parallele Zusatz-Engine)
>
# Plan: Parallele DuckDuckGo-Suche (Zusatz-Engine)

**Branch:** `feat/ddg-parallel` (ab `refactor/ts-modernization` @ 7622c09)
**Methodik:** ein Agent pro Schritt (`bash tools/run-agent.sh D<n>`),
danach `npm run check`, dann Commit.
**Abschluss-Test:** ECHTE parallele Suche nach dem kompletten Cast von
*Titanic* (Leonardo DiCaprio) — beide Engines.

## Recherche-Fakten (2026)

- DDG hat **keine offizielle Web-Search-API**. Die Instant-Answer-API
  (`api.duckduckgo.com/?q=…&format=json`) liefert nur Entity-Summaries
  und leere Results-Liste → **ungeeignet** für organische Treffer.
- Verlässliche organische Quelle: **`html.duckduckgo.com/html/`** —
  serverseitig gerendertes, schlichtes HTML (`.result`-Blöcke,
  `a.result__a`), ohne JS, ohne API-Key. Auch `lite.duckduckgo.com/lite/`
  als Fallback-Kandidat.
- PopuläreLibraries (Python `ddgs`, JS `ddgs`) brechen regelmäßig, weil
  DDG Endpunkte/Markup dreht → **eigener Parser im Browser-Context** ist
  die robusteste Wahl, weil wir ohnehin Chrome halten.
- Unsere Architektur vorteilhaft: CDP-Broker hält einen warmen Chrome;
  DDG-Suche = **zweiter Page im selben BrowserContext** (gleiches
  Stealth-Profil, gleiche Rate-Limit-Infrastruktur, kein Extra-Prozess).

## Ziel-Architektur

```
src/duckduckgo.ts       NEU: duckDuckGoSearch(query, opts) — Page auf
                        html.duckduckgo.com, DOM-Parser, DDG-Result-Typen
src/ddgDom.ts           NEU: DOM-Extraktion (erasable TS, page.evaluate-
                        Muster wie parserDom.ts): .result-Blöcke,
                        Titel/URL/Snippet, Ad-Warenerkennung
src/search.ts           engines-Option + parallele Orchestrierung:
                        Promise.allSettled([google, ddg]) auf separaten Pages
.pi/extensions/google-search.ts
                        Param `engines: ("google"|"duckduckgo")[]`
                        (Default ["google"] = Rückwärtskompat; Test kann
                        einzelne Engine wählen), outputSchema erweitert
```

**Antwort-Form (additiv, alt-Kompatibel):**
`SearchResponse` bekommt optionale Sektionen:
```ts
engines?: {
  google?: EngineSearchSection;      // results+aiSummary+status+timings
  duckduckgo?: EngineSearchSection;  // results+status+timings
}
```
Top-Level `results`/`aiSummary`/`status` bleiben die Google-Sektion
(oder bei engines=["duckduckgo"] die DDG-Sektion) → alte Consumer,
Cache-Snapshots und Tools brechen nicht.

**Invariants:**
- Graceful Degrade je Engine: fällt DDG aus (Adwall/Captcha/Parser-Drift),
  bleibt Google allein (Status-Note) — umgekehrt ebenso.
- Cache: Google wie bisher; DDG-Sektion im selben Snapshot persistiert
  (upgrade-Semantik unverändert).
- Deadline: DDG-Lauf bekommt sein eigenes Phase-Cap, shared Deadline.

---

## Schritt D1 — DDG-Kern: `src/duckduckgo.ts` + `src/ddgDom.ts`

- `ddgDom.ts`: page.evaluate-Kernel (erasable TS) — extrahiert aus
  `html.duckduckgo.com/html/`: `.result`-Blöcke → Titel, URL (aus
  `a.result__a[href]`), Snippet (`.result__snippet`), Position;
  Erkennung von `result--ad`/`result__badge`-Ad-Markern (aussortieren
  oder flaggen); Canary-Anker (`.result` vorhanden?).
- `duckduckgo.ts`: `duckDuckGoSearch({query, numResults, signal, …})`:
  eigener Page via `newPage()`, Navig zu
  `https://html.duckduckgo.com/html/?q=<enc>` (klartext q, `kg=`-Redirects
  falls nötig im Parser auflösen — DDG-mal manuell verifizieren),
  Warten auf `.result`, Extraktion, Mapping auf ein `DdgResult[]`
  (position/title/url/snippet), page.close() immer im finally.
  Stealth/Ratenlimits: nutzt bestehende Context-Infrastruktur.
- Fixture-Test: echtes DDG-SERP-HTML (vom Agent live holen, in
  `test/fixtures/ddg-serp.html`) → Parser-Test analog parser.test.ts.
- Live-Smoke-Test (manuell via tsx-Einzeiler, nicht npm test):
  5 Treffer für „Titanic cast Leonardo DiCaprio".
- Gate: `npm run check` grün.

## Schritt D2 — Orchestrierung: parallele Engines

- `SearchOptions.engines?: EngineId[]` (types.ts, Default `["google"]`).
- search.ts: wenn DDG dabei → beide Läufe parallel via
  `Promise.allSettled`, je eigener Page; Google-Pfad bleibt Referenz-
  implementation (Phasen-Tracker bekommt Engine-Präfix je Phase,
  z. B. `ddg-navigate`).
- `EngineSearchSection` + `engines?` in SearchResponse; Sektions-
  Zuordnung top-level gemäß Regel oben; Status-Notes je Engine
  (degraded bei Teilausfall).
- Cache: Snapshot enthält `engines`-Sektion; Cache-Hit liefert beide.
- Tests: Orchestrator-Tests mit gesnapshotteten Engine-Rohdaten
  (Merging, Degraded-Notes, engines-Option-Parsing).

## Schritt D3 — Extension + Tools

- `.pi/extensions/google-search.ts`: `engines`-Parameter
  (Type.Array(Enum), Optional, Default google), description/guidelines
  aktualisiert, outputSchema + renderResult für Sektionen,
  renderCall zeigt Engine-Auswahl.
- `tools/validate-*` bzw. `test:live`-Skript: Query-Durchreich-Test
  mit engines-Parameter („Titanic cast" liegt als Live-Test bereit).
- Prompt-Snippets/README: Nutzung dokumentieren.

## Abschluss-Test (kein Agent)

```
npm run check
npx tsx -e '… googleSearch("Titanic cast Leonardo DiCaprio", { engines: ["google","duckduckgo"], numResults: 10 }) …'
```
Erwartung: beide Sektionen gefüllt (google: Treffer + AI-Summary;
duckduckgo: Cast-Treffer — DiCaprio, Kate Winslet, Billy Zane, Kate
Winslet …), Status ok, gemeldete Wall-Time ≤ Einzel-Suche + ε.