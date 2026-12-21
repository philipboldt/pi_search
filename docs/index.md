# docs/ — Verzeichnis

## Lebende Doku (Repo-Root)

| Datei | Inhalt |
|---|---|
| [`../README.md`](../README.md) | Nutzer-Erstansicht: Project-Story, Tool-/Command-Referenz, Architektur-Baum, Betrieb, Anti-Erkennung, Troubleshooting |
| [`../project.md`](../project.md) | Tiefendoku: Architektur im Detail, DOM-/Google-Wissen, Problemchronik, Wettbewerbsrecherche, Learnings, Backlog (§11) |
| [`../next.md`](../next.md) | Offene Punkte (KI-Summary-Flakiness, A1-Cold-Start; R6/R8/CI erledigt) |
| [`../plan-refactor-v2.md`](../plan-refactor-v2.md) | Erledigter Plan (V1–V8): Struktur-Nachzug nach R/D/Q; V8-Abschluss-Smoke grün, gemergt nach `master` |
| [`headless-analysis.md`](headless-analysis.md) | Headless-Analyse + Detection-Matrix + H2-/H3-Nachzug (H1–H4) |

## docs/

| Datei | Inhalt |
|---|---|
| [`PLAN-pi-integration.md`](PLAN-pi-integration.md) | Recherche-Doku: Pi-Extension-Integration (SERP + extensions.md-Auswertung) |
| [`index.md`](index.md) | Dieses Verzeichnis |

## Archiv (`docs/archive/`,historie — nicht mehr pflegen)

| Datei | Inhalt |
|---|---|
| [`archive/plan-refactoring.md`](archive/plan-refactoring.md) | R1–R7: tsconfig-Modernisierung, config.ts, search.ts-Split, parserDom.js→.ts, type-aware ESLint, state.ts |
| [`archive/plan-latency.md`](archive/plan-latency.md) | L1–L8: Latenz (p50 4,2 s / p95 9,3 s warm erreicht) |
| [`archive/plan-headless.md`](archive/plan-headless.md) | H1–H4: Headless-Härtung + Validierung (produktivreif) |
| [`archive/plan-ddg-parallel.md`](archive/plan-ddg-parallel.md) | D1–D3: DuckDuckGo als parallele Zusatz-Engine |
| [`archive/plan-search-quality.md`](archive/plan-search-quality.md) | Q1–Q3: mehr/bessere/frischere Treffer, Deferred-Honesty |
| [`archive/plan-bing-ddg-ai.md`](archive/plan-bing-ddg-ai.md) | A0–B2: Bing als dritte Engine (Turnstile-`count=`-Trick) + DuckDuckGo-AI-Suche (DuckAssist/Duck.ai) |
| [`archive/plan-bing-repair.md`](archive/plan-bing-repair.md) | Bing-Filler-Reparatur: s1-Diagnose (Probe-Matrix, qs=ns als einziger Kipp) → s2-Guard (serp-quality.ts) → s3-qs=ns-Retry → s4-Review (§6 = Implementierungsstand) |
| [`archive/plan-r6-r8.md`](archive/plan-r6-r8.md) | R6 Pagination (`?start=10`, Budget-Regel, URL-Dedupe) + R8 SearchProvider/Fallback/Consensus/Engine-Health-Cooldowns |
| [`archive/next-2026-12.md`](archive/next-2026-12.md) | Vorgänger-Stand der lebenden `next.md` (Status-Updates S1–S10, L1–L8, H1–H4, CAES-Token-Diagnose) |

Erledigte Agent-Briefe: [`../tools/agent-prompts/archive/`](../tools/agent-prompts/archive/)
(S1–S10, D1–D3, H1–H4, L1–L9, Q1–Q3, R1–R7, V1–V8); Live-Smoke-Belege von V8:
[`../test-artifacts/v8-smoke/`](../test-artifacts/v8-smoke/).