# NEXT — Nächste Schritte

Stand: 2026-12-13, Branch `improve/robustness-v2.1` (Base `d7dd7dc` → `fa82865` → Hybrid-Commit).
Vertiefung der Problemanalyse in `project.md` (§10 Problemchronik, §11 Backlog R1–R8).
**Update S1–S10 (2026-12-13):** Plan `plan.md` (Sub-30s-Suchen + 18 parallele
Suchen) vollständig umgesetzt — Option B + Rate-Limit-Policy + R7 ✅ (s. §6).
**Update L1–L8 (2026-12-13):** Plan `plan-latency.md` (webaio-Latenz:
p50 ≤ 10 s warm, p95 ≤ 15 s) abgeschlossen — Warm p50 4,2 s / p95 9,3 s,
18 parallel in 32,2 s (s. §7).
**Update H1–H4 (2026-12-13):** Plan `plan-headless.md` (Headless-Option) —
H3-Judgment **HEADLESS PRODUKTIVREIF**, Default-Empfehlung: bleibt
**Option** (`GOOGLESEARCH_HEADLESS=1` / `npm run broker -- --headless`),
s. §8.

---

## 1. Ausgangslage

Umgesetzt auf dem Branch (alle committet, Chain grün: lint + tsc + 13 Tests + offline):

| Commit | Inhalt |
|---|---|
| `f43974f` | `project.md` §11: Backlog-Tabelle R1–R8 mit Status |
| `fc6a1ae` | **R1 Graceful Degrade** — `SearchStatus {level, notes}`, Parser liefert `{results, stats}`, nur fehlendes SERP wirft |
| `06cb435` | **R2** — `/goto`-Token-Dedupe + `resolvedVia` (`direct\|url-q\|goto\|cite`) bis in Schema/Renderer/Validator |
| `2efa57b` | **R3 Selector-Canary** — `stats.canary` (`ok`/`drift`), Snippet-Fallback-Selektoren, Drift-Note, Canary-Screening in `test/live.ts` |
| `fa82865` | **goto-Auflösung node-seitig** — `src/resolveGoto.ts` ersetzt den In-Page-Fetch (CORS-Tod), Parser liefert `gotoHref` zurück |
| (hybrid) | 2-Phasen-Hybrid: Node-fetch + Browser-Navigation als Phase 2 |

**Aktuelles Live-Verhalten:** 2/10 Treffer `resolvedVia: "goto"`, 8 × `cite`-Fallback,
Status `degraded` mit Note „8 /goto-URL(s) nicht auflösbar (cite-Fallback)".

Offene Dreck-Arbeiten (uncommitted bzw. Wegwerf-Dateien):
- `src/resolveGoto.ts` enthält `console.error("[goto-dbg] …")`-Logs → **raus**
- `test-tmp-gotodbg.ts`, `test-tmp-interstitial.html` im Repo-Root → **löschen**

---

## 2. Diagnose-Ergebnis: CAES-Tokens „reifen" ~60 s nach Ausstellung

Kalibrierungslauf (Diagnose 7, frische Suche + gezielte Messungen):

| Messung | Ergebnis |
|---|---|
| Node-fetch t+0 s auf frischen Token | `200` + 28-KB-Interstitial („Verifying your request") |
| Node-fetch **t+60 s**, derselbe Token | **`302` → echtes Ziel** ✅ |
| Browser-Navigation auf frischen Token | bleibt ≥15 s auf `/goto` (Timeout) |
| Browser-Navigation auf *gereiften* Token | Ziel in 2 s |

Schlussfolgerungen:
1. **Ursache der Live-Fehler:** Tokens werden Sekunden nach der SERP aufgelöst →
   Interstitial. Die Browser-Navigation ist **kein** Reifetrigger — es ist reine Zeit.
2. Die widersprüchlichen älteren Messungen (gestern „mit Cookies = 302",
   heute „alle 200") erklärt das Token-Alter, nicht die Cookies.
3. Reifezeit-Spanne über alle Datenpunkte: **≤60 s** (Kalibrierung) bis ~1–15 min
   (ältere Runs). Konservativ: ~70 s ansetzen, mit Early-Exit ab t+30 s pollen.
4. Der `cite`-Brotkrumen-Fallback liefert trotzdem **valide URLs**
   (18/18-Validator-Bestand) — nur flacher (Domain-Ebene statt Deep-Link).

---

## 3. Optionen für die /goto-Auflösung

### A) Verzögerter Re-Fetch im Suchlauf — **empfohlen**
- Phase 1: sofortiger Node-fetch (fängt reife Tokens in <2 s; Dedupe, 4 parallel)
- Phase 2: für Unresolved **ein** Round nach ~70 s Wartezeit → Re-Fetch (4 parallel);
  weiterhin Cite als Fallback + Degraded-Note
- Variante **A-early**: Poll alle 10 s ab t+30 s, Abbruch bei Erfolg oder t+90 s
- ✅ deterministisch, einfach, ein Suchlauf, keine neuen Architektur-Teile
- ❌ +~70 s Latenz pro Suche, wenn ungelöste Tokens existieren (fast immer)
  → Praxis: ~90–110 s/Suche statt ~35 s; 18-Team-Lauf ≈ 25–35 min

### B) Deferred Background-Resolution — ✅ umgesetzt (S4–S6)
- Antwort sofort mit Cite-URLs; fire-and-forget-Job löst bei t+70 s auf und
  **upgradet Cache-Snapshot + Response**
- ✅ schnelle Antwort; Deep-Links landen im Cache (nächster Look besser)
- ❌ Komplexität: Job-Handling, Cache-Rewrite mitten im Lauf, Status wird erst
  beim zweiten Look korrekt; Prozess-Exit-Kante (Browser-IDLE-Close!)
- **Stand (S4–S6):** `resolveGotoTargets()` (Phase 1, < 10 s) +
  `resolveDeferred()` (Runden-/Slack-/Mop-Up-Logik) als non-blocking
  Hintergrund-Job mit Registry in `search.ts`; `upgradeSnapshot()` schreibt
  die Deep-Links ins Cache-JSON. Die Exit-Kante ist bewusst **Best-effort**
  gelöst: Job stirbt mit dem Prozess, Runner awaiten
  `waitForDeferredResolutions()` vor Exit.

### C) Cite-Fallback akzeptieren
- Null-Code-Änderung; nur Note-Text/Status-Logik runterschärfen
  („cite-Fallback" ≠ degraded, sondern ok-with-note)
- ✅ einfachster Weg
- ❌ verliert Deep-Links; `/goto`-Auflösung wäre Dekoration

**Entschieden: A** (bzw. A-early, falls 70 s zu viel werden).
*Später revidiert (Plan `plan.md`, 2026-12-13):* A-early wurde als S4–S6
verbaut (Phase-2-Hold-Runden bis 400 s = Bottleneck #2), entschied sich dann
aber für **B** — Phase 1 bleibt foreground, die Runden-Logik läuft als
Deferred-Job im Hintergrund (Antwort sofort, Upgrade per `upgradeSnapshot`).
Zusätzlich: **Phase-2-Navigation aus `resolveGoto.ts` entfallen** — sie bringt
gegenüber dem fetch nichts (gleicher Endpunkt, gleicher Interstitial) und
kostet Seiten-Navigations-Overhead. `resolveGoto.ts` wird damit wieder schlanker:

```
resolveGotoTargets(hrefs):
  unique = dedupe(hrefs)
  phase 1: fetchResolve × 4 parallel  → resolved
  phase 2 (nur falls pending): await sleep(70_000); fetchResolve × 4 parallel
  return Map<href, ziel>   // Rest fällt in search.ts auf cite zurück
```

---

## 4. Arbeitsplan (Reihenfolge)

1. **`src/resolveGoto.ts` finalisieren**
   - `navigateResolve` + Phase-2-Navigation entfernen, `goto-dbg`-Logs raus
   - Phase 2 = Delayed Re-Fetch (70 s, ggf. Early-Exit-Poll)
   - Kopf-Kommentar um Reifezeit-Befund ergänzen (Diagnose 7, Datum)
2. **Temp-Dateien löschen**: `test-tmp-gotodbg.ts`, `test-tmp-interstitial.html`
3. **Chain**: `npm run lint` + `npx tsc --noEmit` + `npm test` (13) + `npm run test:offline`
4. **Commit** auf `improve/robustness-v2.1`
   (`resolveGoto: Phase 2 = verzögerter Re-Fetch (Token-Reifezeit ~60 s)`)
5. **Live-Smoke**: `npx tsx test/live.ts "<frische Query>"` → Erwartung: alle
   `resolvedVia: "goto"`, Status `ok`, Note weg
6. **Voll-Validierung**: `npm run validate:bundesliga` (18 Teams, ~25–35 min
   wegen Phase-2-Wartezeit) → `test-artifacts/bundesliga-validation.json`
7. **Ergebnis-Tabelle** für den Nutzer aus dem JSON rendern
8. **`project.md` nachziehen**: §10 Problemchronik um Eintrag
   „/goto-Interstitial = Token-Reifezeit" ergänzen; §11 R1/R2-Status verfeinern
9. **Merge/PR** des Branches nach `main` (oder Weiterarbeit auf dem Branch)

---

## 5. Offene R-Punkte (Backlog, noch nicht angefasst)

| # | Punkt | Aufwand |
|---|---|---|
| R4 | Host-Fingerprint: echte System-UA/Platform statt generischer Chrome-Werte | klein |
| R5 | AI-Overview-`sources[]`: Buttons + UUIDs (HTML-Kommentare) strukturiert parsen | mittel |
| R6 | Pagination `?start=10` mit URL-Dedupe | mittel |
| R7 | CDP-Broker-Daemon (nur falls Latenz richtig wehtut) — ✅ erledigt (S1–S2) | ~~groß~~ |
| R8 | Fallback-Provider (DDG/Bing/Brave keyless) hinter `SearchProvider`-Interface | groß |

Nebenbei denkbar (nicht backlog-relevant, aber entdeckt):
- Validator: `resolvedVia`-Verteilung zählt jetzt auch `goto`-Erfolge → ✅
  erledigt (S7): Report zeigt via-Verteilung first-pass vs. post-deferred.
- `SearchStatus.notes`-Textevorschlag nach Fix: Note existiert nur noch, wenn
  ein Token **trotz** 70 s + Retry nicht reif wird (Seltenerfall → dann wirklich
  interessant für die Chronik) — seit S6 lautet die Note
  „N /goto-Token deferred (Hintergrund-Job)".

---

## 6. Status-Update (2026-12-13): Plan S1–S10 abgeschlossen

Der Plan `plan.md` (Sub-30s-Suchen + 18 parallele Suchen) ist komplett
implementiert (Commits `91c6c1c`…`82f6377`, S1–S9; S10 = Doku):

| Punkt | Status |
|---|---|
| **Option B** (Deferred Background-Resolution, §3B) | ✅ S4–S6 — Phase 1 foreground + Deferred-Job (Runden-Logik unverändert), `upgradeSnapshot()` ins Cache-JSON; Best-effort: Job stirbt bei Prozess-Exit, Runner awaiten `waitForDeferredResolutions()` |
| **Rate-Limit-Policy** (Plan §2C) | ✅ S3 — `throttleSearch()` (8–25 s) nur noch bei Cold-Start (Broker-Spawn oder Local-Launch-Fallback, `brokerWasCold()`); Warm = kein Throttle, Parallel-Runner staggered 1,5 s statt Limit |
| **R7** (CDP-Broker-Daemon, §5) | ✅ S1–S2 — `tools/broker.ts` + `src/broker.ts` (Port-File `.profile/cdp.json`, Health-Endpoint, Idle-Close 5 min, Spawn-Race-Schutz), broker-first mit Local-Launch-Fallback; Betrieb s. `project.md` §9 |

Ergebnis (S9): **~13–22 s/Suche warm**, 18/18 Team-Suchen gestaggered in
~40–50 s Gesamtwall. Detail-Doku: `project.md` §2 (Architektur), §5 (Chronik
Eintrag 10), §9 (Betrieb), §11 (R7 ✅).

---

## 7. Status-Update (2026-12-13): Latency-Arbeit L1–L8 abgeschlossen

Der Plan `plan-latency.md` (webaio-Latenz: **p50 ≤ 10 s warm, p95 ≤ 15 s**,
Stretch < 8 s; Durchsatz-Darf nicht schlechter werden) ist komplett
implementiert (Branch `feat/latency-webaio-speed`, Commits `64e7b57`…`61f88f9`,
L1–L7; L8 = Doku):

| Commit | Inhalt |
|---|---|
| `81c5079` | Plan: `plan-latency.md` + Agent-Briefe L1–L8 |
| `64e7b57` | **L1** Latency-Profiling (Phasen-Timing) + `bench:latency`-Harness + Baseline |
| `6a05e19` | **L2** Fix-Waits → Readiness-Poll; Warmup nur bei Cold-Start; Scroll-Fastpath |
| `f703b77` | **L3** Direkt-Navigation (`/search?q=`) als Primärpfad + stealth-Modi (`balanced\|human`) |
| `364356c` | **L4** Deadline-Architektur — Budget, Phasen-Caps, Teilergebnis bei Timeout |
| `a31e353` | **L5** AI-Overview-Extraktion im selben evaluate wie die Treffer |
| `b79230f` | **L6** Goto-Phase 1 — sofortige 302er fangen, gehaltene Tokens sofort deferred |
| `61f88f9` | **L7** Benchmark-Abschluss — p50 4,2 s / p95 9,3 s warm, Bericht + Artefakte |

**Messergebnis (Ziel vs. Ist — Detail: `test-artifacts/bench-l7-bericht.md`):**

| Metrik | Ziel | Ist |
|---|---|---|
| Warm p50 (10 Samples) | ≤ 10 s | **4,2 s** ✅ (Stretch < 8 s ebenfalls erreicht) |
| Warm p95 | ≤ 15 s | **9,3 s** ✅ |
| Parallel 18 Suchen | nicht schlechter als S7 (51,6 s) | **32,2 s** (−38 %) ✅ |
| Validator `validate:bundesliga` | 18/18 ok | 18/18 ✅ |

Restkosten dominiert `scroll` (p50 3,1 s / p95 7,6 s, SERP-abhängig); alle
anderen Phasen ≤ 0,6 s. Stealth-Human-Notausgang verifiziert (3 Suchen:
9,5–13,0 s). Detail-Doku: `project.md` §7.4 („Nachzug"), §9 (`bench:latency`),
§11 (P4 ✅).

**Was jetzt offen ist:**

1. **R8 Fallback-Provider** (DDG/Bing/Brave keyless hinter
   `SearchProvider`-Interface) — der größte offene Punkt; mit ihm kommen
   Consensus-Ranking + Engine-Health-Cooldowns (webaio-Muster, §7.4).
2. **R6 Pagination** `?start=10` mit URL-Dedupe — weiterhin offen.
3. **KI-Summary-Panel-Detektion** flaky (S9-Beobachtung: 1/3 —
   Panel-Vorhandensein schwankt) — Kandidat für R5/Canary-Schärfung.
4. **A1 Cold-Start-Lock-Contention** (L7-Einzelfund: Cold-Samples 2/3
   warteten 11–13,6 s auf `connect`, weil Deferred-Hintergrundjobs aus
   Sample 1 den Browser zu halten schienen) — Backlog-Kandidat, keine
   Zielwert-Verletzung.
5. **CI-Kette** (P4): `bench:latency` ✅ erledigt; GitHub Action / Pre-Commit-Hook für `npm run check` bleibt offen.

---

## 8. Status-Update (2026-12-13): Headless-Arbeit H1–H4 abgeschlossen

Der Plan `plan-headless.md` („Können wir headless fahren?" — webaio fährt
seinen Broker BEHARRLICH headless, wir hatten `GOOGLESEARCH_HEADLESS=1`
zwar schon, aber ungehärtet) ist komplett umgesetzt (Branch
`feat/headless-option`, Base `f8c7b84` = L9-Stand):

| Commit | Inhalt |
|---|---|
| `09d25fe` | **H1** Headless-Analyse — pi-webaio-Strategie im Detail, live gemessene Headless-Fingerabdrücke (2× P0-Vektoren: „HeadlessChrome"-UA + Client-Hint-Widerspruch), Detection-Matrix 2025/26, H2-Arbeitsliste → `docs/headless-analysis.md` |
| `d6d0ba5` | **H2** Härtung — UA-Override ohne „HeadlessChrome"-Token (Playwright-Context-Option → `sec-ch-ua` zieht nach, Major via `getChromeMajor()`), `--window-size` (headless-only), DevToolsPrivacyUI, srgb, `npm run broker -- --headless`; 4 neue Stealth-Tests + Fingerprint-Smoke |
| `f4290e3` | **H3** Validierung — Bench + Validator ×2 + Mischbetrieb headless vs. headed → `test-artifacts/headless-h3-bericht.md` |
| (H4) | Doku — `project.md`/`README.md`/`next.md`/`docs/headless-analysis.md` §7 |

**H3-Ergebnis (Judgment: HEADLESS PRODUKTIVREIF):**

| Metrik | headed (L7/L9) | headless (H3) |
|---|---|---|
| Bench warm p50 / p95 | 4,2 s / 9,3 s | 7,0 s / 8,8 s — einziger Unterschied scroll-Phase (+2,8 s, Timing-Charakter) |
| Validator Wall / ok | 32,2 s / 18/18 | 31,9 / 32,3 s / 36/36 (×2) |
| sorry/captcha | 0 | 0 (über 55 headless-Suchen der H3-Sitzung) |
| Fingerprint | — | headless ≙ headed (UA/Client-Hints/WebGL/Geometrie) |

**Entscheidung: Option, nicht Default** (H3 §7) — `GOOGLESEARCH_HEADLESS=1`
bzw. `npm run broker -- --headless` bleibt Opt-in; headed ist auf diesem
Host der konservativere Default. Der Nachzug liegt in
`docs/headless-analysis.md` §7.

**Was jetzt offen ist (Headless-spezifisch):**

1. **Headless als Default umschalten** — nur bei Bedarf (server-seitiger
   Betrieb / Fenster-lieblos): webaio-Semantik übernehmen (Default headless,
   `GOOGLESEARCH_HEADLESS=0` als Single-Env-Notausgang). H3 liefert die
   Evidenz; die Block-Rate ist mit n = 2×18 + 19 ehrlich, aber nicht
   erschöpfend belegt.
2. **CI mit Headless-Lane** — `npm run check`/Bench/Validator auch headless
   laufen lassen (ergänzt die offene CI-Kette aus §7).
3. **GPU-lose Server**: SwiftShader-Renderer ⇒ WebGL-Spoof-Regel aus
   `docs/headless-analysis.md` §4 dort greifen lassen (Betriebs-Notiz).