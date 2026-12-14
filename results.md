# results.md — Nachtschicht-Ergebnisse: Latenz (L1–L9) + Headless (H1–H4)

> Stand: 2026-12-13, Branch `feat/headless-option` (HEAD `e1f270f`,
> Base `87aebc3` auf `improve/robustness-v2.1`). Orchestrator: ein Subagent
> pro Schritt (`tools/run-agent.sh`), Commit pro Schritt, Verifikation
> zwischen den Schritten. Referenzen: `plan-latency.md`, `plan-headless.md`,
> `project.md` §7.4/§9/§11, `docs/headless-analysis.md`, `next.md` §7–§8.

---

## 1. Headline-Zahlen

| Kennzahl | Vorher (S1–S10) | Nachher (L1–L9) | Nachher headless (H3) |
|---|---|---|---|
| Einzel-Suche warm p50 | 23,8 s | **4,2 s** (Ziel ≤ 10 s ✅) | 7,0 s |
| Einzel-Suche warm p95 | 25,9 s | **9,3 s** (Ziel ≤ 15 s ✅) | 8,8 s |
| Cold-Start (connect) | 10–13 s (L7-A1) | **1,0 s** (L9 NID-Gate) | 1,0 s |
| 18 parallele Suchen | 51,6 s | **32,2 s** (−38 %) | 31,9 / 32,3 s (×2) |
| Validator `validate:bundesliga` | 18/18 | 18/18 | **36/36 über zwei Läufe** |
| sorry/captcha (headless) | — | — | **0 über 55 Suchen** |
| Browser-Fenster | immer sichtbar | sichtbar | **weg** (`--headless`) |
| Tests / Code | 22 Tests, ~4,1k Z. | 21–22 Tests | 22 Tests grün |

**Latenz-Ziel webaio: erreicht.** webaio ~2,9 s (aus 4 HTTP-Engines parallel +
7-s-Deadline); wir 4,2 s mit single-provider, echtem Chrome-Navigationslauf —
Restdifferenz ist im Wesentlichen scroll-Phase + Google-Render (siehe §5).

---

## 2. Latency-Arbeit L1–L8 (`plan-latency.md`)

| Commit | Schritt | Effekt |
|---|---|---|
| `81c5079` | Plan + Agent-Briefe | Budget-Analyse: warmup 5 s + navigate 6 s + Fix-Waits + scroll = fast die gesamte Latenz |
| `64e7b57` | L1 Profiling | Phasen-Timing (`phaseTimings`/`wallTimeMs`) + `npm run bench:latency`; Baseline p50 23,8 s |
| `6a05e19` | L2 Fix-Waits | Warmup nur bei Cold-Start; `waitForTimeout(2500)` → Readiness-Poll (150 ms, Early-Exit bei stabilem Count); Scroll-Fastpath → **p50 10,7 s** |
| `f703b77` | L3 Direkt-URL | `stealth: "balanced"\|"human"`; `/search?q=…` als Primärpfad → navigate 6,4 → 0,9 s → **p50 6,1 s** |
| `364356c` | L4 Deadline | `deadlineMs` (Default 15 s), Phasen-Caps, Teilergebnis + Status-Note statt Wurf (`--deadline 3000` verifiziert) |
| `a31e353` | L5 Einrundig | AI-Overview im selben `page.evaluate` wie die Treffer (Kombi-Kernel via `new Function`) |
| `b79230f` | L6 Goto-Cap | Phase 1: 2,5-s-Interner-Cap, gehaltene Tokens → sofort deferred (nie „nicht auflösbar") → **p50 5,3 s** |
| `61f88f9` | L7 Benchmark | **Ziel erreicht**: p50 4,2 / p95 9,3 s; Parallel 32,2 s; Human-Stichprobe ok; Bericht `test-artifacts/bench-l7-bericht.md` |
| `98b8361` | L8 Doku | project.md/README/next.md nachgezogen |

**Phasen-Breakdown p50 (warm, L7):** navigate 0,5 · serp-wait 0,2 ·
**scroll 3,1** · goto-phase1 0,4 · Rest ≤ 0,1 s. Scroll ist die einzige
nennenswerte Restphase — Diskussion: Breiten-Motor (single-provider) vs.
p95-Killer; Langfrist-Option R6-Pagination (`?start=10`) statt scroll.

## 3. L9 — NID-Gate gegen die Cold-Start-Lücke

Beobachtung: Browser-Fenster da → **8–25-s-Lücke** → Google geht auf.
Ursache: `throttleSearch()` feuerte bei JEDEM Cold-Start, obwohl der Broker
nach Idle-Close oft im selben (historie-tragenden) Profil wiederkam.

- Gate: Throttle nur bei `brokerWasCold()` **und** fehlenden Historie-Cookies.
- **Befund des Agenten**: reiner NID-Check hätte nie gegriffelt — nach
  „Alle ablehnen"-Consent setzt Google NID kaum; `__Secure-ENID` übernimmt
  (searxng#5286). Gate prüft jetzt `NID | __Secure-ENID | SOCS | AEC`.
- Ergebnis: Cold-Connect **10–13 s → 1,0 s**; Frischprofil-Test (Profildir
  zur Seite) bestätigt: Gate feuert korrekt (8–25 s).
- Commit `f8c7b84`. Offener Nebenbefund: `lastSearchAt=0` macht den Throttle
  im ersten Prozess-Suchaufruf zum No-Op (kandidat für Folgeschritt).

## 4. Headless-Arbeit H1–H4 (`plan-headless.md`)

**Frage: „Können wir headless fahren?" — ja, bewiesen.**

| Commit | Schritt | Ergebnis |
|---|---|---|
| `09d25fe` | H1 Analyse | `docs/headless-analysis.md`: webaio fährt `--headless=new` **by default**; Live-Probe bei uns: **`HeadlessChrome/159.0.0.0` leckte in JS-UA UND HTTP-Header**, während `sec-ch-ua` „Google Chrome" sagte (Konsistenz-Widerspruch). Detection-Matrix 16 Vektoren. Bonus: srgb war Playwright-Default; WebGL = echtes AMD-Rendering auch headless |
| `d6d0ba5` | H2 Härtung | UA-Override als Playwright-**Context-Option** (Client-Hints ziehen automatisch nach — sauberer als webaio's Flag), `getChromeMajor()`-Port, `--window-size` headless, DevToolsPrivacyUI, `broker -- --headless`. Fingerprint: `HeadlessChrome` → **`Chrome/159.0.0.0`** ✓, `sec-ch-ua` konsistent ✓ |
| `f4290e3` | H3 Validierung | **36/36 Validator** (×2 Läufe), **0 sorry/captcha über 55 headless-Suchen**, Fingerprint headless ≡ headed (UA, sec-ch-ua, webdriver, plugins, WebGL identisch), Mischbetrieb 9333/9334: 12/12 ok. Judgment: **PRODUKTIVREIF** |
| `3a4d22a` | H4 Doku | project.md §2/§7.4/§9/§10, README, docs §7, next.md §8 |

**Fingerprint-Vergleich (H3, live gemessen):**

| Vektor | headed | headless |
|---|---|---|
| UA (JS + HTTP) | Chrome/159.0.0.0 | Chrome/159.0.0.0 (kein „HeadlessChrome"-Token) |
| sec-ch-ua / -platform | Chrome v159 / Windows | identisch |
| webdriver / plugins / languages | undefined / 5 / de-DE… | identisch |
| outer/inner | Fenster-Rahmen-Δ sichtbar | gespiegelte Viewport-Geometrie, kein Fenster |
| WebGL | ANGLE (AMD RX 7800 XT, D3D11) | **dasselbe** (kein SwiftShader) |

**Entscheidung:** Headless = **Option, nicht Default** (`GOOGLESEARCH_HEADLESS=1`
bzw. `npm run broker -- --headless`). Zuverlässigkeit bewiesen, einziger
Messunterschied ist scroll-p50 +2 s (Rasterizing-Charakter, im Parallelbetrieb
unsichtbar); headed bleibt konservativer Notausgang. Fenster-Ärgernis: behoben.

## 5. Praxistest: Audi-News (headless, ohne Fenster)

Zwei Live-Suchen durchs gehärtete System (`e1f270f`,
`test-artifacts/audi-{2026,2025}.log`):

| Lauf | Wall-Time | Treffer | Deferred | Walls |
|---|---|---|---|---|
| „Audi Nachrichten Top News 2026" | 6,5 s | 8 | 6/6 aufgelöst (8 Snapshot-Einträge upgraded) | 0 |
| „Audi Nachrichten News 2025" | 7,8 s | 9 | 7/7 aufgelöst (9 upgraded) | 0 |

**Inhalt — 2026:** US-Werk vom Aufsichtsrat abgesegnet (Neckarsulm bleibt,
unter Kostendruck); „Operation Kahlschlag": weitere **12.500 Stellen** +
~20 % Grundgehalts-Kürzung; China-Schwäche (nur 7,4 % reine E-Autos).
**Inhalt — 2025:** Audi-Krise trifft die gesamte Region Ingolstadt;
Nachfolger-/Doppelzusammen-Streit (Betriebsrat vs. VW); >80 % des bis 2027
vorgesehenen Stellenabbaus erreicht; CEO Döllner: „2025 den Aufbruch
gestartet".

Anmerkung: JSON-Ausgabe zeigt erste-Pass-URLs (cite-Fallback teils Domain-
Ebene); die Deferred-Runden haben die Deep-Links nachträglich ins
Cache-JSONgerüstet (im Log verifiziert) — genau das S5/S6-Design.

---

## 6. Offene Punkte (kumuliert)

| Punkt | Quelle | Status |
|---|---|---|
| **R8** Fallback-Provider (DDG/Bing/Brave hinter `SearchProvider`) | project.md §11 | größter offener Punkt; webaio-Muster: Engine-Health-Cooldowns |
| **R6** Pagination `?start=10` | §11 | Kandidat, scroll als Determinismus zu ersetzen |
| **A1** Deferred-Jobs vs. Browser-Lock | L7-Bericht | durch L9 teils entschärft, Restbeobachtung offen |
| **Scroll-Diskussion** | L7 | p50-Breiten-Motor; Langfrist: R6 statt scroll |
| **Throttle-No-Op** | L9-Nebenbefund | `lastSearchAt=0` → erster Aufruf prozessweit ungedrosselt |
| **Headless-Default** | H3/H4 | bewusst Option; Umschaltung = Ein-Zeiler + CI-Lane |
| **CI-Kette** | P4 | `npm run check` als Action; Validator manuell |
| KI-Summary-Panel-Detektion | S9 | flaky (1/3) |

## 7. Commit-Ketten (Referenz)

```
improve/robustness-v2.1
  87aebc3  docs: §7.4 pi-webaio Deep-Dive
feat/latency-webaio-speed
  81c5079  Plan L1–L8          64e7b57  L1 Profiling
  6a05e19  L2 Fix-Waits        f703b77  L3 Direkt-URL
  364356c  L4 Deadline         a31e353  L5 Einrundig
  b79230f  L6 Goto-Cap         61f88f9  L7 Benchmark
  98b8361  L8 Doku             3c8fe0f  Brief L9 / f8c7b84 L9 NID-Gate
feat/headless-option
  e6aa682  Plan H1–H4          09d25fe  H1 Analyse
  d6d0ba5  H2 Härtung          f4290e3  H3 Validierung
  3a4d22a  H4 Doku             e1f270f  Audi-Praxistest (headless)
```
