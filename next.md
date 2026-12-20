# NEXT — Offene Punkte

**Stand:** 2026-12-20, `master` (Bing + DDG-AI: A0–B2 erledigt, Abschluss-Smoke
`npm run check` + Triple-Parallel-Test grün).

Lebende Datei — nur **offene** Punkte. Erledigte Pläne, Agent-Briefe und die
früheren Status-Updates der lebenden Datei:

- **Historie der Pläne:** [`docs/archive/`](docs/archive/) — `plan-refactoring.md`
  (R1–R7), `plan-latency.md` (L1–L8), `plan-headless.md` (H1–H4),
  `plan-ddg-parallel.md` (D1–D3), `plan-search-quality.md` (Q1–Q3),
  `plan-bing-ddg-ai.md` (A0–B2: Bing als dritte Engine + DDG-AI-Suche),
  `next-2026-12.md` (vollständiger Vorgänger-Stand dieser Datei mit allen
  Status-Updates S/L/H)
- **Ergebnis-Doku:** [`project.md`](project.md) (Architektur, Problemchronik,
  Backlog-Tabelle R1–R8 in §11) + [`README.md`](README.md) (Betrieb)
- **Letzter Plan:** [`plan-bing-ddg-ai.md`](docs/archive/plan-bing-ddg-ai.md)
  (A0–B2 erledigt), Agent-Briefe in `tools/agent-prompts/archive/`

---

## Offene Punkte

| # | Punkt | Aufwand | Kontext |
|---|---|---|---|
| R8 | **Fallback-Provider** (DDG/Bing/Brave keyless) hinter `SearchProvider`-Interface — DDG (D1–D3) und Bing (A0–A4) sind als parallele Engines live, ein automatischer Fallback bei Google-Wall fehlt noch; mit ihm: Consensus-Ranking + Engine-Health-Cooldowns (pi-webaio-Muster) | groß | project.md §7.4/§11 |
| R6 | **Pagination** `?start=10` mit URL-Dedupe (Google ignoriert `num` und rendert ~10/Seite); webaio's Deadline-Budget-Regel („2. Seite nur attempted, wenn Restbudget reicht") ist das produktive Vorbild | mittel | project.md §7.4 |
| CI | **CI-Kette**: GitHub Action / Pre-Commit-Hook für `npm run check`; `validate:bundesliga` als manuell ausgelöster Workflow (ggf. mit Headless-Lane) | klein | project.md §11 P4 |
| AI-Flaky | **KI-Summary-Panel-Detektion flaky** (Beobachtung S9: 1/3 — Panel-Vorhandensein schwankt); Kandidat für R5/Canary-Schärfung | klein | Historie `docs/archive/next-2026-12.md` §7 |
| A1 | **Cold-Start-Lock-Contention** (L7-Einzelfund: Cold-Samples 2/3 warteten 11–13,6 s auf `connect`, weil Deferred-Hintergrundjobs aus Sample 1 den Browser zu halten schienen) — Backlog-Kandidat, keine Zielwert-Verletzung | klein | Historie `docs/archive/next-2026-12.md` §7 |

Weitere Backlog-Kandidaten (R4 Host-Fingerprint, R5 AI-Overview-`sources[]`,
P1 Interstitial-Wall-Typ + Wall-Metriken): Backlog-Tabelle in
[`project.md`](project.md) §11.