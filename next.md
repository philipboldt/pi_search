# NEXT — Offene Punkte

**Stand:** 2026-12-21, `master` (R6 Pagination, R8 SearchProvider/Fallback/
Consensus/Engine-Health-Cooldowns, CI-Kette und **Bing-Filler-Reparatur**
erledigt — `npm run check` grün, 230/230 Tests;
Pläne: `docs/archive/plan-r6-r8.md` + `docs/archive/plan-bing-repair.md`).

Lebende Datei — nur **offene** Punkte. Erledigte Pläne, Agent-Briefe und die
früheren Status-Updates der lebenden Datei:

- **Historie der Pläne:** [`docs/archive/`](docs/archive/) — `plan-refactoring.md`
  (R1–R7), `plan-latency.md` (L1–L8), `plan-headless.md` (H1–H4),
  `plan-ddg-parallel.md` (D1–D3), `plan-search-quality.md` (Q1–Q3),
  `plan-bing-ddg-ai.md` (A0–B2: Bing als dritte Engine + DDG-AI-Suche),
  `plan-r6-r8.md` (R6 Pagination + R8 Provider/Fallback/Consensus/Cooldowns),
  `plan-bing-repair.md` (Bing-Filler-SERPs: Diagnose → Quality-Guard →
  qs=ns-Retry),
  `next-2026-12.md` (vollständiger Vorgänger-Stand dieser Datei mit allen
  Status-Updates S/L/H)
- **Ergebnis-Doku:** [`project.md`](project.md) (Architektur, Problemchronik,
  Backlog-Tabelle R1–R8 in §11) + [`README.md`](README.md) (Betrieb)
- **Letzter Plan:** [`plan-bing-repair.md`](docs/archive/plan-bing-repair.md)
  (Bing-Filler erledigt: Guard `src/serp-quality.ts` + qs=ns-Retry in
  `src/bing.ts`), Agent-Briefe in `tools/agent-prompts/archive/`

---

## Offene Punkte

| # | Punkt | Aufwand | Kontext |
|---|---|---|---|
| AI-Flaky | **KI-Summary-Panel-Detektion flaky** (Beobachtung S9: 1/3 — Panel-Vorhandensein schwankt); Kandidat für R5/Canary-Schärfung | klein | Historie `docs/archive/next-2026-12.md` §7 |
| A1 | **Cold-Start-Lock-Contention** (L7-Einzelfund: Cold-Samples 2/3 warteten 11–13,6 s auf `connect`, weil Deferred-Hintergrundjobs aus Sample 1 den Browser zu halten schienen) — Backlog-Kandidat, keine Zielwert-Verletzung | klein | Historie `docs/archive/next-2026-12.md` §7 |
| B1-UA | **Broker-Default-UA ist headless** (`HeadlessChrome/…`): s1-Diagnose zeigte, dass Bing-`ERR_CONNECTION_CLOSED`-Drops unter headed-Betrieb messbar seltener waren. UA-Herkunft des Brokers prüfen (headed-Flag durchreichen oder UA-Cover im Broker-Start) | klein | `docs/archive/plan-bing-repair.md` §1 |
| B2-Phases | **Doppelte `bing-*`-Phasennamen bei qs=ns-Retry**: `loadBingSerpAttempt()` meldet `bing-navigate/bing-wait/bing-extract` pro Wurf → Konsumenten (bench-latency, Reports) summieren je Phase 2×. Namenserweiterung (`-retry`) oder Konsumer-Seite dokumentieren | klein | s4-Review-Issue 5 |
| B3-Note | **Retry-Note bei deadline-abgeschnittenem Zweitwurf** sagt „Retry gefahren", obwohl die Ratio aus dem Erstwurf stammt — Wortlaut differenzieren ("(Zweitwurf deadline-abgeschnitten)") | winzig | s4-Review-Issue 6 |

Weitere Backlog-Kandidaten (R4 Host-Fingerprint, R5 AI-Overview-`sources[]`,
P1 Interstitial-Wall-Typ + Wall-Metriken): Backlog-Tabelle in
[`project.md`](project.md) §11.