> **Status: erledigt, archiviert (Schritt V7, 2026-12).** L1–L8 (p50 ≤ 10 s warm, p95 ≤ 15 s — erreicht: p50 4,2 s / p95 9,3 s)
>
# plan-latency.md — Ziel: webaio-Latenz (Sub-10s-Suchen, Hard Deadline)

> Branch: `feat/latency-webaio-speed` (Base `87aebc3`, Doku-Stand S1–S10 +
> §7.4). Companion zu `plan.md` (Broker-Architektur, erledigt). Hier geht es
> ausschließlich um **Latenz einer Einzel-Suche** — Zielwert:
> **p50 ≤ 10 s warm, p95 ≤ 15 s**, Stretch < 8 s. Durchsatz (18 parallel)
> darf dabei nicht schlechter werden.

---

## 1. Ausgangslage & Budget-Analyse

pi-webaio liefert `aio-websearch` in ~2,9 s (7-s-Hard-Deadline, 4 HTTP-
Engines parallel + Google-Lane). Deren Google-Lane allein ist ebenfalls
Browser-gebunden — der Zeitgewinn kommt aus: Readiness-Probe statt Fix-
Waits, 60-ms-Polling, `?start=`-Pagination mit Budget-Regel, Hard Deadline
mit Teilergebnissen, Engine-Health (siehe `project.md` §7.4).

Unsere Warm-Kosten heute (S9-Messung: Median 23,1 s, Spanne 18,9–29,7 s),
ableitet aus `src/search.ts`:

| Phase | Kosten heute | webaio-Hebel |
|---|---|---|
| `warmUpProfile()` (Home-Navigation + Scroll + 0,7–1,9 s) | **jede Suche**, ~3–5 s | nur bei Cold/erstem Lauf |
| `goToResultsPage()` (Home laden, Consent, humanPause 0,4–1,2 s, humanType ~1–4 s, Pause, Enter, waitForURL) | ~4–8 s | Direkt-URL `/search?q=` als Primärpfad |
| `waitForSelector` + **fix `waitForTimeout(2500)`** | 2,5 s fix | Readiness-Poll (h3-Zählung), Early-Exit |
| `scrollUntilResultsStabilize` (bis 6 Runden × 0,7–1,9 s) | 2–8 s | Early-Exit bei stabilem SERP; Runden-Cap |
| `humanPause()` | 0,3–0,9 s | nur im Human-Modus |
| Extraction-Retry (`waitForTimeout(2500)` × bis 2) | bis 5 s | Readiness-Poll macht Retry seltener |
| `resolveGotoTargets()` Phase 1 (TIMEOUT_MS 8 s) | bis ~8 s | Cap ~2–3 s, Rest → Deferred (existiert schon) |
| AI-Overview (eigener `page.evaluate`-Rundlauf) | ~0,2 s | im selben evaluate wie Ergebnisse |
| `saveSnapshot` (page.content()) | ~0,3–1 s | bleibt (Cache-Hit-Pfad) |

Realistische Untergrenze für einen echten Chrome-Navigationslauf:
~3–5 s (Navigation + Google-Render). Ziel p50 ≤ 10 s ist damit ehrlich,
Stretch < 8 s erreichbar, falls Direkt-URL + Readiness-Poll zusammen greifen.

---

## 2. Schritte

Jeder Schritt = EIN Subagent (`tools/run-agent.sh L<n>`, Brief in
`tools/agent-prompts/L<n>.md`), immer einer gleichzeitig, danach
Orchestrator-Verifikation (`npm run check` + Live-Stichprobe) + Commit.

| # | Schritt | Kern |
|---|---|---|
| **L1** | **Latency-Profiling + Bench-Harness** | Phasen-Timing in `googleSearch()` (Pro Phase Start/Ende in ein `phases[]`-Array, optional am Response-Objekt oder Log) + `tools/bench-latency.ts` (`--samples N`, warm/cold, min/p50/p95, Phasen-Breakdown). **Baseline messen und commiten** — ohne Messung wird nothing sonst verifiziert. Vorbild: webaio `bench:google-cdp` (P4). |
| **L2** | **Fix-Waits raus** | `warmUpProfile()` nur noch bei Cold-Start (`brokerWasCold()`); `waitForTimeout(2500)` → Readiness-Poll (h3-Count ≥ 3 stabil über 2×150 ms, Cap 4 s); `scrollUntilResultsStabilize`: Early-Exit ab stabilen 10+ Treffern, Runden-Cap 6→3, Warte-Fenster 700–1900 → 300–600 ms; `humanPause()` nach Scroll nur im Human-Modus (L3-Schalter, hier erst mal immer aus im Balanced-Default). |
| **L3** | **Direkt-Navigation + Stealth-Modi** | `SearchOptions.stealth?: "balanced" \| "human"` (Default `balanced`). Balanced: `page.goto(/search?q=…&hl=…&num=20)` als Primärpfad (Consent auf SERP-Seite behandeln), Human-Pfad (Home + Tippen) nur als Fallback, wenn die Direkt-URL auf Consent-/Interstitial-Seite ohne `#rso` landet ODER im `human`-Modus. Extension-Parameter `stealth` durchreichen. Validator läuft beide Pfade einmal. |
| **L4** | **Deadline-Architektur** | `SearchOptions.deadlineMs` (Default 15_000): Globaler Budget-Zeitstempel; Phasen-Caps (SERP-Wait, Scroll, Extraction); `resolveGotoTargets` Phase 1 mit eigenem Cap (~3 s, `AbortSignal` durchreichen); bei Überschreitung: **partielles Ergebnis zurück + Status-Note** (`deadline erreicht: Phase X übersprungen/abgebrochen`) statt Wurf — webaio-`collectProviderResults`-Philosophie. Snapshot wird trotzdem geschrieben. |
| **L5** | **AI-Overview einrundig** | `extractAiOverviewFromDom` in denselben `page.evaluate` wie `extractResultsFromDom` wandern (ein DOM-Rundlauf statt zwei); Parser-Signatur `ParsedSerp { results, aiSummary, stats }`. Retry-Logik bleibt. |
| **L6** | **Goto-Phase-1-Tuning** | Phase 1: sofortige 302er fangen (Fetch-Timeout ~2 s gesamt, 4 parallel wie heute), **gehaltene Tokens sofort in den Deferred-Job** (keine Held-Runden mehr blocking); `resolvedVia`-Verteilung + Deferred-Zähler vor/her messen — Verteilung darf kippen (mehr `cite` im Live-Ergebnis, Deep-Links kommen deferred), Wall-Time muss fallen. |
| **L7** | **Verifikation + Benchmark** | `npm run bench:latency --samples 10` (warm): p50/p95 + Phasen; Cold-Lauf einzeln; `validate:bundesliga` (18 parallel): 18/18 ok + Wall-Time nicht schlechter als S7 (51,6 s); Einzel-Suche-Live-Smoke 3×. Ergebnisse in `test-artifacts/`. **Kein Over-Tuning** — Ziel verfehlt?bericht, nicht Nachjustierung (gleiche Regel wie S7). |
| **L8** | **Doku** | `project.md` (§9 Betrieb: bench-Kommando, §11 Backlog: P4-Benchmark ✅), `README.md` (neuer Parameter `stealth`/`deadlineMs`, Bench-Kommando), `next.md` (Abschluss). |

---

## 3. Risiken

- **Stealth-Regression**: Direkt-URL ohne Suchfeld-Interaktion könnte
  Googles Misstrauen erhöhen (mehr /sorry). Gegenmittel: Validator +
  Live-Smoke in L3/L7; `stealth: "human"` bleibt als Notausgang; Fallback
  ist im Schritt eingebaut.
- **Früher Extraktions-Abbruch**: Readiness-Poll darf nicht halb gerenderte
  SERPs liefern → Canary/Retry bleibt, Early-Exit nur bei *stabilem* Count.
- **Deferred-Zunahme** (L6): mehr `cite`-URLs im Sofort-Ergebnis ist von der
  Design-Logik gedeckt (S5/S6: Deferred-Upgrade nach ~70 s). Runner awaiten
  `waitForDeferredResolutions()` wie in S7.
- **18-fach-Parallel regressiert**: Stagger bleibt; Deadline darf pro Suche
  nicht den Broker blockieren (je eigene Page).

## 4. Konventionen (für alle Agenten)

- Branch `feat/latency-webaio-speed`, ein Commit pro Schritt.
- Tabs, doppelte Quotes, ESM `.js`-Suffixe, deutsche JSDoc im `src/`-Stil.
- Keine neuen Dependencies.
- `npm run check` grün vor jedem Commit; `npm run lint:fix` erlaubt.
- Agenten committen den Schritt selbst; Orchestrator verifiziert + fixt.
