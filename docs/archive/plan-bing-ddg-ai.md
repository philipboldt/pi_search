> **Status: erledigt, archiviert (Schritt C, 2026-12-20).** A0–A4 (Bing als
dritte parallele Engine) + B0–B2 (DuckDuckGo-AI-Suche) — Abschluss-Smoke
`npm run check` 153/153 grün, Triple-Parallel-Test + Probe-DDG-AI live grün.
>
# Plan: Bing-Engine + DuckDuckGo-AI-Suche

**Stand:** 2026-12-20. Vorgänger: [`plan-refactor-v2.md`](plan-refactor-v2.md)
(V1–V8 erledigt). Offene-Punkte-Datei: [`next.md`](../../next.md).

**Ziel:** Zwei neue Fähigkeiten, beide auf der bestehenden
Engine-Architektur (D2/D3) aufbauend:

1. **Bing als dritte parallele Such-Engine** (`engines: ["google","bing"]`
   bzw. beliebig kombiniert) —gleiche Contract-Form wie DDG: eigene
   Engine-Sektion, Graceful Degrade, geteilte Deadline, eigener
   PhaseTracker.
2. **DuckDuckGo-AI-Suche** — `pi_ai_search` bekommt den Param
   `engine: "duckduckgo"` (DuckAssist am DDG-SERP bzw. Duck.ai-Chat als
   Fallback-Quelle), damit die KI-Zusammenfassung nicht mehr zwingend
   Google ist.

Beides ist bewusst **kleiner Zuschnitt als R8**: kein
SearchProvider-Interface, kein automatischer Fallback, kein
Consensus-Ranking — nur „weitere Engine gefahren wie DDG heute". R8
bleibt so stehen, dass Bing später als Fallback-Provider
wiederverwendet werden kann (Runner-Contract + Notes-Form sind schon
/provider-fähig).

---

## Teil A — Bing-Engine

### A0. Markup-Probe (vorher, klein)

`tools/probe-bing.ts` (Muster: `test-artifacts/ddgprobe.mts`):
echter Chrome via Broker → `https://www.bing.com/search?q=<q>&mkt=de-DE`
→ Befunde in `test-artifacts/probe-bing.md`:

- Organische Treffer-Block: `li.b_algo` (Erwartung), Titel/Link
  `h2 > a` (Erwartung: **Direkt-URL, kein Redirect-Wrapper** — wie
  DDG keine goto-Phase nötig), Snippet (`.b_caption p` bzw.
  `div.b_caption`).
- Ad-/Algo-Marker: `data-isalc`, `b_algo` mit `b_adline`/
  `c_sns`-Badges → Aussortierregel für Ads.
- Canary-Anker für den Kernel (`li.b_algo`-Präsenz).
- Consent-/Interstitial-Verhalten im Profil (Consent-Banner?
  `#bnp_hover_name`? Captcha-Hürden? — Befund entscheidet, ob
  `handleConsentPage()` mitläuft).
- Zeitfilter-Parameter-Form: `filters=ex1:"ez1"` (Tag), `ez2` (Wo),
  `ez3` (Monat), `ez5`? (Jahr — in der Probe verifizieren; alternativ
  `qft=+filterui:labs-lastrefresh-date%3f`-Form) → `timeRange`-Mapping
  für die Bing-Sektion.
- Regions-/Sprach-Parameter: `mkt=de-DE`, `setlang=de` (aus
  `language` ableiten wie `glFromHl`, aber einfach).

### A1. Typen + Engine-Generalisierung (`src/types.ts`, `src/engines.ts`)

- `EngineId = "google" | "duckduckgo" | "bing"`; `parseEngines()`
  filtert den neuen Wert; Doku-Kommentare nachziehen.
- **Referenz-Regel generalisieren:** heute `engines.includes("google")
  ? "google" : "duckduckgo"` — neu: `google`, wenn konfiguriert,
  sonst **erstes Element der Engines-Liste** (ddg-only → duckduckgo
  bleibt Verhalten; `["bing"]` → bing; `["bing","duckduckgo"]` → bing).
  `orchestrateEngines()` nimmt `reference: EngineId` als Parameter
  oder leitet es intern aus derselben Regel ab (Test in
  `test/engines.test.ts` mit Stub-Runnern: alle Kombinationen).
- `SearchResponse.source` bleibt `"google"` (Tool-Identität, nicht
  Engine-Identität) — wie bei ddg-only beschlossen.
- `SearchOptions.engines`-Doku: bing dazu; Hinweis: Bing-Sektion kann
  (wie Google) `aiSummary`-Slot tragen, liefert aber vorerst `null`/weg.

### A2. Kernel `src/bingDom.ts` (erasable TS, domKernel-Vertrag)

Spiegel von `src/ddgDom.ts` (gleiche Konventionen: keine Imports im
Kernel-Rumpf, `scrubKernel()`-Export, ElementLike-Typisierung,
`DdgParseResult`-Spiegel lokal):

- `BingParseResult`/`BingParseStats` in `src/types.ts` (Spiegel
  `BingResult` → reused `SearchResult`-Form; `position`-Mapping wie
  DDG): `entries`, `dropped`, `ads`, `canary: "ok" | "drift"`.
- Extraktion: `li.b_algo`-Blöcke; Ad-Filter (`data-isalc`/Ad-Badge);
  Titel `h2 a`; URL = `a.href` (Direkt-URL, kein `uddg`-Decode nötig);
  Snippet aus Caption-Absatz; Text-Cleanup analog DDG (Whitespace-
  Norm, `<b>`-Markierung fließt mit reinem Text durch).
- Test-Fixture: `test/fixtures/bing-serp.html` (aus A0-Probe
  geschnitten, anonymisiert) + `test/parser.test.ts`-Fälle
  (Normalfall, Ad-Block, Zero-Hit, Canary-Drift bei Challenge-Hülle).

### A3. Runner `src/bing.ts` + Verdrahtung in `src/search.ts`

Nahezu 1:1 das DDG-Muster (`duckDuckGoSearch()`-Struktur):

- Endpoint: `https://www.bing.com/search?q=<q>` plus aus Options:
  `num`-Versuch (`&count=<n>` — Bing ignoriert `count` teils; in A0
  prüfen, sonst 1. Seite acceptieren), `mkt`/`setlang` aus
  `language`, `timeRange`→`filters=ex1:"ezN"`-Mapping (A0-Befund;
  unbekannt → kein Filter, wie Google-Default-Regel).
- Navigation: **Direkt-URL als Primärpfad** (Bing braucht kein
  Tippen; `domcontentloaded`), Consent-Banner-Behandlung nur wenn A0
  sie belegt (`handleConsentPage()` aus browser.ts wiederverwenden).
- Phasen mit eigenem Tracker: `bing-navigate`, `bing-wait`
  (Selector `li.b_algo`, Cap 10 s, Timeout ≠ Fehler),
  `bing-extract` (Kernel läuft auch nach Deadline-Abbruch
  WENDESTENS einmal — Teilergebnis schlägt Wurf, wie DDG).
- Geteilter `DeadlineController` aus search.ts; `combinedSignal()`-
  Muster (User-Signal + Rest-Budget) WIEDERVERWENDEN — helperspezifi-
  schung: `combinedSignal()` aus `duckduckgo.ts` nach `src/runtime.ts`
  ziehen (raceAbort wohnt dort schon), sonst Duplikat.
- Graceful-Degrade-Notes analog DDG: canary drift, 0 Treffer,
  `dropped > 0`.
- `search.ts`: `bingSlot` + `runners.bing` (wie ddgSlot); Snapshot-
  HTML-Quelle um `bingSlot` ergänzen (Range: google > ddg > bing oder
  referenz-first — konsistent zu „Referenz füllt top-level" wählen:
  `sections[reference]`-Runner liefert html).

### A4. Extension-Verdrahtung (`.pi/extensions/`)

- `pi-search.ts`: `engines`-Array um `Type.Literal("bing")` ergänzen;
  Description/promptGuidelines/Snippet updaten („Bing als zweite/
  dritte Quelle"); `renderResult` ist schon engines-generisch →
  Prüfen, dass die Header-Schleife bing sauber rendert (sie iteriert
  über `details.engines` — sollte genügen).
- `lib/schemas.ts`: `engines`-Item-Union um `"bing"`.
- `/psearch`-Flags (`schemas.ts parseGsearchArgs`): `+bing`
  (google+bing), `+bing-only` (nur bing), `+all` (google+ddg+bing)
  — Flag-Matrix in Parser-Test.
- `tools/test-parallel.ts` / `tools/test-ddg-parallel.ts`-Muster:
  `tools/test-triple-parallel.ts` als Smoke (alle drei Engines).

---

## Teil B — DuckDuckGo-AI-Suche

### B0. Quelle wählen — Probe `tools/probe-ddg-ai.ts` (entscheidend)

DDG hat **zwei** AI-Oberflächen; die Probe verifiziert beide live im
Broker-Profil:

1. **DuckAssist / Search Assist** (AI-Antwort-Modul im DDG-SERP):
   `https://duckduckgo.com/?q=<q>` (JS-rendered; der
   `html.duckduckgo.com`-Endpoint von D1 hat KEIN AI-Modul).
   Prüfen: Erscheint das Assist-Modul für Sachfragen zuverlässig
   (Test-Set: 5–10 factoid + 5 offene Fragen, Quote wie
   `validate:bundesliga`)? Welcher DOM-Anker (Erwartung:
   `[data-testid="result--assistant"]` bzw. `.aiSummary`-Cluster — im
   Befund festhalten)? Markdown-Rohtext extrahierbar? Wie oft
   Anomaly-Challenge (202er-Hülle wie beim html-Endpoint)?
2. **Duck.ai / duckduckgo.com/chat** (kostenloser Chat, kein
   Account): Prompt eintippen, Streaming-Verhalten — woran erkennen,
   dass die Antwort FINISH ist (Send-Button-State? `aria-busy`?
   Stabilität des Nachrichteninhalts über N Polls)? Antwort-
   Selektor der Assistenten-Message? Modell-Auswahl im DOM (Default
   reicht, aber Befund)?

**Entscheidung (Regel):** Nimm die Quelle, die im Probe-Set die
höhere Trefferquote + stabilen Selektor hat — erwartetes Ergebnis:
**DuckAssist primär** (SERP-nah, kein Chat-Streaming, am nächsten an
AI-Overview-Form), **Duck.ai als dokumentierter Plan-B/Fallback**
(wenn DuckAssist-Quote < ~60 %). Beide können hintereinander laufen:
DuckAssist-Anker fehlt → Duck.ai-Frage (Deadline-Budget teilen).

### B1. Modul `src/ddgAi.ts`

Muster: schlanker Bruder von `aiSearch.ts` (googleAiSearch), aber mit
DDG-Robustheit aus `duckduckgo.ts`:

- `duckDuckGoAiSearch(prompt, opts)` → `Promise<string>` (Summary)
  oder Teilergebnis/Null-Form: `DdgAiSearchResponse { summary: string
  | null; source: "duckassist" | "duckai"; canary: "ok"|"drift";
  stats; wallMs; html }` — Engine-Section-Form wie DDG kann später
  mitlaufen, wenn `pi_search`-Sektion eine DDG-aiSummary trägt.
- Lauf: eigene Page im warmen Broker-Context → Direkt-URL
  (`duckduckgo.com/?q=…` bzw. `duckduckgo.com/chat`) → Assist-Modul
  abwarten (Selector-Cap ~8–10 s, Timeout ≠ Fehler) → extrahieren →
  Fallback-Pfad (Duck.ai: `humanType` + Enter, Streaming-Poll bis
  Antwort stabil, Cap = Rest-Budget) → `page.close()` im finally.
- Deadline: optional geteilter Controller (wie DDG) — für
  `pi_ai_search` allein eigene Deadline (Default 30 s: Chat-
  Streaming braucht mehr Budget als SERP-Suche); Signal-Abbruch via
  `raceAbort`.
- Kernel `src/ddgAiDom.ts` (erasable TS, domKernel-Vertrag):
  Assist-Modul-Text + Chat-Antwort-Selektor in einem Kernel-Export
  (wie parserDom Kombi-Kernel L5), Canary auf Anker-Präsenz.

### B2. `pi_ai_search`-Verdrahtung

- `src/aiSearch.ts` (bzw. Umbenennung der responsibilities bleibt
  Google-only): `AiSearchOptions` bekommt `engine?: "google" |
  "duckduckgo"` (Default google = Rückwärtskompat). Dispatch in
  `googleAiSearch()` ODER neuer Orchestrator in
  `.pi/extensions/pi-search.ts` (Variante: Dispatch in der Extension-
  Schicht halten — `aiSearch.ts` bleibt Google-rein; **empfohlen**,
  da die Extension schon Tool-Dispatch ist).
- Extension `pi-search.ts`: Parameter `engine` (Union google/
  duckduckgo) + Description/Guidelines („DuckDuckGo liefert
  DuckAssist-Antworten; nicht jede Query hat eine — Fehler-Text
  statt Wurf"); `renderCall` zeigt Engine; Fehlerpfad (isError)
  differenziert „keine KI-Zusammenfassung" je Engine.
- `/psearch`-Flag `+ai-ddg` ist NICHT Teil (psearch fährt pi_search,
  nicht pi_ai_search) — optional später, wenn DDG-aiSummary in die
  pi_search-Engines-Sektion wandert (siehe „Ausblick").

### B3. Tests

- Fixture `test/fixtures/ddg-assist.html` (aus B0-Probe) + Kernel-
  Test (Extraktion, Zero-Hit, Drift).
- `test/ddg-ai.test.ts`: Stub-Page-Test für Fallback-Logik
  (Assist fehlt → Duck.ai; beide leer → Null-Teilergebnis).
- Live: `tools/smoke-ddg-ai.ts` (Muster `smoke-q3-freshness.ts`):
  Probe-Set-Quote (Trefferquote Assist, Quote Chat-Fallback,
  Latenzen warm/cold).

---

## Teil C — Doku + Abschluss

- `project.md`: neue Module (§2 Module-Tabelle), Backlog-Tabellen-
  Updates (R8-Notiz: „Bing-Runner existiert, Fallback-Auto-Switch
  bleibt offen"), Problemchronik falls neue Funde.
- `README.md`: Betrieb (neue Tools/Skripte, engines-Param-Doku).
- `next.md`: R8-Zeile präzisieren (Bing vorhanden → Rest ist
  Interface/Fallback/Cooldowns).
- `docs/archive/`: Plan hierher, wenn alles erledigt.
- Abschluss-Smoke: `tools/test-triple-parallel.ts` +
  `tools/smoke-ddg-ai.ts` + `npm run check` grün; Commit-Serie pro
  Teil (A0–A4, B0–B3, C) wie bei V1–V8.

---

## Reihenfolge & Abhängigkeiten

```
A0 (Bing-Probe) ──→ A1 (Typen/Generalisierung) ──→ A2 (Kernel+Fixture)
                                                        │
B0 (DDG-AI-Probe) ──────────────────────────────┐        ▼
                                                │   A3 (bing.ts + search.ts)
                                                │        │
                                                ▼        ▼
                                            B1 (ddgAi.ts)  A4 (Extension)
                                                │        │
                                                ▼        ▼
                                            B2 (pi_ai_search)
                                                │
                                                ▼
                                            B3 (Tests) ──→ C (Doku/Smoke)
```

A und B sind unabhängig parallelisierbar (verschiedene Dateien;
Kreuzung nur in `types.ts` + Extension — dort A zuerst committen).

## Offene Entscheidungen (in den Probes B0/A0 zu klären)

| # | Frage | Wirkung |
|---|---|---|
| 1 | Bing: `count`/Pagination-Verhalten auf Seite 1 | A3 numResults-Mapping |
| 2 | Bing: Consent-Banner im Profil? | A3 handleConsentPage ja/nein |
| 3 | Bing: Zeitfilter-Param-Form (ez1–ez5 vs. qft) | A3 timeRange-Mapping |
| 4 | DDG AI: Assist-Quote im Probe-Set | B1 Primär vs. Duck.ai primär |
| 5 | Duck.ai: Finish-Signal der Streaming-Antwort | B1 Poll-Logik |
| 6 | DDG AI: Anomaly-Challenge-Häufigkeit auf duckduckgo.com (JS-SERP) | B1 Graceful-Degrade-Schärfe |

## Risiken

- **DDG-Challenge auf duckduckgo.com**: der html-Endpoint war
  IP-adressiert gedrosselt; die JS-Seite könnte es auch sein →
  Canary + Teilergebnis wie DDG;Broker-Stealth-Profil hilft.
- **DuckAssist-Deckung**: nicht jede Query bekommt ein Assist-Modul
  → bewusst als „nicht gefunden"-Teilergebnis (analog Google:
  „nicht jede Query hat eine AI Overview"), NICHT als Fehler.
- **Bing-Ad-Blöcke**: `b_algo` enthält Ad-Nebel → Ad-Filter im
  Kernel (stats.ads zählt mit).
- **Referenz-Verallgemeinerung** (A1) ist der einzige bestehende
  Code-Pfad, den neue Engines anfassen → Testabdeckung in
  `engines.test.ts` VOR A2 sichern.