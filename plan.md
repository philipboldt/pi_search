# PLAN — Sub-30s-Suchen + 18 parallele Suchen

Stand: 2026-12-13, Branch `improve/robustness-v2.1` (HEAD `173c259`, resolveGoto v3.5).
Auslöser: „Das Tool ist zu langsam — Ergebnisse unter 30 s und parallele Suchen
wie 18 Team-News der 1. Bundesliga."
Verwandt: Backlog **R7** (CDP-Broker-Daemon) + next.md **Option B**
(Deferred Background-Resolution) + Rate-Limit-Policy.

---

## 1. Warum es heute langsam ist (3 Bottlenecks)

| # | Bottleneck | Kostet |
|---|---|---|
| 1 | `throttleSearch()` 8–25 s **pro Suche** + Browser-Launch pro Prozess | 10–30 s |
| 2 | `resolveGoto` Phase 2: Hold-Runden bis 400 s Budget (Token-Reife ~60 s) | bis +400 s |
| 3 | `withBrowserLock` serialisiert **alle** Suchen globally | ×18 bei Parallelwunsch |

## 2. Ziel-Architektur (drei Bausteine)

### A) CDP-Broker-Daemon (Backlog R7)

Ein Daemon (`tools/broker.ts`) hält den Chrome: `launchPersistentContext`
mit persistentem Profil + Stealth-Args + `--remote-debugging-port=9333`.
Suchen verbinden sich per `chromium.connectOverCDP(url)` — **jede Suche
bekommt eine eigene Page** → 18 parallele Suchen im selben warmen Browser.

- Port-File `.profile/cdp.json` (`{port, pid, startedAt}`), Health via
  `GET http://127.0.0.1:<port>/json/version`.
- `ensureBroker()`: alive? → URL : Spawn (detached, `node tsx/dist/cli.mjs
  tools/broker.ts`) + Wait bis alive; liefert `{url, cold}`.
- Daemon-Idle-Close: 5 min **ohne offene Pages** → Close + Exit
  (Deferred-Goto-Jobs brauchen keine Page — nur node-fetch + Cookies).
- Port-Precheck im Daemon (Port belegt + alive → sofort Exit, Spawn-Race).
- Port-Override: `GOOGLESEARCH_CDP_PORT`.

### B) Deferred Goto-Resolution (next.md Option B)

Foreground = nur **Phase 1** (sofort-Fragen; reife Tokens in ~2 s, Dedupe,
4 parallel). Gehaltene Tokens (Interstitial mit `delayMillis`) →
**Hintergrund-Job**:

- reift ab (`dueAt` + Margin/Slack), fragt in Runden nach (bestehende
  Ketten-Logik aus v3.5: Runden, Slack, Mop-Up), `onResolved(href, link)`.
- beim Erfolg **Upgrade des Cache-Snapshot-JSON**: `url` +
  `resolvedVia:"goto"` + Status-Note korrigieren (persist.upgradeSnapshot).
- Nächster Cache-Hit liefert Deep-Links; Antwort ist sofort da
  (cite-Fallback für Unresolved, Note „deferred").
- Job-Registry in `search.ts` + `waitForDeferredResolutions()` für Runner.
- Best-effort: Job stirbt bei Prozess-Exit → Cache-Upgrade verloren
  (dokumentiert; Runner awaiten).

### C) Rate-Limit-Policy

`throttleSearch()` (8–25 s) nur noch bei **Cold-Start** (Broker-Spawn oder
Local-Launch-Fallback). Warm = kein Throttle. Im Parallel-Runner ersetzt ein
**Stagger** (~1,5 s Versatz pro Suche) das 8–25-s-Limit.

## 3. Budget-Rechnung (warm)

| Phase | Dauer |
|---|---|
| ensureBroker + connectOverCDP | ~1 s |
| Warmup (NID vorhanden → Skip) + newPage | ~0,5 s |
| Startseite + Tippen + Enter | 5–7 s |
| waitForSelector + KI-Wait 2,5 s | 3–5 s |
| Scroll-Loop (2 stabile Runden) | 3–5 s |
| Parse + goto Phase 1 (4 parallel) | ~2 s |
| **Summe** | **≈ 13–22 s < 30 s** ✓ |

18 Suchen mit 1,5 s Stagger → letzte startet bei ~25 s, alle fertig ~40–50 s.

## 4. Schritte (je einer, einzeln committet)

| Schritt | Was | Done wenn |
|---|---|---|
| **S1** | `src/broker.ts` + `tools/broker.ts`: Daemon (Launch + Port-File, Port-Precheck, Idle-Close ohne Pages, SIGTERM/Disconnect-Exit), `ensureBroker()` (Spawn detached + Wait, `cold`-Flag), `connectToBroker()` (connectOverCDP + Stealth-InitScript **pro Client** — CDP teilt Init-Scripts nicht) | `npm run broker` startet Chrome; `GET :9333/json/version` antwortet |
| **S2** | `browser.ts`: `getBrowserContext()` → Broker-first (Connect-Singleton gegen Race), `launchPersistentContext` als Fallback; Launch-Optionen als gemeinsame Funktion für Daemon + Fallback; Idle-Close-Semantik (Client = Disconnect, Daemon = Close) | Suche läuft über Broker, kein Local-Launch |
| **S3** | Rate-Limit nur bei Cold-Start (`cold`-Flag aus `ensureBroker()` steuert `throttleSearch()` in search.ts/aiSearch.ts) | Warm-Suche ohne 8–25-s-Warten |
| **S4** | `resolveGoto.ts` Split: `resolveGotoTargets(hrefs, signal)` → `{map, pending: {href, dueAt}[]}` (nur Phase 1); `resolveDeferred(pending, {onResolved, signal})` nimmt die Runden-Logik (Chain/Slack/Mop-Up/Budget) auf | Phase 1 < 10 s; pending-Liste korrekt (heldDelayMs → dueAt) |
| **S5** | `types.ts`: `gotoHref?` im `SearchResult` (Parser liefert es schon); `persist.ts`: `upgradeSnapshot(jsonPath, response)` — JSON-Rewrite (url/resolvedVia/notes) | Nach Upgrade zeigt Cache-JSON goto-URLs |
| **S6** | `search.ts`: `withBrowserLock` raus aus `googleSearch` (Page pro Suche, Connect-Singleton schützt), Cold-Flag → throttle, Deferred-Job-Registry + `waitForDeferredResolutions()`-Export; `aiSearch.ts` mitziehen (Lock kann bleiben) | Einzel-Suche < 30 s; Deep-Link landet im Cache-JSON |
| **S7** | `tools/validate-bundesliga.ts`: **Parallel-Default** (18 staggered, `--stagger <ms>`), `--serial` für Legacy, Wall-Time messen, `waitForDeferredResolutions()` am Ende, Report first-pass vs. post-deferred via-Verteilung | 18/18 ok, Gesamtwall < ~60 s |
| **S8** | `package.json`: `"broker": "tsx tools/broker.ts"`; `test/live.ts`: Deferred-Count + Wall-Time im Output | — |
| **S9** | Verifikation: `npm run check` (13 Tests grün) → Live-Smoke (Zeit messen) → `validate:bundesliga` parallel | < 30 s/Search, 18/18, via-Verteilung im Report |
| **S10** | `project.md`: §2 Architektur (Broker-Diagramm), §5 Chronik-Eintrag, §9 Betrieb (Broker-Befehle), §11 R7 → ✅ + R1/R2 verfeinern; `next.md` Status; Commit | Branch-Commit |

## 5. Risiken (known, mitigiert)

| Risiko | Mitigation |
|---|---|
| 18 Tabs in einer Session → Frequency-Signatur/Captcha | Stagger 1,5 s + warmes Profil + Captcha-Ladder; S9 misst |
| `addInitScript` gilt pro CDP-Client | Runner fügt Stealth-InitScript beim Connect selbst hinzu |
| Daemon-Spawn-Race (zwei Daemons) | Port-Precheck im Daemon (alive → Exit); Port-File |
| Deferred-Job stirbt bei Prozess-Exit | Best-effort (dokumentiert); Runner awaiten `waitForDeferredResolutions()` |
| Viewport geteilt (Daemon-Ebene) | Menschliche Range via `pickHumanViewport` reicht |
| Fallback ohne Broker (Chrome fehlt/Port belegt) | Local-Launch-Pfad bleibt (alter Codepfad) |

## 6. Nicht-Ziele (bewusst)

- Kein CDP-Broker-Multiplexing über Prozess-Grenzen hinaus (ein Runner =
  eine Verbindung; 18 Suchen in einem Prozess = 18 Pages).
- Keine Browser-Neustarts pro Suche (Warm hält an; Daemon-Idle 5 min).
- Pagination/R5/R6/R8 bleiben im Backlog.