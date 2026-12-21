# project.md — Googlesearch

Intensive Projektdokumentation: Architektur, DOM-/Google-Wissen, Problemchronik,
Wettbewerbsrecherche und Learnings. Stand: Bing + DDG-AI (2026-12-20,
Bing als dritte Engine A0–A4, DuckDuckGo-AI-Suche B0–B2 — `plan-bing-ddg-ai.md`);
davor Doku-Triage V7 (2026-12-18, Modul-Tabelle auf V-Stand), Telemetrie-Log-
Fix (2026-12-14), Headless-Arbeit H1–H4 (2026-12-13), Latency-Arbeit L1–L8,
Broker-Architektur S1–S10 (`82f6377`).

---

## 1. Was ist Googlesearch?

Eine **Pi-Coding-Agent-Extension**, die Google-Suche und Google-KI-Suche über
einen **sichtbaren, echten Chrome** (Playwright, persistente Profile, Stealth)
antreibt — und die SERP im Browser parst. Kein API-Key, kein scrapingBee, kein
Headless-Fingerprint-Problem.

**Kernidee:** Google blockt vor allem *Headless-Browser* und *HTTP-Clients*,
nicht *Chrome*. Ein vollwertiges Chrome mit eigenem Profil, realistischer
Viewport-Größe, menschlichen Scroll-/Klick-Mustern und Warmup-Besuch der
Startseite verhält sich für Googles Bot-Erkennung wie ein normaler Nutzer.

**Zwei Werkzeuge** (Pi-Extension):

| Tool | Zweck |
|---|---|
| `pi_search` | Klassische Websuche: Titel, URL, Snippet (≥10 Treffer), optionale AI Overview |
| `pi_ai_search` | Nur die Google-KI-Zusammenfassung (AI Overview / KI-Übersicht) |

Dazu Slash-Commands `/psearch` (Suche auslösen) und `/cache` (Cache-Status).

---

## 2. Architektur

```
┌─────────────────────────────────────────────────────────────┐
│ .pi/extensions/pi-search.ts       (Pi-Einbindung)           │
│   pi_search / pi_ai_search / /psearch / /cache      │
└──────────────┬──────────────────────────────────────────────┘
               │
┌──────────────▼──────────────────────────────────────────────┐
│ src/search.ts        orchestriert einen kompletten Suchlauf │
│   Browser → Navigate → Parser → Deferred → Persist          │
│   (keine globalen Zustände; eine Page pro Suche)            │
└──────┬───────────────┬───────────────┬──────────────────────┘
       │               │               │
┌──────▼──────┐ ┌──────▼──────┐ ┌──────▼──────────────────────┐
│ parser.ts   │ │ persist.ts  │ │ browser.ts                  │
│ + parserDom │ │ Cache +     │ │ Broker-first:               │
│ .ts (DOM)   │ │ Snapshots + │ │  ensureBroker() → Daemon    │
└─────────────┘ │ upgradeSnp  │ │  → connectOverCDP()         │
                └─────────────┘ │ + Fallback: lokaler Launch  │
                                └──────┬──────────────────────┘
                                       │ connectOverCDP (Page pro Suche)
┌──────────────────────────────────────▼──────────────────────┐
│ CDP-Broker-Daemon  (tools/broker.ts + src/broker.ts)        │
│   hält den Chrome (launchPersistentContext + Stealth-Args,  │
│   Port-File .profile/cdp.json, Health :9333/json/version,   │
│   Idle-Close 5 min ohne Client-Pages)                       │
│   18 parallele Suchen = 18 Pages im selben warmen Browser   │
└─────────────────────────────────────────────────────────────┘
```

**Broker-first (S1–S3):** `getBrowserContext()` stellt den Broker sicher
(`ensureBroker()`: alive? → URL : detached Spawn + Poll bis Health-Endpoint)
und verbindet sich per `connectOverCDP()` heran — jeder Prozess bekommt eine
eigene Verbindung, jede Suche eine eigene **Page** im selben warmen Browser.
Ist der Broker nicht erreichbar/spawnbar (Chrome fehlt, Port belegt), greift
der alte Pfad: lokaler `launchPersistentContext` als Fallback (identische
Launch-Optionen via `sharedLaunchOptions()`, eigener Browser = Cold-Start).
`brokerWasCold()` steuert, ob `throttleSearch()` (8–25 s) überhaupt läuft.

### Module

| Datei | Aufgabe |
|---|---|
| `src/search.ts` | Orchestrator: ein kompletter Suchlauf — Broker-Verbindung (Page pro Suche, kein globaler Lock mehr), Navigation (`stealth: "balanced"` = Direkt-URL `/search?q=` als Primärpfad, `"human"` = Home + Tippen; `deadlineMs` = Gesamt-Budget mit Phasen-Caps + Teilergebnis bei Timeout), CAPTCHA-Wall, Parse, Persist, Cold-Start-Throttle, Deferred-Absprung, Diagnose-Artefakte bei Fehlern. Hält die Phasen-Verdrahtung (Timings via `phases.ts`, step/Abbruch via `runtime.ts`); Fachwissen liegt in den Modulen darunter (Status-Semantik → `status.ts`, Goto-Mapping → `goto.ts`, Deferred-Registry → `deferred.ts`, Lifecycle-Einstieg für Runner → `lifecycle.ts`) |
| `src/status.ts` | SSOT der Status-Semantik (V1): `GOTO_DEFERRED_NOTE_RE` (eine Quelle), `classifyStatus()`, Cache-Hit-Glättung (`smoothStatus`/`smoothEngines`), Note-Builder (deferred/unresolved/dropped/canary/deadline) — browser-frei, von `engines.ts`/`persist.ts`/`search.ts` genutzt |
| `src/goto.ts` | Goto-/Treffer-Mapping (V3): `mapParsedResults()` (Q1), `phase1CandidateHrefs()` (Q2-Scope), Goto-Phase-1-Orchestrierung (`resolveGotoPhase()`), `NUM_RESULTS_MAX`/`GOTO_PHASE1_CAP_MS` — browser-frei (Fetches bleiben in `resolveGoto.ts`) |
| `src/dedupe.ts` | Domain-Dedupe (Q1): max. 2 Treffer pro Domain, node-seitig im Mapping (nach Goto-Phase 1, vor dem numResults-Slice) |
| `src/lifecycle.ts` | Lifecycle-Einstiegsschicht für CLI-/Tool-Runner (V4): `registerShutdownHooks()`, Re-Export von `waitForDeferredResolutions()`/`getDeferredStats()` (Inhaber: `deferred.ts`) — `search.ts` ist reiner Such-Orchestrator |
| `src/runtime.ts` | Browser-/playwright-freie Laufzeit-Helfer (V5): `sleep(ms, signal)`, `raceAbort()`, `makeStep()`-Factory, `combinedSignal()` (aus `duckduckgo.ts` herausgezogen, A3) — die dreifach existierenden Rand-Duplikate (broker/resolveGoto/duckduckgo) laufen hier zusammen |
| `src/domKernel.ts` | DOM-Evaluate-Kernel (V6): gemeinsame Konventionen der page.evaluate-Kernel (erasable-only, **nur Funktions-Declarations** — Arrow-Funktionen bekommen in tsx ≥ 4.21 `__name`-Ausdrücke im Body, die der Scrub nicht trifft) + `__name`-Scrub als SSOT für `parser.ts`/`parserDom.ts`/`ddgDom.ts`/`bingDom.ts`/`ddgAiDom.ts` — selbst nie evaluate-serialisiert |
| `src/aiSearch.ts` | KI-Suche: Query als Prompt, Warten auf gestreamtes AI-Overview-Textende, >250 Zeichen. Der `engine`-Dispatch (`google` \| `duckduckgo`) sitzt in der Extension-Schicht (B2) |
| `src/engines.ts` | Parallele Engine-Orchestrierung (D2): `parseEngines()` + `orchestrateEngines()` (Promise.allSettled, Sektions-Merge, Referenz-/Degrade-Regeln); `EngineId` = `google` \| `duckduckgo` \| `bing` (A1) — browser-frei, mit Stub-Runnern testbar |
| `src/duckduckgo.ts` | DDG-Engine (D1): eigener Page auf `html.duckduckgo.com/html/`, eigener PhaseTracker mit `ddg-`-Präfix |
| `src/ddgDom.ts` | DDG-DOM-Extraktion (D1, erasable TS): `.result`-Blöcke, Ad-Warenerkennung, uddg-Decode |
| `src/bing.ts` | Bing-Engine (A3): eigener Page auf `bing.com/search`, **immer `count=30`** im Query-Param (umgeht den Cloudflare-Turnstile-Interstitial deterministisch; steuert NICHT die Trefferzahl — die Seite rendert immer 10 organisch), `mkt`/`setlang` aus `language`, Zeitfilter via `filters=ex1:"ezN"`, eigener PhaseTracker mit `bing-`-Präfix. Seit Bing-Filler-Reparatur: `runBingSerp()`/`loadBingSerpAttempt()`-Split (Page injizierbar), **qs=ns-Retry** bei erkannten Filler-SERPs (`bingQsNsRetryDecision()`, max 1 Retry, Floor `BING_RETRY_MIN_REMAINING_MS` = 12 s), Observable `qsNsRetry` am Response |
| `src/serp-quality.ts` | Bing-Filler-Guard (browser-frei): Query-Tokenizer (Umlaut-Expansion, Stoppwörter, Substring-Match für Komposita) + `isFillerSerp()` — Filler ⇔ ≤ 1/3 der Top-3-Titel treffen Query-Terme (s1-Daten: korrekte SERPs ≥ 2/3, Filler immer 0/3); Note-Pfad `bingDegradeNotes()` in `search.ts` → `ZERO_HIT_DRIFT_RE` → classifyFallback/Health |
| `src/bingDom.ts` | Bing-DOM-Extraktion (A2, erasable TS): `li.b_algo`-Blöcke (immer 10), Ad-/Algo-Filter (`data-isalc`, Ad-Badge), ck/a-Redirect-Decode (`u=a1`-Base64 → Ziel-URL; alle `h2 > a`-hrefs sind Redirect-Wrapper), Canary `li.b_algo` |
| `src/ddgAi.ts` | DuckDuckGo-AI-Suche (B1): DuckAssist-Antwort-Modul im JS-SERP als Primär-Quelle, Duck.ai-Chat als Fallback; Miss (leere Antwort) → ein Retry, dann Teilergebnis `summary: null` statt Wurf (isError mit Grund); 30-s-Deadline |
| `src/ddgAiDom.ts` | DDG-AI-DOM-Extraktion (B1, erasable TS): `[data-testid="duckassist-answer-content"]` (Busy-Semantik via `aria-busy`) + Assistant-Message-Selektoren für den Chat-Fallback; Poll-Kernel |
| `src/deadline.ts` | Hard-Deadline-Controller (L4): Rest-Budget, Phase-Caps, cutPhase-Note (Teilergebnis statt Wurf) |
| `src/phases.ts` | Latency-Profiling (L1): PhaseTracker → `phaseTimings`/`wallTimeMs` |
| `src/deferred.ts` | Deferred-Job-Registry: Hintergrund-Auflösung gehaltener /goto-Tokens + Stats |
| `src/navigate.ts` | Navigation zur Ergebnis-Seite (Stealth-Modi: Direkt-URL vs. Startseite+Tippen) + Captcha-Recovery-Ladder |
| `src/serp.ts` | SERP-Readiness-Poll, Scroll-Fastpath (L2), Renderbarkeits-Check |
| `src/parser.ts` | Parse-Orchestrierung: Aufruf des DOM-Kernels via `page.evaluate()` + Nachbearbeitung (`__name`-Scrub via `domKernel.ts`) |
| `src/parserDom.ts` | **Der SERP-Parser** (erasable TS seit R4, läuft *im Browser* via `page.evaluate`; Kernel-Konvention via `domKernel.ts`) |
| `src/resolveGoto.ts` | Node-seitige `/goto`-Auflösung (`redirect: "manual"` + Location-Header, Chrome-Profil-Cookies): Phase 1 `resolveGotoTargets()` (sofort-Fragen, 4 parallel, < 10 s) + `resolveDeferred()` (Runden-/Slack-/Mop-Up-Logik für gehaltene Tokens) |
| `src/browser.ts` | Browser-Lifecycle: **Broker-first** (`getBrowserContext()`: `ensureBroker()` → `connectOverCDP`, Connect-Singleton, `brokerWasCold()`-Flag), Fallback `launchPersistentContext`, Warmup (Homepage-Besuch, Scroll, Consent), Idle-Close 5 min (Client = Disconnect); Headless-Härtung (H2) läuft über `sharedLaunchOptions()` |
| `src/broker.ts` | CDP-Broker-Anbindung: Port-File `.profile/cdp.json`, Health-Check (`/json/version`), `ensureBroker()` (detached Spawn + `cold`-Flag), `connectToBrokerBrowser()` (Stealth-InitScript **pro Client**), `stopBroker()` |
| `tools/broker.ts` | **Der Daemon** (`npm run broker`): `launchPersistentContext` + `--remote-debugging-port`, Port-Precheck (Spawn-Race-Schutz), Idle-Close 5 min ohne Client-Pages, SIGTERM/Disconnect-Shutdown |
| `src/stealth.ts` | Launch-Args + Init-Script: `navigator.webdriver`, `window.chrome`-Emulation, plugins, languages, Permissions-API, `--disable-blink-features=AutomationControlled`; **Headless-Härtung (H2):** UA-Override ohne „HeadlessChrome"-Token (Playwright-Context-Option → `sec-ch-ua` zieht per Client-Hint-Metadata nach) + `--window-size` |
| `src/human.ts` | Viewport-Jitter (1280–1920 × 720–1080), Lesepausen, schrittweises Scrollen, Maus-Approach vor Klicks, Zeichen-für-Zeichen-Tippen |
| `src/captcha.ts` | `/sorry`-Erkennung + reCAPTCHA-Checkbox mit menschlicher Maus-Approach, Retry-Ladder |
| `src/rateLimit.ts` | Zufällige Sperrzeit 8–25 s (Anti-Frequency-Signatur) — **nur noch Cold-Start** (S3); den Versatz paralleler Suchen übernimmt der Runner per Stagger |
| `src/errors.ts` | `GoogleSearchError`, `CaptchaError`, `ProfileLockError` |
| `src/paths.ts` | Pfad-Anker: Paket-Root (nicht CWD!) + `GOOGLESEARCH_HOME`-Override — wichtig, weil die Extension global aus `~/.pi/agent/extensions/` laufen kann |
| `src/log.ts` | **Telemetrie-Log** `searchLog()` → `.cache/search.log` (Rotation ~1 MB, Fehler werden verschluckt). Ersetzt `console.error()` in `src/`: die Extension läuft **im Pi-TUI-Prozess**, stderr schreibt direkt ins Terminal und übermalt die TUI-Darstellung (u. a. der nach dem Tool-Return weiterlaufende Deferred-Job: `[goto] done 2/9 (+7 pending)`) |
| `src/persist.ts` | Cache-LRU (100 Queries): Snapshots (`.html` + `.json`) pro Query + Zeitstempel; TTL → identische Queries ohne Google-Besuch; `upgradeSnapshot()` schreibt Deferred-Erfolge (Deep-Links) später in ein Snapshot-JSON |
| `src/types.ts` | `SearchResponse`, `SearchResult` (+ `gotoHref`), Optionen |

### Zentrale Invarianten (bewusst so gebaut)

1. **`parserDom.ts` ist erasable TypeScript ohne externe Referenzen.**
   `page.evaluate()` serialisiert nur *diese eine Funktion*. Module-Scope-Helfer,
   TS-Transpilations-Reste (`__name`-Wrapping!) und Importe existieren in der
   Seite nicht. Die gemeinsame Kernel-Konvention (erasable-only, ein
   Kernel-Export pro Engine, `__name`-Scrub) ist in `src/domKernel.ts` SSOT.
   → `normText()`-Definition sitzt **innerhalb** des Kernel.
   → Der Kernel-Quelltext wird per `fn.toString()` gescrubt, bevor er in die
   Seite geht (`scrubKernel()`/`stripNameHelpers()` in `domKernel.ts`).
2. **Ein Browser-Profil = ein Nutzer.** Profil wird nie geteilt; den Aufbau
   schützt der Connect-Singleton + der Port-Precheck des Daemons (Spawn-Race).
   Zwei **Local-Launches** gegen dasselbe Profil scheitern weiter am
   `ProfileLockError` (Fallback-Pfad).
3. **Pfade verankern am Paket, nicht am CWD** (`paths.ts`), sonst bekommt jedes
   Projekt ein eigenes Profil + Cache.
4. **Der Browser bleibt warm** zwischen Suchen (Daemon-Idle-Close erst nach
   5 min ohne Client-Pages; Client-Idle-Timer = Disconnect, nicht Close),
   aber wird bei Fehlern explizit beendet — kein verwaister Chrome mit
   geblocktem Profil.
5. **Stealth-InitScript pro CDP-Client.** `connectOverCDP()` teilt
   Init-Scripts nicht zwischen Clients — `connectToBrokerBrowser()` (und der
   Runner beim Connect) fügt `stealthInitScript` selbst hinzu, sonst läuft
   das `navigator.webdriver`-Patching pro Verbindung nicht mit.
6. **Deferred-Resolution ist Best-effort.** Der Hintergrund-Job (Runden-Logik
   mit 400-s-Budget) stirbt mit dem Prozess — offene Cache-Upgrades gehen
   verloren. Runner (`validate:bundesliga`, `test/live.ts`) awaiten
   `waitForDeferredResolutions()`, bevor sie enden.

### Deferred-/goto-Auflösung (S4–S6)

Foreground = nur **Phase 1**; gehaltene Tokens wandern non-blocking in einen
Hintergrund-Job, der beim Erfolg das Cache-Snapshot-JSON upgradet:

```
Phase 1 (Foreground, < 10 s)              Hintergrund-Job (non-blocking)
──────────────────────────────            ────────────────────────────────────
/goto-Hrefs dedupen                      gehaltene Tokens (dueAt = im
  ├─ 302 + Location → Ziel                  Interstitial genanntes delay + Margin)
  ├─ Interstitial (delayMillis) ────►    Runden-Logik (max. 4 parallel, Slack
  ├─ Refusal (Location → /sorry)          ab Runde 2, Mop-Up, Budget 400 s)
  │   → cite-Fallback                     └─ onResolved(href, link)
  └─ sonst → cite-Fallback                upgradeSnapshot(jsonPath, resolutions)
Antwort SOFORT:                             → nächster Cache-Hit liefert
  gelöste Ziele (resolvedVia: "goto"),       Deep-Links (resolvedVia: "goto"
  cite-Fallback + Note „deferred"            im Cache-JSON)

Best-effort: der Job stirbt mit dem Prozess → offene Cache-Upgrades
verloren. Runner awaiten waitForDeferredResolutions() vor Exit.
```

**Telemetrie:** jeder `/goto`-Ask loggt sein Outcome, Phase 1 und der
Deferred-Job je eine Summary — seit 2026-12-14 nicht mehr per `console.error`
(TUI-Übermalung im Pi), sondern per `searchLog()` in `.cache/search.log`.

---

## 3. Suchablauf (Schritt für Schritt)

1. **Cache**: identische Query < TTL? → Snapshot aus `.cache/google/` zurück
   (inkl. ggf. von Deferred-Jobs nachgerüsteter Deep-Links).
2. **Verbindung**: `getBrowserContext()` — Broker-first (`ensureBroker()` →
   `connectOverCDP`, Connect-Singleton); Fallback: lokaler Launch.
3. **Rate-Limit (nur Cold-Start)**: 8–25 s Sperrzeit, wenn der Broker gerade
   erst gespawned wurde (oder der Fallback lief); Warm = kein Throttle, den
   Versatz paralleler Suchen übernimmt der Runner per Stagger.
4. **Page**: frisches Profil → **Warmup** (google.com-Homepage, Scroll, ggf.
   Consent-Klick, übersprungen wenn NID-Cookie vorhanden); dann neue Page.
5. **Navigation** zu `google.com/search?q=…&hl=de` (+ `num`-Parameter je nach
   Modus).
6. **Bot-Walls**: `isCaptchaUrl` / `/sorry` / reCAPTCHA-Frame → Erkennungs- +
   Löseversuch mit menschlicher Maus (mehrstufige Ladder).
7. **Parse**: `page.evaluate(extractResultsFromDom, …)` → rohes JSON
   (`results[]`, `aiOverview`), rohes HTML + JSON in den Cache.
8. **Deferred + Cleanup**: gehaltene `/goto`-Tokens wandern in den
   Hintergrund-Job (s. §2); Page schließen (Client-Disconnect, Daemon bleibt
   warm), Idle-Timer läuft weiter.

---

## 4. Parser v2 — das DOM-Wissen im Detail

Der Stand nach dem Rewrite (Commit `8d9e4ff`), ersetzt den Legacy-Parser
(Anker-Scan + Fetch-Heuristik + cite-Fallback).

### 4.1 Resultat-Block

```
div.wHYlTd.Ww4FFb.tF2Cxc[data-hveid]     ← ein Ergebnis-Block
└── div.yuRUbf                            ← URL/Titel-Gruppe (das Kern-Element)
    └── a[jsname="UWckNb"]                ← Title-Link
        ├── href="/goto?url=CAES…"        ← seit Juni 2026 (ggf. direkt)
        └── <cite>scrapfly.io › blog › …</cite>   ← Breadcrumb INSIDE dem <a>
└── div[data-sncf]                        ← Nachbarzelle
    └── div.VwiC3b                        ← Snippet
```

**Warum `yuRUbf`?**

- Lange stabile Google-klasse — identisch in praktisch **allen** Scraper-Ökosystemen
  (serpapi/google-scraper, crawl4ai, scrapingbypass/google-serp-scraper,
  web-agent-master). Sie war der eine Anker, an dem sich das gesamte Ökosystem
  aufgeängt hat.
- **Sitelinks/Sitelinks-to-sublinks tragen kein eigenes `yuRUbf`-Ergebnis-Icon**
  mit `data-sncf`-Snippetzelle → sie exclude-n sich *strukturell* statt per
  Text-Heuristik. Das war sonst früher eine Fehlerquelle
  ("Diese Seite übersetzen"-Müll im Snippet).
- `data-sncf` = "search natural/normal content feature"-Zelle: Snippet
  strukturell von Sitelinks/Translate-Links trennen.

### 4.2 URL-Auflösungs-Kette (Pro Ergebnis, in dieser Reihenfolge)

1. **Direkt-HREF**: `http(s)://…` → fertig.
2. **`/url?q=`** (Legacy-Redirect): dekodieren.
3. **`/goto?url=CAES…`** → **in-page fetch** mit `AbortSignal.timeout(8000)`,
   1 Retry, **max. 4 parallel** (`mapLimit`): Google löst den Redirect im
   Browser-Kontext auf (gleiche Cookies/Session wie die SERP — ein HTTP-Client
   von Node aus bekommt oft 302-Umwege oder Fehler).
4. **`cite`-Breadcrumb**: Domain-Pfade mit `…`-Mid-Segmenten
   (`https://scrapfly.io › ... › blocking`) → **nur noch der Origin**, sonst
   Trümmertreffer (`https://pypi.org/project` für `https://pypi.org/project/playwright`).

### 4.3 Text-Cleanup (Snippets, AI)

- Noise entfernen: `"PyPI PyPI · Diese Seite übersetzen"`, `"4 Kommentare ·
  vor 8 Monaten"`, Suffix-Muster like `" · translate"`.
- AI-Overview-Text beginnt historisch mit `": "` (Label-Leak) → trimmen.
- `normText()` normalisiert Whitespace/`&nbsp;`/Zwischenräume.

### 4.4 Pass 2 — Legacy-Fallback

Anker-Scan über die alte Heuristik, **nur wenn** Pass 1 nichts liefert.
Begründung: Wenn Google das Layout wieder ändert, verlieren wir nicht alles,
sondern fallen wenigstens sauber zurück (statt auf 0 Treffer).

### 4.5 AI Overview

- Label-Erkennung (DE + EN): `Antwort des KI-Modus`, `Übersicht mit KI`,
  `AI Overview`, `KI-Übersicht`, `AI-Übersicht`, `KI-Zusammenfassung`.
- **Streaming-Gate**: Text muss >250 Zeichen sichtbar sein, bevor ausgewertet
  wird (die Antwort streamt in den ersten ~2–8 s herein; früher hat man
  halbe Sätze mitgenommen).
- Label-Bereinigung (`": "`-Prefix).

---

## 5. Problemchronik (Diagnosen → Fixes)

| # | Symptom | Diagnose | Fix |
|---|---|---|---|
| 1 | 2 von 9 Treffern lost, URL-Wehwehchen | Legacy-Parser: unguarded in-page fetch für `/goto` ohne Timeout/Retry; stille Fehler | Timeout 8 s, 1 Retry, Parallels-Cap 4 |
| 2 | Snippet-Sniffer: `"PyPI · Diese Seite übersetzen"`, `"4 Kommentare · vor 8 Monaten"` | Heuristik schnappte Translate-Links/Sitelinks-Zellen mit | Struktur-Parse über `yuRUbf` + `VwiC3b` statt Text-Heuristik |
| 3 | URL aus `<cite>`: `https://scrapfly.io › ... › blocking`, `https://pypi.org › project › playw…` | Google kürzt Breadcrumbs; `…` = unbekannte Mid-Segmente | Mid-`…` → nur Origin; cite nur noch letzte Instanz |
| 4 | AI Overview startet mit `": "` | Label-Node als Text mitgeredet | Trim/Label-Bereinigung |
| 5 | AI Overview sometimes leer/halb | Streaming nicht abgewartet | >250-Zeichen-Gate + Warten |
| 6 | `isGotoHref`False-Positive auf fremden Pfaden | Roher String-Vergleich | `new URL(raw, location.href).pathname === "/goto"` |
| 7 | Fixture lag nicht am echten DOM an | `<cite>` außerhalb des `<a>` geschrieben | Fix: `<cite>` muss **im Title-Anker** liegen (wie echtes Google-DOM) |
| 8 | Neue Bot-Wall: **"Verifying your request"** + Refresher | Google-Interstitial seit ~2025/26 (searchapi-Analyse): "ungewöhnlicher Datenverkehr", Lade-Animation + Reload | *Diagnostiziert + recherchiert* — Code-Handling s. Backlog §11 |
| 9 | Parser-DOM nur im Browser lauffähig | `page.evaluate` serialisiert nur die Funktion; TS-`__name`-Helper + Modül-Helfer fehlen in der Seite | `parserDom.js` plain, Helfer inline |
| 10 | **Zu langsam** (2026-12-13): 10–30 s+ pro Suche; 18 parallele Team-News-Suchen praktisch unmöglich | 3 Bottlenecks: ① `throttleSearch()` 8–25 s **pro** Suche + Browser-Launch pro Prozess, ② `resolveGoto` Phase 2 als Hold-Runden bis 400 s Budget, ③ `withBrowserLock` serialisiert **alle** Suchen global (×18) | **S1–S10**: CDP-Broker-Daemon (warm, Port-File `.profile/cdp.json`, Page pro Suche) + broker-first mit Local-Launch-Fallback + Throttle nur Cold-Start + Deferred `/goto` (Phase 1 foreground, Hintergrund-Job, `upgradeSnapshot`) + Parallel-Runner mit 1,5-s-Stagger → **~13–22 s/Search, 18/18 in ~40–50 s** |
| 11 | **`[goto] done 2/9…`-Zeilen übermalen die Pi-TUI** (2026-12-14) | Die Extension läuft **im Pi-TUI-Prozess**: `console.error()` aus `src/` schreibt direkt ins Terminal — auch der Deferred-Job, der nach Return des Tool-Calls weiterläuft | `src/log.ts`: `searchLog()` appendet Telemetrie (`[goto]`-Outcomes, Summaries, Rate-Limit, Diagnose) nach `.cache/search.log` (Rotation ~1 MB); alle `console.error`-Aufrufe in `src/` ersetzt |
| 12 | Bing-`?q=`-Navigationen landen **manchmal im Cloudflare-Turnstile-Interstitial** („Noch ein letzter Schritt"), der auch nach 40 s Warten nicht verschwindet (2026-12-20) | A0-Probe: Hürde ist URL-Shape-abhängig — der **`count=`-Param umgeht sie deterministisch** (0,2–0,4 s); `count` steuert übrigens NICHT die Trefferzahl (immer 10 organisch, egal `count=10`/`count=30`) | A3-Runner fährt jede Bing-Navigation mit `count=30` (`src/bing.ts`, Fixture + Unit-Tests) |
| 13 | DuckAssist-Antwort bleibt aus: 5/9 Proben-Fragen ohne Inhalt innerhalb 12 s; nach Retry ~1,1 s Antwort (2026-12-20) | B0-Probe: Miss ist **transitiv je Navigation** (A/B-Bucketing), nicht query-deterministisch — Retry traf 5/5 | B1: Pflicht-Retry bei Miss, dann Duck.ai-Chat-Fallback; bleibender Miss = Teilergebnis `summary: null` (isError mit Grund, kein Wurf) |
| 14 | **Bing-Filler-SERPs**: korrekter `doc.title`/`input[q]`, aber `li.b_algo`-Treffer ohne jeden Query-Bezug — Filler variiert **pro Ladung** (Adam & Eva Moden, Yahoo Mail, Maps, Porsche, Porn-Games …), status `ok` (2026-12-21) | Query-Klassifikationszustand serverseitig (Roulette über Query-Formen: `"Elon Musk News"` ✗ / `"Elon Musk news"` ✓); nicht filters/count/profil-abhängig; einziger belegter Kipp: **`qs=ns`** (Q2/Q3: 5/5 Filler → 3/3 relevant) | Quality-Guard `src/serp-quality.ts` (Filler ⇔ ≤ 1/3 Top-3) + `qs=ns`-Retry mit 12-s-Deadline-Floor; Filler-Note trägt den `ZERO_HIT_DRIFT_RE`-Anker → degraded + Health-Failure (`docs/archive/plan-bing-repair.md`) |

### Der große Auslöser: der `/goto`-Rollout (Sommer 2026)

- Google hat seit **Ende Juni 2026** SERP-Ergebnis-Links auf `google.com/goto?url=CAES…`
  umgestellt; binnen ~8 Wochen ~100 % der SERP (searchapi.io-Analyse, Ahrefs/SISTRIX
  warnten vorher).
- Token sind **AES-GCM-/Tink-verschlüsselt**, lokal nicht dekodierbar →
  man muss den Redirect **auflösen** (ein Request pro Token).
- 2025 hatte Google bereits **suche ohne JS verweigert** → HTTP-only-Scraping
  (serpapi-style Request+Parse) ist strukturell tot.
- **Konsequenz für uns:** genau der Grund, warum die Architektur "echter Chrome"
  richtig war — wir haben die Session-Cookies der SERP-Page beim `/goto`-Fetch
  mitbenutzt, und Google rendert für uns ohnehin.

---

## 6. Validierung

### 6.1 Live-Smoke

`"1. Bundesliga Mannschaften Saison 2026/27"` → 10 saubere Ergebnisse,
AI Overview listete **alle 18 Teams** (Aufsteiger Elversberg, Paderborn, Schalke).

### 6.2 `validate:bundesliga` (echtes Regressionstool)

`tools/validate-bundesliga.ts` fährt **18 echte News-Suchen** (1 pro Team der
Bundesliga 2026/27) gegen Live-Google und prüft: gültiger Top-Treffer,
auflösbare URL, echter News-Snippet. Report: `test-artifacts/bundesliga-validation.json`.

- Modus seit S7: **parallel** (18 Suchen, 1,5-s-Stagger statt 8–25-s-Throttle)
  → Gesamtwall < ~60 s; `--serial` = Legacy-Modus.
- Ergebnis: **18/18 Teams mit gültigem Top-Treffer, 0 kaputte URLs.**
- Report enthält Wall-Time (gesamt + Einzelzeit) und via-Verteilung
  (first-pass vs. post-deferred).

### 6.3 Offline-Kette

- `npm test` — 13 Parser-Tests inkl. Fixtures `serp.html` (Legacy) + `serp2.html` (neues Layout)
- `npx eslint .`, `npx tsc --noEmit`
- `npm run test:offline` — parses gegen **Cache-Snapshots** (echte Google-Seiten, kein zweiter Besuch)
- `npm run test:parallel` — Parallel-Regression (Lock-Verhalten)
- `npm run debug:dom` — DOM-Inspektor gegen eine Live-SERP

**Alle Prüfungen müssen grün bleiben** vor Commit; Arbeit wird committed
(`8d9e4ff` = Parser v2 + Validierung).

---

## 7. Wettbewerbsrecherche — was andere machen

Recherche via Google + GitHub (Raw-Dateien, nicht HTML-Navigation) + Blogs.

### 7.1 Open-Source-Scrapper

| Projekt | Stack | Relevanteste Learnings |
|---|---|---|
| **serpapi/google-scraper** (Python) | HTTP + BeautifulSoup | Kannonische Selectoren (`yuRUbf`, `VwiC3b`, `TbwUpd`/cite) als Referenz-Matrix; aber: HTTP-only → **seit `/goto`-Rollout + No-JS-Wall strukturell angegriffen** |
| **crawl4ai-skill / crawl4ai** (`google_search.py`) | Crawl4AI-Fetcher | Selector-Fallback-Liste `VwiC3b, div.s, div.ITZIwc, span.aCOpRe` — Mehrklassen-Fallback ist billig und fängt Layout-A/B-Tests ab |
| **scrapingbypass/google-serp-scraper** | Selenium | Bestätigt `yuRUbf` als Langlebigkeits-Anker; Selenium-Ära-Vorbild |
| **web-agent-master/google-search** | Playwright + Node | Fingerprint-Config **vom Host abgeleitet** (User-Agent/Viewport/Platform = echter Rechner statt generischer Chrome-Werte); MCP-Einbindung — gleiche Grundidee wie unser "echter Chrome" |
| **apmantza/pi-webaio** | Pi-Extension, 8 Tools | **CDP-Broker-Architektur** (ein geteilter Browser-Daemon statt Browser-Start pro Suche) → schneller Cold-Start; Pagination via `?start=10` mit URL-Dedupe; **3-s-Hard-Cap pro Google-Lane** gegen ein Gesamt-Deadline; Graceful Degrade (`googleStatus`-Annotation statt Error); Multi-Provider parallel (DuckDuckGo/Brave/Yahoo/Bing + FireCrawl keyless); **`wreq-js` TLS-Fingerprinting** im HTTP-Static-Fetch; Benchmark-Disziplin (`bench:google-cdp`) — **Deep-Dive s. §7.4** |
| **Sebux/pi-webaio fork** (`sebaxzero/pi-browser-search`, `SamuelLHuber/pi-playwright-extension`) | Pi + Playwright | Bestätigung: "sichtbarer Chrome + Profil" ist im Pi-Ökosystem der etablierte Weg |
| **xgke5047 / omkarcloud AI-Overview-Scrapper** | Diverse | AI-Overview ist der neue Konflikt-Schwerpunkt (streaming, citation-pills, keine Anchors) |
| **uij3798 — "Struggling to scrape Google's AI Overview"** | Erfahrungsbericht | AI-Overview bricht regelmäßig, weil Quellen als **Buttons + HTML-Kommentare** kodiert sind, nicht als `<a>`; Antwort streamt über separaten Call |
| **cloro-dev/google-ai-mode-scraper** | Kommerzielle API | Dokumentiert die AI-Mode-Mechanik: Quellen = Button + UUID → HTML-Kommentar; `citationPills[]` mit `label/url/domain/position`; Server-seitig gelöst: Captcha, Proxy, Session, **Selector-Drift als Dauerbetriebsthema** |

### 7.2 Blogs / Analysen

- **searchapi.io/blog/google-goto-redirects** (2026-09-07): `/goto`-Rollout-Chronologie
  (Juni → August 2026, ~100 %), AES-GCM/Tink-Token, 1 Request/Token,
  "Verifying your request"-Interstitial, No-JS-Wall seit 2025, Ahrefs+SISTRIX-Warnungen.
- **Scrapfly** (`/blog/google-goto-redirect/`, Blocking-Guides): Blocking-Kategorien
  (IP/JS/TLS/Fingerprint), Resolve-Kosten bei Scale.
- **autom.dev** (`google-com-goto-read-location-head`): billige Variante —
  `HEAD`-Request, `Location`-Header lesen, **ohne** Redirect-Follow. (Für uns nur
  relevant, wenn wir je out-of-browser auflösen; in-page fetch ist robust(er),
  weil Session-Mitbenutzung.)

### 7.3 Synthese: Wo stehen wir?

**Stärker als fast alle Vergleichsprojekte:**
- Echter sichtbarer Chrome + persistentes Profil (steht quasi nur bei
  web-agent-master + den Pi-Browser-Extensions; alle Python/Selenium-Scrapper
  sind HTTP oder Selenium-FP-Schwachstellen).
- Struktur-Parser (`yuRUbf`/`VwiC3b`) statt Text-Heuristik.
- `/goto`-Auflösung **mitbenutzender Session** (Cookies der SERP-Page) statt
  kaltem HTTP-Client.
- Offline-Parser-Tests gegen **echte** Cache-Snapshots (Doppel-Nutzen: Cache + Regression).
- **Live-Regressionstool** (Bundesliga-Validierung) statt nur Fixture-Tests.

**Schwächer als die Konkurrenz:**
- ~~**Kein CDP-Broker / Daemon**~~ → **inzwischen erledigt** (R7 ✅, S1–S2:
  geteilter Broker-Daemon, s. §2/§9).
- **Kein Multi-Provider-Fallback**: bei Google-Wall (Captcha/Interstitial) gibt es
  keinen Ausweich-Provider (DuckDuckGo/Bing/Brave) — pi-webaio betreibt 7 parallel.
- **Kein Pagination** (`?start=10`): nur Seite 1.
- **Selector-Drift = reaktiv**: wir merken es, wenn die Validierung fehlschlägt;
  cloro nennt Selector-Drift ein *Dauerbetriebsthema* (Monitoring + Canary).
- **AI Overview nur als Text**, keine strukturierten `sources[]`/citation-pills.
- ~~**Kein Benchmark-Setup**~~ → **erledigt** (`npm run bench:latency`, L1/L7 — s. §9).

### 7.4 Deep-Dive: pi-webaio v1.1.2 (Clone-Analyse, 2026-12)

Der direkteste Wettbewerber — gleiches Kernproblem (Google-Suche in Pi
ohne API-Key via echtem Chrome + CDP-Broker), gleiche Grundarchitektur,
verschiedene Achsen. Quelle: Clone nach `test-artifacts/pi-webaio`
(gitignored), Stand v1.1.2.

**Skala:** ~44.800 Zeilen Code (`src/` + `bin/` + `extractors/`) + **129
Test-Dateien** + TLA⁺-Modelle (`tla/`: CdpDaemon, BrowserPool,
RequestQueue, StrategyMemory, CookieCache) — ~10× Codebasis, ~6× Tests
gegenüber uns (~4.100 Z., 22 Tests). 8 Tools (`aio-websearch/-webfetch/-
webcontent/-webresult/-webmap/-webpull/-webquery/-webresearch`), dazu
**MCP-Server** und **CLI** (identische Tools für Claude Code/Desktop).

**Such-Lane (ihr `src/search.ts` + `bin/google-cdp-broker.mjs`):**
- **Multi-Provider parallel**: DDG/Brave/Yahoo/Bing (HTTP) + TinyFish/
  FireCrawl/Parallel (API) + Google via CDP-Broker + opt-in Reddit-CDP.
- **Hard-7s-Response-Deadline** mit deterministischen Teilergebnissen
  (`collectProviderResults`): späte Provider-Werte werden bewusst verworfen.
- **Engine-Health-Cooldowns**: 2 Failures → 10 min Cooldown; Google
  bekommt bewusst eigene, laxere Threshold (6 vs. 2 — „life-depends
  leniency") → das genaue Design-Muster für unser R8.
- **Consensus-Ranking** über Engines + Goggles-Rerank-Presets.
- `?start=`-Pagination im Broker mit URL-Dedupe (R6!) und Deadline-
  Budget-Regel („2. Seite nur attempted, wenn Restbudget reicht");
  `/sorry`-Erkennung im Broker; Consent-Dismissal; Readiness-Probe
  (h3-Zählung) statt vollem DOM-Scan jedem 150-ms-Poll.

**Broker-Vergleich (Kernstück beider Projekte):**

| Aspekt | pi-webaio (`bin/google-cdp-broker.mjs`, 2.672 Z.) | pi_search (`tools/broker.ts`) |
|---|---|---|
| Modell | Lease-Protocol über geteilte CDP-Connection; **serielle** Leases pro Key (bis Provider-Cap), TTL 30 s, MAX_IN_FLIGHT 32 | Warm-Browser; N Clients verbinden parallel, je eigene Page |
| Parallelität | Broker **serialisiert** die Google-Lane | **18 parallele Pages** (51,6 s Wall-Time, S7) — unser Throughput-Vorteil |
| Crash-Recovery | Orphan-Target-Recovery via Marker-URL (Profil-Hash + Start-Nonce), Tombstones, Restart-Erkennung | Broker-Alive-Precheck, Port-File mit pid-Check, Idle-Close |
| Betrieb | Launch-Manager mit Single-Flight-Lock (`O_EXCL`), Fremd-Profil-Kill, 45-s-Repair-Window (Changelog 1.1.2) | `ensureBroker()` Cold/Warm (~1 s / ~9 ms), `GOOGLESEARCH_CDP_PORT` |
| Härtungsnachweis | Formale TLA⁺-Modelle + 129 Tests | 4 Unit-Tests |

**Fetch-/Content-Stack (Kategorie-Gewinn webaio, bei uns bewusst nicht
vorhanden):** `wreq-js`-TLS-Fingerprinting (4 Browser-Profile × 5 OS),
21 API-first Extractors (GitHub/PyPI/arXiv/HN/… in 14 Backends),
Paywall-Strategie-Chain (archive.org → Bot-UA → block_js → cookies),
RAG-Chunking, Token-Budget-Pruning, Content-Diff, `aio-webpull` +
BM25-Offline-Suche, `aio-webresearch`-Evidence-Bundles.

**Winners pro Dimension:**

| Dimension | Winner | Warum |
|---|---|---|
| SERP-Tiefe (goto/CAES, `resolvedVia`, AI Overview) | **pi_search** | 2-Phasen-Token-Resolver mit Reife-Diagnose; webaio: Titel/URL/Snippet |
| Parallel-Throughput | **pi_search** | 18 parallele Suchen; webaio-Broker serialisiert pro Lease-Key |
| Latenz Einzel-Suche | **pi-webaio** | ~2,9 s (4 HTTP-Engines + Broker parallel, 7-s-Deadline) vs. 23–32 s |
| Betriebs-Robustheit | **pi-webaio** | Lease-TTL, Orphan-Recovery, Engine-Cooldowns, TLA⁺, 129 Tests |
| Content-Fetch/RAG | **pi-webaio** | Kategorie-Gewinn (siehe oben) |
| Interoperabilität | **pi-webaio** | Pi + MCP + CLI, npm-Package |
| Keys/Setup/Schlichtheit | **pi_search** | 0 Keys, 0 Config, 4k Zeilen, ein Owner versteht alles |

**Übernahme-Kandidaten (spiegeln §11):**
1. **R6 Pagination** — webaio's broker-seitige Deadline-Budget-Regel ist
die produktive Lösung von „Google ignoriert `num`".
2. **P4 Benchmark/CI** — Vorbild `bench:google-cdp` +
`perf-search-deadline.test.mjs` → Benchmark erledigt (L1/L7:
`npm run bench:latency`); nur die CI-Kette bleibt offen.
3. **R8 Fallback-Provider** — Engine-Health-Cooldown-Muster mit eigenen
Thresholds pro Provider-Klasse (Runner-Kandidaten existieren: DDG D1,
Bing A3; offen bleiben Auto-Switch + Consensus + Cooldowns).
4. **Broker-Härtung** — Lease-TTL/Orphan-Recovery, falls der Daemon
länger als ein Session-Tag lebt.

Umgekehrt fehlt pi-webaio unser **18-Page-Parallelbetrieb** (Broker
serialisiert pro Lease-Key) und die dokumentierte **CAES-Token-Reife-
Diagnose** — wer dort die Leasing-Semantik lockert, holt unseren
Throughput-Vorteil ein.

**Nachzug (L1–L8, 2026-12-13):** Plan `docs/archive/plan-latency.md` hat vier webaio-
Hebel in den Einzel-Such-Pfad geholt: Readiness-Poll (h3-Zählung) statt
Fix-Waits + Early-Exit beim Scroll (L2), **Direkt-URL** `/search?q=` als
Primärpfad mit `stealth: "balanced"|"human"` als Schalter (L3), globales
**Deadline-Budget** `deadlineMs` (Default 15 s) mit Phasen-Caps und
Teilergebnis + Status-Note bei Timeout (L4), Goto-Phase 1 mit eigenem Cap
und sofort Deferred-Absprung gehaltener Tokens (L6). Messergebnis (L7):
**Warm p50 4,2 s / p95 9,3 s** (Ziel ≤ 10/15 s, Stretch < 8 s erreicht;
Restkosten dominiert `scroll`, alle anderen Phasen ≤ 0,6 s), 18 parallele
Suchen 32,2 s (S7-Baseline 51,6 s), Validator 18/18 — Bericht + Logs in
`test-artifacts/bench-l7-*`. Bewusst offen bleibt: der **Fallback-
Auto-Switch** (DDG + Bing sind seit `plan-bing-ddg-ai.md` als parallele
Engines live — nur Brave fehlt noch als Runner) samt **Consensus-Ranking**
und Engine-Health-Cooldowns → gehören zum Fallback-Provider und bleiben
damit **R8**; die `?start=`-Pagination bleibt **R6**.

**Headless (H1–H4):** webaio fährt seinen Broker **Default-headless**
(sichtbar nur per `GREEDY_SEARCH_VISIBLE=1`-Opt-in); bei uns bleibt der
Headless-Modus bewusst **Option** (`GOOGLESEARCH_HEADLESS=1` / `npm run
broker -- --headless`) — H3-Judgment „Headless produktivreif", aber headed
ist auf diesem Host der konservativere Default — Analyse + H2-/H3-Nachzug:
`docs/headless-analysis.md` §7.

---

## 8. Learnings (die eigentlichen Merkpunkte)

### Google-/DOM-Learnings

1. **`yuRUbf` ist der langlebigste Anker im Google-SERP-Ökosystem.** Über Jahre,
   über Scrapper-Generationen hinweg identisch. Struktur-Anchor > CSS-Kette > Text-Heuristik.
2. **`/goto`-Tokens sind kryptografisch** (AES-GCM/Tink) → lokales Decodieren
   fällt weg; Auflösung erfordert einen Redirect-Run, idealerweise **in der
   SERP-Session** (Cookie-Mitbenutzung).
3. **`<cite>` ist ein Breadcrumb, keine URL.** Mid-`…` = unbekannte Segmente;
   ohne collapsing bekommt man Trümmertreffer (`pypi.org/project` ≠
   `pypi.org/project/playwright`).
4. **Sitelinks/Translate-Links exclude-n sich strukturell**, wenn man von
   `yuRUbf`+`data-sncf` aus arbeitet statt von Anker-Texten.
5. **AI Overview streamt.** Ohne Gate (>250 Zeichen) nimmt man halbe Antworten.
   AI *Mode* kodiert Quellen als Buttons + HTML-Kommentare (UUID-Referenz) —
   kein `<a>` zum Auslesen.
6. **Google blockt auf mehreren Schichten**: URL-Wall (`/sorry`), reCAPTCHA-Frame,
   "Verifying your request"-Interstitial mit Auto-Reload, No-JS-Wall, und
   (out-of-browser) TLS-/Fingerprint-Ebene. Ein Layer-Defense-Ansatz muss alle
   vier erkennen können.
7. **`page.evaluate()` serialisiert eine Funktion.** Alles, was der Parser braucht,
   muss in dieser Funktion definiert sein — kein Import, kein Modül-Helfer,
   kein TS-Transpilations-Rest (`__name`).

### Architektur-Learnings

8. **Echter Chrome schlägt Stealth-Spoofing-Konkurrenz**, wo immer er geht:
   der günstigste Fingerprint-Effekt ist, *echter* Chrome zu sein.
9. **Warmup vor dem ersten `/search`** (Homepage-Besuch im frischen Profil)
   ist billiger als jeder nachgereichte Unblock.
10. **Profil-Pfade am Paket verankern**, nicht am CWD (globale Extension!).
11. **Lock + Rate-Limit gehören in den Kern, nicht in die Extension** — sonst
    trauen sich zwei Aufrufer nicht parallel auf dasselbe Profil.
12. **Cache = dritter Nutzen**: nicht nur TTL-Vermeidung, sondern auch
    *Offline-Parser-Regression* gegen echte Seiten.
13. **Fallback-Pass im Parser** (Pass 2 Legacy) kostet nichts und rettet den
    nächsten Layout-Change.
14. **Live-Validierung mit echtem Use-Case** (18 Teams × 1 News-Suche) fängt,
    was Fixtures nicht sehen: Rate-Limit-Interaktion, Browser-Drift,
    AI-Overview-Verhalten, Tagesserie-Variabilität.

### Prozess-Learnings

15. **Research-Tipp:** `raw.githubusercontent.com` statt `github.com`-HTML
    (Navigation-Boilerplate); GitHub-README-Seiten sind für Code-Analyse
    oft dünner als erwartet.
16. **Alles grün vor Commit**: `npm test` + `eslint` + `tsc --noEmit` +
    `test:offline` — die Kette hat schon Fixtures/Bugs gefangen, bevor sie
    live aufflogen.

---

## 9. Betrieb

```bash
# Qualitätskette (muss vor jedem Commit grün sein)
npm test                 # 13 Parser-Tests (Fixture-basiert)
npx eslint .
npx tsc --noEmit
npm run test:offline     # Parser gegen Cache-Snapshots

# CDP-Broker (S1–S3)
npm run broker                          # Daemon manuell starten (Default-Port 9333)
npm run broker -- --headless            # Daemon headless (setzt GOOGLESEARCH_HEADLESS=1)
curl http://127.0.0.1:9333/json/version # Health-Endpoint des Daemons

# Live
npm run test:live                        # Smoke-Suche (+ Deferred-Count, Wall-Time)
npm run validate:bundesliga              # 18-Team-News-Validierung, parallel + Stagger
npm run validate:bundesliga -- --stagger 2000
npm run validate:bundesliga -- --serial  # Legacy-Modus (eine Suche nach der anderen)
npm run debug:dom                        # Live-DOM-Inspektion
npm run test:parallel                    # Lock/Parallel-Regression

# Latenz-Bench (L1/L7 — docs/archive/plan-latency.md)
npm run bench:latency                     # 5 Samples warm, Phasen-Breakdown
npm run bench:latency -- --samples 10     # 10 Samples (L7-Abschlussmessung)
npm run bench:latency -- --cold           # Broker killen → Cold-Start messen
npm run bench:latency -- --parallel       # Samples gestaggert parallel (1,5 s)
npm run bench:latency -- --deadline 3000  # Teilergebnis-Cap erzwingen

# Cache
npm run cache:list
npm run cache:clear

# Extension global installieren
npm run install:extension         # → ~/.pi/agent/extensions/
```

Umgebungsvariablen:

| Variable | Wirkung |
|---|---|
| `GOOGLESEARCH_HEADLESS=1` | Headless-Modus (Default: sichtbar; **Option, nicht Default** — s. Headless-Block unten) |
| `GOOGLESEARCH_HOME` | Pfad-Anker überschreiben (Profil/Cache/Artefakte) |
| `GOOGLESEARCH_CDP_PORT` | Broker-Port überschreiben (Default 9333) |

Broker im Detail:
- **Port-File** `.profile/cdp.json` (`{port, pid, startedAt}`); Daemon-Log:
  `.profile/broker.log`.
- **Telemetrie-Log** `.cache/search.log` (Rotation ~1 MB): `[goto]`-Outcomes,
  Deferred-Summaries, Rate-Limit- und Diagnose-Meldungen — läuft im TUI-Prozess,
  daher nicht per stderr (TUI-Übermalung), sondern per `searchLog()` (`src/log.ts`).
- **Idle-Close**: der Daemon geht 5 min **ohne offene Client-Pages** →
  Close + Exit (Chrome-Startseiten zählen nicht); Stop auch per SIGTERM.
- **Spawn-Race-Schutz**: Port-Precheck im Daemon (Port belegt + alive → Exit)
  + Port-File mit pid-Check.
- **Fallback ohne Broker**: nicht erreichbar/spawnbar (Chrome fehlt, Port
  belegt) → lokaler `launchPersistentContext` in diesem Prozess (alter
  Codepfad) — dann wieder mit 8–25-s-Throttle (Cold-Start).

Headless-Modus (H1–H4, `docs/archive/plan-headless.md`) im Detail:
- **Schalter**: `GOOGLESEARCH_HEADLESS=1` (liest `sharedLaunchOptions()`,
  gilt für Daemon UND Local-Launch-Fallback) bzw. `npm run broker -- --headless`
  (Flag setzt die Env im Daemon; Log-Zeile nennt `Modus headless=new`/`headed`).
- **Was er härtet** (H2, Arbeitsliste aus H1 §4): UA-Override ohne
  „HeadlessChrome"-Token als Playwright-**Context-Option** (Playwright leitet
  die Client-Hint-Metadata ab → `sec-ch-ua` zieht automatisch nach; Major via
  `getChromeMajor()` aus dem versionierten Chrome-Installationsordner),
  `--window-size=1920,1080` (nur headless), `--disable-features=DevToolsPrivacyUI`,
  `--force-color-profile=srgb` (beide Modi). WebGL bleibt ungespoofed —
  echtes GPU-Rendering auch headless; Betriebs-Notiz für GPU-lose Server:
  `docs/headless-analysis.md` §4.
- **H3-Validierung**: Validator ×2 headless = **36/36 ok**, Wall 31,9/32,3 s
  (headed: 32,2 s), **0 sorry/captcha** über 55 headless-Suchen der H3-Sitzung,
  Fingerprint headless ≙ headed; einziger Messdifferenz: scroll-p50 im
  Einzelbench (+2,8 s, Timing-Charakter, nicht Zuverlässigkeit). Bericht:
  `test-artifacts/headless-h3-bericht.md`.
- **Entscheidung (H3-Judgment „Headless produktivreif")**: **Option, nicht
  Default** — headed bleibt der Default auf diesem Host (konservativerer,
  „menschlicher" Zustand); headless ist der Wechsel für Fenster-lieblose/
  server-seitige Betriebe. Analyse komplett: `docs/headless-analysis.md`.

`bench:latency` im Detail: alle Samples laufen mit `cacheTtlMs: 0`
(immer frisch), rotierende Bundesliga-Test-Queries (`--query <q>` für
feste); Ausgabe = eine Zeile pro Sample (total + je Phase), dann Aggregat
min/p50/p95 für total und je Phase (connect/navigate/serp-wait/scroll/
extract/goto-phase1/snapshot) und zum Schluss eine maschinenlesbare Zeile
`RESULT p50=…s p95=…s`. L7-Abschluss: p50 4,2 s / p95 9,3 s warm,
Cold p50 17,3 s.

Artefakte: `.cache/google/<query-slug>/<ts>.{html,json}`,
`test-artifacts/bundesliga-validation.json`,
`test-artifacts/bench-l7-*` (L7-Bericht + Logs).

---

## 10. Git-Historie (Auszug)

| Commit | Inhalt |
|---|---|
| `e84dda1` | Frühere Stage (Parser v1-Ära) |
| `3136139` | Bot-Wall-Diagnose / Härtung |
| `3ebed5c` | Zwischenstand Recherche |
| `8d9e4ff` | **Parser v2**: yuRUbf/VwiC3b-Extraktion, gehärtete `/goto`-Auflösung, Live-Validierung |
| `fa82865`…`82f6377` | **Broker-Architektur S1–S9**: goto-Auflösung node-seitig, resolveGoto v3–v3.5, resolveGoto-Split (Phase 1/Deferred), Broker-Daemon, broker-first, Cold-Start-Throttle, Deferred-Job-Registry, Parallel-Runner |
| `64e7b57`…`61f88f9` | **Latency-Arbeit L1–L7**: Phasen-Profiling + `bench:latency`, Fix-Waits→Readiness-Poll, Direkt-URL + stealth-Modi, Deadline-Architektur, AI-Overview einrundig, Goto-Phase-1-Tuning, Benchmark-Abschluss (p50 4,2 s / p95 9,3 s warm) |
| `09d25fe`…`f4290e3` | **Headless-Arbeit H1–H4**: H1 Analyse + Detection-Matrix (`docs/headless-analysis.md`), H2 Härtung (UA-Override, window-size, DevToolsPrivacyUI, srgb, `broker --headless`), H3 Validierung (36/36 Validator, 0 Captcha, Fingerprint ≙ headed — Judgment: produktivreif, bleibt Option) |

---

## 11. Backlog / Nächste Schritte

> **Aktueller Stand (Branch `improve/robustness-v2.1`):** Die Recherche-Punkte
> R1–R3 (siehe unten) sind umgesetzt: Graceful Degrade, `/goto`-Dedupe +
> `resolvedVia`-Diagnostik, Selector-Canary + Fallback-Liste.

### R — Aus der Wettbewerbsrecherche (2026-12, PRIORISIERT)

| # | Was | Quelle | Status |
|---|---|---|---|
| R1 | **Graceful Degrade**: Teilerfolg + `status`-Annotation (`{level, notes[]}`) statt hartem Error, wenn SERP existiert aber Teil-Ausfälle hat (0 extrahierte Treffer bei vorhandenem `#rso`, unverlösbare `/goto`-Tokens) — seit S6 deferred-bewusst: Note „N /goto-Token deferred (Hintergrund-Job)" statt pauschal „nicht auflösbar" | pi-webaio (`googleStatus`) | ✅ |
| R2 | **`/goto`-Token-Dedupe** pro SERP (gleicher CAES-Blob nur einmal aufgelöst) + **`resolvedVia`-Feld** je Ergebnis (`direct`/`url-q`/`goto`/`cite`) → Diagnose, wie jede URL zustande kam — seit S5/S6 wird `goto` per `upgradeSnapshot()` nachträglich ins Cache-JSON upgrade-navigiert (Deep-Link beim nächsten Cache-Hit) | searchapi + eigen | ✅ |
| R3 | **Selector-Canary**: `div.yuRUbf`/`a[jsname=UWckNb]`-Vorhandensein als Drift-Assertion (Live-Test + Validator) + Snippet-Fallback-Liste `VwiC3b, div.s, div.ITZIwc, span.aCOpRe` | cloro + crawl4ai | ✅ |
| R4 | **Host-abgeleiteter Fingerprint**: echte System-UA/Platform statt generischer Chrome-Werte (Viewport-Jitter gibt's schon) | web-agent-master | ☐ |
| R5 | **AI-Overview-Quellen strukturiert**: Quellen = Button + UUID → HTML-Kommentar; `sources[]` mit label/url/domain extrahieren | cloro + uij3798 | ☐ |
| R6 | **Pagination** via `?start=10` mit URL-Dedupe (Google ignoriert `num` und rendert ~10/Seite) — erledigt (`src/pagination.ts` + `src/urls.ts`; `options.pages` 1–3, Budget-Regel 2 s Floor, Page-2+-Degrade statt Wurf; DDG/Bing bleiben Seite-1-only) | pi-webaio | ✅ |
| R7 | **CDP-Broker-Daemon**: geteilter Browser-Prozess statt Start-pro-Lauf; Cold-Start messbar machen — erledigt in S1–S2 (`src/broker.ts` + `tools/broker.ts`, broker-first mit Fallback; Betrieb s. §9) | pi-webaio | ✅ |
| R8 | **Fallback-Provider** hinter `SearchProvider`-Interface: bei Wall/Captcha-Fehlschlag automatisch degradieren — erledigt (`src/provider.ts` + `src/health.ts` + `src/consensus.ts`): Auto-Switch (bing → ddg, `options.fallback`, Default an wenn google konfiguriert), Engine-Health-Cooldowns mit Persistenz (`.cache/engine-health.json`, generisch 2 Failures / google 6 → 10 min), Consensus-Ranking (`options.ranking: 'consensus'`, Score = Gewichtssumme + Consensus-Bonus, `foundIn` je Treffer) | pi-webaio | ✅ |
| R9 | **Bing-Filler-Quality-Guard + qs=ns-Retry** — erledigt (`src/serp-quality.ts` + `src/bing.ts`): Filler-SERP-Erkennung über Query-Term-Overlap der Top-3-Titel (≤ 1/3 → Note `bing: Filler-SERP erkannt (n/3 …)` → degraded + classifyFallback/Health), max 1 Retry mit `&qs=ns` (einziger belegter Kipp, Floor 12 s Rest-Deadline), News-Vertical (`div.news-card`) bewusst verworfen (v1) — Re-Open-Bedingung in `docs/archive/plan-bing-repair.md` §6 | eigen + s1-Probe | ✅ |
| R10 | **News-Intent → Bing-`news/search`-Vertical**: DDG-/Bing-Sektionen liefern bei News-Queries (Beobachtung 2026-12-21, „Elon Musk News") THEMENSEITEN-Hubs (`handelsblatt.com/themen/…`, `spiegel.de/thema/…`) statt datierter Einzelartikel — Google bringt die Artikel. Für News-Intent die Bing-News-Vertical `bing.com/news/search` fahren (Markup s1-Befund §1f: `div.news-card` mit `data-title`/`data-url`/`data-author`, kein `li.b_algo` → eigener Kernel nötig); ist die in R9/s3 verworfene Route E — Re-Open-Bedingung notiert in `docs/archive/plan-bing-repair.md` §6. Denkbar analog für DDG (News-Tab) oder als Engine-Option `intent: 'news'` | eigen (Live-Beobachtung nach R9) | ☐ |

### P1 — Robustheit gegen Googles Walls
- [x] Graceful Degrade (=R1)
- [ ] **"Verifying your request"-Interstitial** als eigener Wall-Typ
  erkennen (Text + Refresher-Verhalten) und behandeln: kurz warten, Reload
  abwarten, dann ggf. Warmup-Re-Run — analog zur bestehenden `/sorry`-Ladder
  in `captcha.ts`/`browser.ts`.
- [ ] **Wall-Metriken**: pro Lauf protokollieren, welcher WallTyp getroffen
  wurde (`captcha` / `interstitial` / `none`) → Trend in `test-artifacts/`.
- [x] `/goto`-Dedupe + `resolvedVia`-Diagnostik (=R2)

### P2 — Ausfallsicherheit
- [x] Selector-Canary + Fallback-Liste (=R3)
- [x] Fallback-Provider (=R8 — Auto-Switch, Consensus-Ranking + Engine-Health-Cooldowns erledigt, `docs/archive/plan-r6-r8.md`)

### P3 — Tiefe
- [ ] AI-Overview-`sources[]` (=R5)
- [x] Pagination (=R6, `options.pages`/`+page2`/`+page3`)
- [x] CDP-Broker (=R7, erledigt in S1–S2 — Latenz tat weh: Sub-30s-Ziel)

### P4 — Betrieb
- [x] `npm run check` — eine Kette für lint + typecheck + test + offline
- [x] **Benchmark-Disziplin**: `npm run bench:latency` (p50/p95, Cold vs.
  Warm via `--cold`, `--samples N`, `--deadline MS`; L1/L7 — Betrieb s. §9,
  Messergebnis s. §7.4 „Nachzug") (Vorbild `bench:google-cdp`).
- [x] **CI-Kette**: `npm run check` als GitHub Action (`.github/workflows/
  check.yml`, Push/PR auf master, Node 22, ohne Browser-Lane);
  `validate:bundesliga` als manuell ausgelöster Workflow
  (`.github/workflows/validate-bundesliga.yml`, `workflow_dispatch` mit
  `stagger`/`serial`-Inputs, Report als Artifact).

---

*Stand: R6 + R8 + CI (2026-12-21, `master`: Pagination, SearchProvider/
Fallback/Consensus/Engine-Health-Cooldowns und CI-Kette erledigt — §11 R6/R8
✅, P2/P3/P4-Zahlen angekreuzt; `docs/archive/plan-r6-r8.md`);
davor V8-Abschluss + Merge (2026-12-18, `master`: Refactoring v2 V1–V8
erledigt — `status.ts`/`goto.ts`/`lifecycle.ts`/`runtime.ts`/`domKernel.ts`,
Abschluss-Smoke grün); davor Doku-Triage V7 (Architektur auf den V-Stand
gezogen, erledigte Pläne → `docs/archive/`);
davor Telemetrie-Log-Fix (2026-12-14) + Headless-Arbeit H1–H4 + Latency-Arbeit
L1–L8 + pi-webaio-Deep-Dive (§7.4). Diese Datei ist die Referenz für "Warum ist
es so gebaut wie es ist" — bei Änderungen an Parser, Browser, Broker oder Walls
hier mit nachziehen.*