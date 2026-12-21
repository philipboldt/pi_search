# pi_search

Websuche für [Pi](https://github.com/earendil-works/pi-coding-agent): Google-Suchergebnisse
(Top-Treffer als JSON-Struktur) **plus** die Zusammenfassung aus der Google-KI-Suche
(AI Overview) – gesteuert über einen **echten Chrome** (Standard headless=new;
`GOOGLESEARCH_HEADLESS=0` schaltet auf headed) mit eigenem persistentem Profil.

**Status:** Pipeline läuft end-to-end durch – Broker-Daemon (warmer Chrome) →
Direkt-URL oder Warmup+Tippen (je nach `stealth`-Modus) → Consent-Modal →
SERP → Parser → Snapshot, **ohne Captcha**. **Latency-Arbeit abgeschlossen
(L1–L8):** Warm **p50 4,2 s / p95 9,3 s** (Ziel ≤ 10/15 s) und **18 parallele
Suchen in 32,2 s** (Bundesliga-Validierung: 18/18). SERP-Snapshots
eröglichen Parser-/DOM-Analyse komplett offline. **Headless-Arbeit H1–H4
abgeschlossen:** Headless-Modus gehärtet (`GOOGLESEARCH_HEADLESS=1` /`npm run broker -- --headless`) und validiert (36/36 Validator, 0 Captcha,
Fingerprint ≙ headed) — seit R2 ist Headless der **Default** (Opt-out:
`GOOGLESEARCH_HEADLESS=0` → headed; s. [`docs/headless-analysis.md`](docs/headless-analysis.md)).

**Workflow-Regeln:** Vor jedem Commit `npm run lint`, `npm run typecheck` und
`npm test` laufen lassen (alles muss grün sein); DOM-/Parser-Änderungen zuerst
offline gegen einen Snapshot validieren (`npm run test:offline`), erst dann
einen Live-Besuch gegen Google verbrauchen.

## Was es tut

- **`pi_search`** – googelt einen Begriff und liefert:
  - die besten Treffer (Standard: **10**, max. 10) als JSON mit `title`, `url`, `snippet`
  - die **KI-Zusammenfassung** (`aiSummary`) von der Suchseite
  - optional **Parallele-Engines**: `engines: ["google", "duckduckgo"]` fährt
  DuckDuckGo zusätzlich/parallel (s. Abschnitt *Parallele Engines*)
- **`pi_ai_search`** – fragt nur die Google-KI-Zusammenfassung (AI Overview) zu einem Prompt ab
- **`/psearch <query> [+ddg] [+ddg-only]`** – Shortcut-Command in Pi
  (`+ddg`/`+both` = google+duckduckgo parallel, `+ddg-only` = nur DuckDuckGo)
- **`/cache list | clear`** – Such-Cache ansehen oder zurücksetzen

Beide Tools stehen in Pi als Custom Tools zur Verfügung und können vom Agenten
autonom aufgerufen werden. Pi-native Integration (docs/extensions.md):

- Broker-first-Architektur: jede Suche bekommt eine **eigene Page** im warmen
  Broker-Context (CDP) – parallele Tool-Calls stören sich nicht mehr
  (früher: globaler Browser-Mutex gegen leeres SERP-Parsing)
- `outputSchema`/`structuredContent` – strukturiertes `SearchResponse` für Skripte
- Tool-Parameter `stealth`: `"balanced"` (Standard) = Direkt-URL `/search?q=…`
  als Primärpfad (Consent ggf. auf der SERP-Seite), `"human"` = wie bisher
  Startseite laden + Query eintippen (Notausgang bei Interstitials)
- Tool-Parameter `deadlineMs`: Gesamt-Budget der Suche (Standard 15000 ms);
  Phasen werden auf das Rest-Budget geklemmt, bei Überschreitung kommt ein
  **Teilergebnis mit Status-Note** statt eines Wurfs
- Fehler kommen als `isError: true` + Grund zurück (Captcha/Parser), nicht als throw
- `signal`/`onProgress` – Esc-Abbruch + Fortschritt („SERP scrollen…“) in der Tool-UI
- `renderCall`/`renderResult` – kompakte TUI-Anzeige mit KI-Zusammenfassungs-Badge

Architektur, DOM-/Google-Wissen und Problemchronik: [`project.md`](project.md).

## Architektur

```
.pi/extensions/
  pi-search.ts   Pi-Extension: registriert die Tools (Verdrahtungs-
                     Schicht: Tools/Commands/Renderer)
  lib/schemas.ts     TypeBox-Schemas + /psearch-Flagparser (aus
                     pi-search.ts herausgezogen, Parität zu src/types.ts)
src/
  config.ts        Typisierte, validierte Env-Config (GOOGLESEARCH_HOME /
                   PROFILE / CDP_PORT / HEADLESS); beim Modul-Load geparst,
                   gefroren exportiert
  paths.ts         Pfad-Anker aus config: Paket-Wurzel statt cwd (Profil,
                   Cache, Artefakte) – überlebt die globale Installation
                   in ~/.pi/agent/extensions/
  log.ts           Telemetrie-Log (.cache/search.log, Rotation ~1 MB) – ersetzt
                   console.error: die Extension läuft IM Pi-TUI-Prozess, stderr
                   würde die TUI-Darstellung übermalen
  state.ts         Modul-State (R6): Cold-Start-Flag, Shutdown-Hook-Registration,
                   Idle-Timer-Handle – mit Test-Reset-Semantik
  broker.ts        CDP-Broker-Library: ensureBroker() (Spawn + Health-Poll),
                   connectToBrokerBrowser() (connectOverCDP + Stealth pro
                   Client), Port-File .profile/cdp.json, stopBroker()
  browser.ts       Chrome-Verwaltung: broker-first (Connect-Singleton),
                   Local-Launch als Fallback, Idle-Disconnect, Consent-Modal,
                   Profil-Warmup (Browser-Mutex nur noch für aiSearch)
  search.ts        Orchestrator: Phasen cache → connect → warmup → navigate →
                   serp-wait → scroll → extract → goto → snapshot; hält die
                   Phasen-Verdrahtung (Timings, step/Abbruch), das Fachwissen
                   liegt in den Modulen darunter
  status.ts        SSOT der Status-Semantik: GOTO_DEFERRED_NOTE_RE,
                   classifyStatus(), Cache-Hit-Glättung, Note-Builder
                   (deferred/unresolved/dropped/canary/deadline) —
                   browser-frei, von engines/persist/search genutzt
  goto.ts          Goto-/Treffer-Mapping: mapParsedResults (Q1),
                   phase1CandidateHrefs (Q2-Scope), Goto-Phase-1-
                   Orchestrierung (resolveGotoPhase) — browser-frei
  dedupe.ts        Domain-Dedupe (Q1): max. 2 Treffer pro Domain, vor dem
                   numResults-Slice
  lifecycle.ts     Lifecycle-Einstiegsschicht für CLI-/Tool-Runner:
                   registerShutdownHooks(), Re-Export von
                   waitForDeferredResolutions()/getDeferredStats()
  runtime.ts       Browser-/playwright-freie Laufzeit-Helfer: sleep(ms,
                   signal), raceAbort(), makeStep()-Factory (einheitliches
                   onProgress+signal-Muster)
  engines.ts       Parallele Engine-Orchestrierung (D2): parseEngines()
                   (Default ["google"], Dedupe/Filter) + orchestrateEngines()
                   (Promise.allSettled, Sektions-Merge, Referenz-/Degrade-
                   Regeln — browser-frei, mit Stub-Runnern testbar)
  provider.ts      SearchProvider-Interface + Provider-Plan (Cooldown-Skips)
                   + Fallback-Kette (R8): classifyFallback()/runFallbackChain()
                   (bing → duckduckgo), Gewichte — browser-frei
  health.ts        Engine-Health-Cooldowns (R8): Failure-Zählung pro Engine
                   (generisch 2 / google 6 → 10 min Cooldown), Persistenz
                   `.cache/engine-health.json` — browser-frei
  consensus.ts     Consensus-Ranking (R8): Engine-Sektionen per canonicalUrl
                   mergen, Score = Gewichtssumme + Consensus-Bonus,
                   foundIn je Treffer — browser-frei
  pagination.ts    SERP-Pagination (R6): ?start=10/20-Loop mit Budget-Regel,
                   URL-Dedupe und Page-2+-Degrade — browser-frei
  urls.ts          URL-Normalisierung (canonicalUrl) für Dedupe (R6/R8)
  duckduckgo.ts    DDG-Engine: duckDuckGoSearch() — eigener Page auf
                   html.duckduckgo.com/html/, Klartext-Ziel-URLs (uddg-Decode
                   im Parser), eigener PhaseTracker mit `ddg-`-Präfix
  ddgDom.ts        DDG-DOM-Extraktion (erasable TS, page.evaluate-Kernel wie
                   parserDom.ts): .result-Blöcke → Titel/URL/Snippet,
                   Ad-Warenerkennung (result--ad/Badge), Selector-Canary
  deadline.ts      Hard-Deadline-Controller: Rest-Budget, Phase-Caps,
                   cutPhase-Note (Teilergebnis statt Wurf)
  phases.ts        Latency-Profiling (PhaseTracker → phaseTimings/wallTimeMs)
  deferred.ts      Deferred-Job-Registry (Hintergrund-Auflösung + Stats)
  navigate.ts      Navigation zur Ergebnis-Seite (Stealth-Modi: Direkt-URL vs.
                   Startseite+Tippen) + Captcha-Recovery-Ladder
  serp.ts          SERP-Readiness-Poll, Scroll-Fastpath (Lazy-Loading),
                   Renderbarkeits-Check der (Direkt-)Ergebnis-Seite
  domKernel.ts     DOM-Evaluate-Kernel: gemeinsame Konventionen der
                   page.evaluate-Kernel (erasable TS) + __name-Scrub (SSOT
                   für parser.ts/parserDom.ts/ddgDom.ts) — selbst nie
                   evaluate-serialisiert
  resolveGoto.ts   /goto-CAES-Auflösung node-seitig: Phase 1
                   (resolveGotoTargets) + Runden-/Mop-Up-Logik (resolveDeferred)
  aiSearch.ts      nur die KI-Zusammenfassung
  parser.ts        typsichere Oberfläche der DOM-Extraktion (__name-Scrub
                   via domKernel.ts)
  parserDom.ts     DOM-Extraktion (erasable TS, R4 – damit page.evaluate() sie
                   sauber serialisiert, Konvention via domKernel.ts).
                   Zwei Layout-Pässe: aktuelles SERP
                   (div.yuRUbf + a[jsname=UWckNb] + Snippet-Zelle .VwiC3b,
                   Sitelinks exclusion) mit Fallback auf den alten Anker-Scan;
                   URL-Auflösung direkt → /url?q= → /goto-CAES-Blob →
                   cite-Brotkrume (…-Segmente) → Domain
  persist.ts       SERP-Snapshots (.cache/google/) + Response-Cache (LRU 100)
                   + upgradeSnapshot() (Deferred-Upgrade des Cache-JSON)
  rateLimit.ts     8–25 s-Abstand, NUR bei Cold-Start (Broker-Spawn/Fallback)
  human.ts         menschliche Anmutung (zufällige Viewports, Scroll-Kurven,
                   Pausen, Maus-Approach, Tippen Zeichen für Zeichen)
  stealth.ts       Init-Script + Launch-Args/-Optionen (headless/headed,
                   navigator.webdriver, chrome-APIs, plugins, languages,
                   vendor, permissions, Accept-Language)
  captcha.ts       Captcha-Erkennung + menschliche Checkbox-Lösung
  diagnostics.ts   Screenshot + URL/HTML bei Suchfehlern (test-artifacts/)
  errors.ts        CaptchaError / GoogleSearchError
tools/
  broker.ts         CDP-Broker-Daemon (npm run broker): hält den Chrome
  cache.ts          npm run cache:list / cache:clear
  bench-latency.ts  Latenz-Bench: Phasen-Breakdown p50/p95 (npm run
                    bench:latency, --samples/--cold/--parallel/--deadline)
  install-extension.ts  globale Installation (Eintrag in ~/.pi/agent/settings.json)
  test-parallel.ts  Live-Regression: zwei parallele Suchen (npm run test:parallel)
  test-ddg-parallel.ts  Live-Test der parallelen Engines: google+duckduckgo
                   gleichzeitig (npm run test:ddg-parallel) — Abschluss-Test
                   des DDG-Plans („Titanic cast Leonardo DiCaprio")
  validate-bundesliga.ts  Live-Validierung: 1 News-Suche pro Bundesliga-Team –
                Parallel-Default (18 staggered à 1,5 s, --stagger <ms>),
                --serial für Legacy; Wall-Time + via-Verteilung first-pass
                vs. post-deferred (npm run validate:bundesliga)
  smoke-q3-freshness.ts  Q3-Freshness-Smoke (tools/run-agent.sh + watch-agent.mjs:
                Agent-Runner-Harness)
test/
  config.test.ts    Env-Parsing: Defaults, Overrides, Port-Grenzen (headless)
  deadline.test.ts  Deadline-Controller: Budget, Phase-Caps, cutPhase (headless)
  state.test.ts     Modul-State: Reset-Semantik (headless)
  parser.test.ts    Unit-Tests gegen HTML-Fixtures (headless)
  ddg.test.ts       DDG-Parser gegen echtes DDG-SERP-HTML-Fixture (headless)
  engines.test.ts   Engine-Orchestrierung: parseEngines + orchestrateEngines
                   mit Stub-Runnern (headless)
  status.test.ts    Status-Semantik: Regex-Matching, deferred-only → ok,
                   Glättung (headless)
  runtime.test.ts   sleep/raceAbort/step-Abbruch (headless)
  goto-phase.test.ts  Goto-Phase-1-Scope + resolveGotoPhase (headless)
  cache-hit.test.ts Cache-Hit-Slice/Glättung (headless)
  search-quality.test.ts  Q1: Mapping, Dedupe, numResults-Cap (headless)
  q2-deferred-honesty.test.ts  Q2: Deferred-Honesty, Status-Klassifizierung
                   (headless)
  query-filters.test.ts  Query-Filter (timeRange etc.) (headless)
  broker.test.ts    Broker-Unit-Tests (Port-Env, Port-File, Health) (headless)
  persist-upgrade.test.ts  upgradeSnapshot: URL-Upgrade + Note-Korrektur (headless)
  lock.test.ts      Browser-Mutex-Serialisierung (mit aiSearch)
  human.test.ts     Unit-Tests der menschlichen Anmutung (headless)
  stealth.test.ts   Fingerprint-Verifikation (webdriver, plugins, chrome-APIs)
  live.ts           Live-Smoke-Test gegen echtes google.com (+ Wall-Time,
                Deferred-Count)
  offline.ts        Parser gegen gespeicherte Snapshots (ohne Google)
  debug-dom.ts      DOM-Struktur-Diagnose (offline-first, --live erzwingt)
```

Schicht-Historie (Pläne, abgeschlossen → [`docs/archive/`](docs/archive/)):
[`plan-refactoring.md`](docs/archive/plan-refactoring.md)
(R1–R7: tsconfig-Modernisierung, config.ts, search.ts-Split,
parserDom.js→.ts, type-aware ESLint, state.ts, Polish),
[`plan-latency.md`](docs/archive/plan-latency.md) (L1–L8),
[`plan-headless.md`](docs/archive/plan-headless.md) (H1–H4),
[`plan-ddg-parallel.md`](docs/archive/plan-ddg-parallel.md) (D1–D3: DuckDuckGo
als parallele Zusatz-Engine),
[`plan-search-quality.md`](docs/archive/plan-search-quality.md) (Q1–Q3) und der
Folge-Plan [`plan-refactor-v2.md`](plan-refactor-v2.md) (V1–V8,
Struktur-Nachzug — erledigt, gemergt). Verzeichnis: [`docs/index.md`](docs/index.md).

## Setup

```bash
npm install
npx playwright install chromium   # nur für die headless Tests nötig
```

Die Extension wird von Pi automatisch unter `.pi/extensions/` gefunden
(bzw. nach `C:/Users/phili/pi_search` als ProjektVerzeichnis starten oder die
Datei nach `~/.pi/agent/extensions/` kopieren).

## Nutzung

### In Pi (empfohlen)

```
/psearch Playwright Tutorial
/psearch Titanic cast Leonardo DiCaprio +ddg   # google + duckduckgo parallel
```

oder der Agent ruft das Tool `pi_search` mit `{"query": "..."}` (bzw.
`{"query": "...", "engines": ["google", "duckduckgo"]}`) auf.

### Kommandozeile

```bash
npm run test:live                 # feste Demo-Suche (sichtbarer Chrome)
npm run test:live "Deine Anfrage"
npm run test:offline              # Parser gegen gespeicherten Snapshot (headless)
npm run test:ddg-parallel         # Live: google+duckduckgo parallel (Abschluss-Test)
npm run validate:bundesliga       # Live: 18 Team-Suchen parallel (--serial, --stagger <ms>)
npm run broker                    # CDP-Broker-Daemon manuell starten (:9333)
npm run broker -- --headless      # Broker headless (setzt GOOGLESEARCH_HEADLESS=1)
GOOGLESEARCH_HEADLESS=0 npm run test:live   # beliebiger Pfad: Env-Variable
                                  # schaltet sharedLaunchOptions() auf headed
                                  # (Default ist headless=new)
npm run debug:dom -- "query"      # DOM-Diagnose (offline, --live = echt)
npm run bench:latency             # Latenz-Bench: Phasen-Breakdown p50/p95
                                  # (--samples N, --cold, --parallel, --deadline MS)
```

## Parallele Engines (google + duckduckgo + bing)

`pi_search` kann neben Google auch **DuckDuckGo** (D1/D2,
[`docs/archive/plan-ddg-parallel.md`](docs/archive/plan-ddg-parallel.md))
und **Bing** (A0–A4,
[`docs/archive/plan-bing-ddg-ai.md`](docs/archive/plan-bing-ddg-ai.md))
fahren: DDG hat keine offizielle Web-Search-API, deshalb
fährt `src/duckduckgo.ts` einen zweiten Page auf `html.duckduckgo.com/html/`
im selben warmen Browser und parst das serverseitige DOM (`src/ddgDom.ts`,
Ad-Warenerkennung, Klartext-URLs aus uddg-Redirects). Bing fährt
`src/bing.ts` auf `bing.com/search` — immer mit `count=30` im Query-Param
(umgeht den Cloudflare-Turnstile-Interstitial; `src/bingDom.ts` parst
`li.b_algo`-Blöcke und dekodiert die `ck/a`-Redirect-Wrapper der Treffer).
Bing serviert für manche Queries außerdem **Filler-SERPs** (korrekter Titel,
fremde Treffer — load-abhängig, s. [`docs/archive/plan-bing-repair.md`](docs/archive/plan-bing-repair.md)):
der Quality-Guard `src/serp-quality.ts` erkennt sie (≤ 1/3 der Top-3-Titel
ohne Query-Bezug → Note `bing: Filler-SERP erkannt` → Status `degraded` +
Health-Failure), und `src/bing.ts` fährt bei erkannten Fillern **einen
Retry mit `&qs=ns`** (einziger belegter Kipp; nur wenn die Rest-Deadline
≥ 12 s beträgt — sonst bleibt die Filler-Note stehen und der Fallback
(Paging → DuckDuckGo) übernimmt).
Die Orchestrierung (`src/engines.ts`) fährt alle konfigurierten Engines
parallel via `Promise.allSettled` — je eigener Page, shared Deadline,
Graceful Degrade.

**Parameter** (Tool + `googleSearch()`-Option):

```ts
engines?: ("google" | "duckduckgo" | "bing")[]   // Default/fehlend: ["google"]
// ["google", "duckduckgo", "bing"] = alle drei Läufe parallel (Test-/Vergleichszwecke)
```

**Antwort-Form** (additiv, alt-kompatibel): Top-Level `results`/`aiSummary`/
`status` bleiben die Referenz-Sektion (Google, bzw. DDG/Bing bei `*-only`),
dazu optional eine Sektion pro tatsachlich gefahrener Engine:

```ts
engines?: {
  google?: { results, aiSummary?, status, phaseTimings, wallTimeMs };
  duckduckgo?: { results, status, phaseTimings, wallTimeMs };  // ohne aiSummary
  bing?: { results, status, phaseTimings, wallTimeMs };        // ohne aiSummary
}
```

DuckDuckGo und Bing liefern **keine** KI-Zusammenfassung — nur die
google-Sektion hat `aiSummary`. Fallt eine Engine aus (Adwall/Parser-Drift),
bleibt die übrige Referenz mit Status-Note `"<engine>: <Grund>"` (level
`degraded`) stehen. Cache: alle Sektionen liegen im selben Snapshot
(24-h-TTL gilt für die komplette Response).

**Beispiel-Aufruf** (Tool):

```json
{
  "query": "Titanic cast Leonardo DiCaprio",
  "engines": ["google", "duckduckgo", "bing"],
  "numResults": 10
}
```

**`/psearch`-Syntax** (Engine-Flags als eigene Wörter, case-insensitive):

```
/psearch <query>              # wie bisher (nur google)
/psearch <query> +ddg         # google + duckduckgo parallel (+both = Alias)
/psearch <query> +ddg-only    # nur duckduckgo (DDG wird Referenz-Sektion)
/psearch <query> +bing        # google + bing parallel
/psearch <query> +bing-only   # nur bing (Bing wird Referenz-Sektion)
/psearch <query> +all         # google + duckduckgo + bing parallel
/psearch <query> +google      # No-Op (Explizit-Schreibweise von Default)
```

Der Command reportet bei Engine-Flags zusätzlich pro Engine Trefferanzahl,
Wall-Time und Status.

**Live-Tests** (Abschluss-Tests der Engine-Pläne):

```bash
npm run test:ddg-parallel      # Default-Query: „Titanic cast Leonardo DiCaprio"
npx tsx tools/test-ddg-parallel.ts "Deine Anfrage" [--cache <ms>]
npm run test:triple-parallel   # google + duckduckgo + bing parallel
npx tsx tools/test-triple-parallel.ts "Deine Anfrage" [--cache <ms>]
```

## Pagination, Fallback & Consensus (R6/R8)

Drei additiv geschaltete Bausteine (Plan:
[`docs/archive/plan-r6-r8.md`](docs/archive/plan-r6-r8.md)), Defaults bleiben
rückwärtskompatibel:

**Pagination (R6)** — Google rendert ~10 Treffer/Seite und ignoriert `num`;
`pages: 2` lädt die Folge-Seite per `?start=10` auf derselben Page (Stride 10,
`pages` 1–3, Default 1 = Opt-in):

```ts
pages?: number   // 1–3; >1 = ?start=10/20-Folge-Seiten (Google-only)
```

- **URL-Dedupe über Seiten** via `canonicalUrl()` (`src/urls.ts`; www-/
  Trailing-Slash-Varianten zählen einmal; URL-lose Treffer bleiben erhalten)
- **Budget-Regel**: nächste Seite nur attempted, wenn Rest-Budget ≥ 2 s
  (`PAGE_BUDGET_FLOOR_MS`) — sonst Teilergebnis mit Status-Note
- **Degrade statt Wurf**: Page-2+-Fehler (Wall/Captcha/leere Seite) wird zur
  Status-Note `pagination: Seite <n> fehlgeschlagen (<Grund>)`; DDG/Bing
  bleiben Seite-1-only
- Empfehlung im Tool-Guideline: `pages: 2`, wenn `numResults > 10`

**Fallback-Auto-Switch + Engine-Health-Cooldowns (R8)** — fällt die
Referenz-Engine aus (google wirft — Captcha/Wall — oder liefert 0 Treffer/
Selector-Drift), läuft die Fallback-Kette **bing → duckduckgo** im Rest-Budget;
der erste Nachlauf mit ≥1 Treffer wird neue Referenz (Status-Note
`fallback: <ref> → <new> (<Grund>)` statt Wurf; eine Sektion mit Treffern
wird ohne zweiten Lauf promoted):

```ts
fallback?: boolean   // Default: true, wenn google konfiguriert;
                     // false = bisheriger harter Wurf-Pfad (Vergleichsläufe)
```

Jede Engine-Fahrt (Parallellauf UND Nachlauf) wird per `runProvider()`
health-recorded: Wurf oder 0 Treffer/Drift → Failure (reine Deferred-Notes
zählen nicht); Threshold erreicht (generisch 2, google 6) → 10-min-Cooldown,
Cooldown-übersprungene Engines werden vor dem Lauf geskippt (Status-Note
`engine-health: <id> im Cooldown übersprungen`). Persistenz:
`.cache/engine-health.json` überlebt Pi-Neustarts (`.cache/` ist gitignored).

**Consensus-Ranking (R8)** — `ranking: 'consensus'` merged die
Engine-Sektionen zu einer konsensus-gewichteten Top-Level-Liste:

```ts
ranking?: "reference" | "consensus"   // Default "reference"
```

- Bucket per `canonicalUrl()`; Score = Gewichtssumme (google 10 / bing 3 /
  ddg 2) + Consensus-Bonus `(n−1)×2` — multi-engine-Treffer rutschen nach vorn
- Domain-Cap (max. 2/Domain) als Reorder-Pass NACH dem Scoring
- Jeder Treffer trägt `foundIn: EngineId[]`; stabilster Tiebreak
  google > bing > duckduckgo; die Per-Engine-Sektionen bleiben unverändert

**`/psearch`-Flags** (ergänzend zur Engine-Syntax):

```
/psearch <query> +page2        # SERP-Seite 2 (?start=10), URL-Dedupe (R6)
/psearch <query> +page3        # SERP-Seite 3 (R6)
/psearch <query> +all +consensus   # konsensus-gewichtetes Top-Level-Ranking (R8)
/psearch <query> +all +nofallback  # Fallback-Auto-Switch aus — harter Wurf-Pfad (R8)
```

## DuckDuckGo-AI-Suche (`pi_ai_search`, engine: duckduckgo)

`pi_ai_search` hat einen `engine`-Parameter (`"google"` Standard |
`"duckduckgo"`); der Dispatch sitzt in der Extension-Schicht
([`docs/archive/plan-bing-ddg-ai.md`](docs/archive/plan-bing-ddg-ai.md),
B0–B2). Der DDG-Runner (`src/ddgAi.ts`) fährt DuckAssist als Primär-Quelle
(Antwort-Modul im JS-SERP, Poll auf `aria-busy`-Stabilität); bleibt die
Antwort leer (**Miss** — transitiv je Navigation, nicht query-
deterministisch), folgt ein Retry, dann der Duck.ai-Chat als Fallback.
Bleibt alles aus, kommt ein Teilergebnis mit `summary: null` + Fehlergrund
zurück (isError, kein Wurf). `language` wirkt nur für Google; die DDG-
Antwort ist Markdown-Text ohne Quellenliste.

```json
{
  "prompt": "Wie hoch ist der Mount Everest?",
  "engine": "duckduckgo"
}
```

Der TUI-Renderer zeigt den DDG-Pfad mit einem `×duckduckgo`-Badge.

```bash
npm run probe:ddg-ai            # Quellen-Probe: DuckAssist-Quote + Chat-Fallback
```

## CDP-Broker (warmer Chrome für alle Suchen)

Ein Daemon (`tools/broker.ts`, `npm run broker`) hält den Chrome
(`launchPersistentContext` + `--remote-debugging-port`, Default **9333**).
Suchen verbinden sich per `connectOverCDP()` heran – **jede Suche bekommt
eine eigene Page** im selben warmen Browser (18 parallele Suchen möglich).

- Port-File: `.profile/cdp.json` (`{port, pid, startedAt}`);
  Health: `GET http://127.0.0.1:9333/json/version`
- `ensureBroker()`: alive → URL (`cold:false`) : Spawn (detached) + Poll (`cold:true`)
- Port-Override: `GOOGLESEARCH_CDP_PORT`
- Idle-Close: 5 min ohne offene Client-Pages → Daemon schließt + Exit
- Client-seitig ist `closeBrowser()` ein **Disconnect** – der Daemon bleibt warm
- Fallback: ohne Broker (Chrome fehlt/Port belegt) launcht der eigene Prozess
  den Chrome lokal (alter Codepfad); Rate-Limit greift dann wieder
- Cold-Start = Daemon neu gespawned → `throttleSearch()` (8–25 s) nur dann;
  im Parallel-Runner ersetzt ein Stagger (1,5 s/Suche) das Limit

## SERP-Snapshots & Cache (`.cache/google/`)

Nach jeder Suche (und auch bei Fehlern) wird das **rohe Ergebnis-HTML** plus
die geparste Response unter `.cache/google/<query-slug>/<zeitstempel>.json|.html`
espeichert (gitignored, letzte 5 Snapshots pro Query, **max. 100 Queries**
gesamt – LRU nach letztem Zugriff/Speichern). Dadurch:

- **Parser/DOM-Analyse offline**: `npm run test:offline` und `npm run debug:dom`
  laufen headless gegen den Snapshot – kein zweiter Google-Besuch.
- **Response-Cache (Standard an, 24 h TTL)**: `googleSearch(query)` liefert
  eine gespeicherte Response ≤ 24 h alt direkt aus, **ohne Google-Besuch**.
  Überschreibbar per `cacheTtlMs` (ms); `0` = immer frisch suchen.
  Das Tool `pi_search` nimmt `cacheTtlMs` ebenfalls direkt an. Caveat: ein
  Consensus-Lauf (`ranking: 'consensus'`) speichert die gerankte Liste als
  Snapshot — der Cache-Hit liefert sie auch an spätere Referenz-Aufrufe
  derselben Query (Vergleichsläufe mit `cacheTtlMs: 0` fahren frisch).
- **Deferred-Upgrade**: waren bei einer Suche /goto-Tokens „gehalten“
  (Reifezeit ~60 s), löst ein Hintergrund-Job sie nach und schreibt die
  Deep-Links per `upgradeSnapshot()` ins Cache-JSON – der nächste Cache-Hit
  liefert die aufgelösten URLs (Best-effort: Jobs sterben bei Prozess-Exit,
  Runner awaiten `waitForDeferredResolutions()`).

Neben dem SERP-Cache liegt die **Telemetrie** in `.cache/search.log`:
`[goto]`-Outcomes (302/held/refused), Phasen-Summaries (`done 7/9 (+2 pending)`,
`deferred done …`), Rate-Limit- und Diagnose-Meldungen. Grund: Die Extension
läuft im Pi-TUI-Prozess – `console.error()` würde dort die TUI übermalen.

Cache-Befehle:

```bash
npm run cache:list    # alle gecachten Queries (LRU, Alter, Snapshot-Anzahl)
npm run cache:clear   # Cache komplett zurücksetzen (alle 100er-Slots frei)
```

In Pi zusätzlich als Command:

```
/cache list     # Stats der gecachten Queries
/cache clear    # Cache zurücksetzen
```

## Installation in Pi (global)

```bash
npm run install:extension   # trägt die Extension in ~/.pi/agent/settings.json ein
```

Der Eintrag unter `"extensions"` verweist direkt auf den Entwicklungspfad
(`.pi/extensions/pi-search.ts`) – kein Kopieren, kein Drift, und Pi
dedupliziert automatisch, wenn Pi direkt in diesem Repo gestartet wird.
Änderungen im Repo wirken nach Neustart bzw. `/reload`. Profil (`.profile/`)
und Cache (`.cache/`) liegen paket-verankert an der Repo-Wurzel
(`src/paths.ts`), nicht am Projekt-cwd – überschreibbar per
`GOOGLESEARCH_HOME`. Deinstallation: Eintrag aus `~/.pi/agent/settings.json` entfernen.

Ergebnis (JSON-Struktur):

```json
{
  "query": "Playwright Tutorial",
  "results": [
    { "position": 1, "title": "...", "url": "https://...", "snippet": "..." }
  ],
  "aiSummary": "… Zusammenfassung aus der Google-KI-Suche …",
  "searchedAt": "2025-12-12T18:00:00.000Z",
  "source": "google"
}
```

## Tests & Linting

```bash
npm run lint        # ESLint (Flat-Config: JS + TypeScript, tsx-Quellen)
npm run lint:fix    # ESLint mit Auto-Fix
npm run typecheck   # tsc --noEmit
npm test            # 130 Unit-Tests: Parser, DDG-Parser, Engine-Orchestrierung,
                    # Broker, Config, Deadline, State-Reset, Status-Semantik,
                    # Runtime-Helfer, Goto-Phase, Cache-Hit/-Upgrade,
                    # Suchqualität (Q1/Q2), menschliche Anmutung,
                    # Stealth-Fingerprints (alle headless)
npm run check       # lint + typecheck (beide tsconfigs) + test + test:offline
```

Domänen-Reihenfolge vor einem Commit:

```bash
npm run test:offline   # Parser gegen gespeicherten Snapshot (kein Google-Besuch)
npm run test:live      # erst jetzt echter Besuch gegen google.com
```

## CI

`.github/workflows/check.yml` fährt `npm run check` bei jedem Push/PR auf
`master` (Node 22, `npm ci` aus `package-lock.json`, ohne Browser-Lane).
`.github/workflows/validate-bundesliga.yml` ist manuell ausgelöst
(`workflow_dispatch`, optional `--stagger`/`--serial`), installiert Chrome
per Playwright und fährt die 18-Team-Validierung headless
(`GOOGLESEARCH_HEADLESS=1`) — der Report landet als Workflow-Artefakt.

## Anti-Erkennung (Was Google „menschlich" findet)

Angelehnt an die Evasions-Module von puppeteer-extra-plugin-stealth /
playwright-stealth, adaptiert für Playwright + Google:

1. **Navigations-Reihenfolge**: `stealth: "balanced"` (Standard) navigiert
   direkt auf `/search?q=…` (Consent ggf. auf der SERP-Seite behandelt);
   `stealth: "human"` bzw. Interstitial-Fallback fährt zuerst die
   google-Startseite an (Warmup, nur Cold-Profil) und tippt die Query ins
   Suchfeld (Zeichen für Zeichen mit Denk-Pausen).
2. **Stealth-Init-Script**: `navigator.webdriver → undefined`,
   `window.chrome`-Emulation (runtime/csi/loadTimes), plugins, languages,
   vendor `Google Inc.`, permissions-API, iframe-contentWindow.
3. **Launch-Flags**: `--disable-blink-features=AutomationControlled`,
   `--enable-automation` raus, Locale `de-DE`, `Accept-Language`-Header
   konsistent zur JS-Umgebung (Consistency-Checks).
4. **Menschliche Anmutung**: zufällige Viewports, Scroll-Kurven mit
   Abbremsen, Maus-Approach mit Jitter + RoH-Klicks (down/up),
   Consent-Modal wird wie von einem Besucher weggeklickt.
5. **Rate-Limit**: 8–25 s-Abstand nur bei Cold-Start (Broker-Spawn oder
   Local-Launch-Fallback); Warm-Suchen laufen ohne Throttle, parallele
   Suchen mit menschlichem Stagger (1,5 s Versatz pro Suche).
6. **Captcha-Recovery-Ladder**: bei Prüfaufforderung menschlicher
   Checkbox-Klick → ein Neustart → erst dann `CaptchaError`.
7. **Kein aggressives Spoofing**: WebGL/GPU/Media-Codecs bleiben echt
   (sichtbarer Chrome auf echter Hardware).
8. **Headless-Modus gehärtet** (H1–H4): `GOOGLESEARCH_HEADLESS=1` bzw.
   `npm run broker -- --headless` fährt Chrome headless — mit UA-Override
   ohne „HeadlessChrome"-Token (Playwright-Context-Option, `sec-ch-ua` zieht
   per Client-Hint-Metadata nach), `--window-size`, `DevToolsPrivacyUI`,
   `srgb`; WebGL bleibt echt (Betriebs-Notiz GPU-lose Server: s.
   `docs/headless-analysis.md` §4). H3-Judgment: **produktivreif** — seit R2
   der **Default-Modus** (headed via `GOOGLESEARCH_HEADLESS=0`).

**Grenzen**: IP-Reputation und TLS-Fingerprinting (JA4) liegen unterhalb
aller JS-Patches – bei blockierter IP hilft nur ein Netzwerkwechsel.

## Troubleshooting

**`CaptchaError` / „ungewöhnlicher Datenverkehr“ (google.com/sorry/…):**
Google blockiert temporär auf IP-Ebene (häufig bei VPN, geteilter/mobiler IP
oder instabiler Verbindung). options:
1. Später erneut versuchen – die Sperre ist meist temporär.
2. Netzwerk wechseln (z. B. Mobile-Hotspot statt VPN/öffentliches WLAN).
3. Auf die offiziellen APIs ausweichen (Custom Search JSON API / Gemini API).

Bei jedem Suchfehler legt das Tool einen Screenshot + URL **+ das rohe HTML**
in `test-artifacts/` ab (nur Diagnose, gitignored); das HTML landet zusätzlich
als Snapshot in `.cache/google/`, damit die Analyse offline geht.

## Hinweis zu den Nutzungsbedingungen

Automatisierter Zugriff auf Google kann gegen die Terms of Service verstoßen.
Für produktive/regulated Nutzung sind die offiziellen Alternativen
[Google Custom Search JSON API](https://developers.google.com/custom-search/v1/overview)
bzw. die Gemini API der saubere Weg.
