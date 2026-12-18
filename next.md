# NEXT — Offene Punkte

**Stand:** 2026-12-18, Branch `refactor/v2-status` (Refactoring v2: V1–V7
erledigt, V8 = Abschluss-Smoke).

Lebende Datei — nur **offene** Punkte. Erledigte Pläne, Agent-Briefe und die
früheren Status-Updates der lebenden Datei:

- **Historie der Pläne:** [`docs/archive/`](docs/archive/) — `plan-refactoring.md`
  (R1–R7), `plan-latency.md` (L1–L8), `plan-headless.md` (H1–H4),
  `plan-ddg-parallel.md` (D1–D3), `plan-search-quality.md` (Q1–Q3),
  `next-2026-12.md` (vollständiger Vorgänger-Stand dieser Datei mit allen
  Status-Updates S/L/H)
- **Ergebnis-Doku:** [`project.md`](project.md) (Architektur, Problemchronik,
  Backlog-Tabelle R1–R8 in §11) + [`README.md`](README.md) (Betrieb)
- **Laufender Plan:** [`plan-refactor-v2.md`](plan-refactor-v2.md), Agent-Briefe
  in `tools/agent-prompts/` (erledigte Briefe: `tools/agent-prompts/archive/`)

---

## Offene Punkte

| # | Punkt | Aufwand | Kontext |
|---|---|---|---|
| R8 | **Fallback-Provider** (DDG/Bing/Brave keyless) hinter `SearchProvider`-Interface — DDG ist seit D1–D3 als parallele Zusatz-Engine dabei, ein automatischer Fallback bei Google-Wall fehlt noch; mit ihm: Consensus-Ranking + Engine-Health-Cooldowns (pi-webaio-Muster) | groß | project.md §7.4/§11 |
| R6 | **Pagination** `?start=10` mit URL-Dedupe (Google ignoriert `num` und rendert ~10/Seite); webaio's Deadline-Budget-Regel („2. Seite nur attempted, wenn Restbudget reicht") ist das produktive Vorbild | mittel | project.md §7.4 |
| CI | **CI-Kette**: GitHub Action / Pre-Commit-Hook für `npm run check`; `validate:bundesliga` als manuell ausgelöster Workflow (ggf. mit Headless-Lane) | klein | project.md §11 P4 |
| AI-Flaky | **KI-Summary-Panel-Detektion flaky** (Beobachtung S9: 1/3 — Panel-Vorhandensein schwankt); Kandidat für R5/Canary-Schärfung | klein | Historie `docs/archive/next-2026-12.md` §7 |
| A1 | **Cold-Start-Lock-Contention** (L7-Einzelfund: Cold-Samples 2/3 warteten 11–13,6 s auf `connect`, weil Deferred-Hintergrundjobs aus Sample 1 den Browser zu halten schienen) — Backlog-Kandidat, keine Zielwert-Verletzung | klein | Historie `docs/archive/next-2026-12.md` §7 |
| V8 | **Abschluss-Smoke** aus `plan-refactor-v2.md`: `test:live "Volleyball"` + Engine-Parität (manuell), dann Plan archivieren oder mit Erledigt-Marker | klein | plan-refactor-v2.md §S8 |

Weitere Backlog-Kandidaten (R4 Host-Fingerprint, R5 AI-Overview-`sources[]`,
P1 Interstitial-Wall-Typ + Wall-Metriken): Backlog-Tabelle in
[`project.md`](project.md) §11.