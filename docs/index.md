# docs/ — Directory

## Living documentation (repo root)

| File | Content |
|---|---|
| [`../README.md`](../README.md) | User first view: project story, tool/command reference, architecture tree, operations, anti-detection, troubleshooting |
| [`../project.md`](../project.md) | Deep documentation: architecture in detail, DOM/Google knowledge, issue chronology, competitive research, learnings, backlog (§11) |
| [`../next.md`](../next.md) | Open items (AI-summary flakiness, A1 cold start; R6/R8/CI done) |
| [`../plan-refactor-v2.md`](../plan-refactor-v2.md) | Completed plan (V1–V8): structural migration per R/D/Q; V8 closing smoke green, merged into `master` |
| [`headless-analysis.md`](headless-analysis.md) | Headless analysis + detection matrix + H2-/H3 migration (H1–H4) |

## docs/

| File | Content |
|---|---|
| [`PLAN-pi-integration.md`](PLAN-pi-integration.md) | Research documentation: Pi extension integration (SERP + extensions.md evaluation) |
| [`index.md`](index.md) | This directory |

## Archive (`docs/archive/`, history — no longer maintained)

| File | Content |
|---|---|
| [`archive/plan-refactoring.md`](archive/plan-refactoring.md) | R1–R7: tsconfig modernization, config.ts, search.ts split, parserDom.js→.ts, type-aware ESLint, state.ts |
| [`archive/plan-latency.md`](archive/plan-latency.md) | L1–L8: latency (p50 4.2 s / p95 9.3 s warm reached) |
| [`archive/plan-headless.md`](archive/plan-headless.md) | H1–H4: headless hardening + validation (production-ready) |
| [`archive/plan-ddg-parallel.md`](archive/plan-ddg-parallel.md) | D1–D3: DuckDuckGo as parallel additional engine |
| [`archive/plan-search-quality.md`](archive/plan-search-quality.md) | Q1–Q3: more/better/fresher results, deferred honesty |
| [`archive/plan-bing-ddg-ai.md`](archive/plan-bing-ddg-ai.md) | A0–B2: Bing as third engine (Turnstile `count=` trick) + DuckDuckGo AI search (DuckAssist/Duck.ai) |
| [`archive/plan-bing-repair.md`](archive/plan-bing-repair.md) | Bing filler repair: s1 diagnosis (probe matrix, qs=ns as the only lever) → s2 guard (serp-quality.ts) → s3 qs=ns retry → s4 review (§6 = implementation status) |
| [`archive/plan-r6-r8.md`](archive/plan-r6-r8.md) | R6 Pagination (`?start=10`, budget rule, URL dedupe) + R8 SearchProvider/Fallback/Consensus/Engine-Health-Cooldowns |
| [`archive/next-2026-12.md`](archive/next-2026-12.md) | Predecessor state of the living `next.md` (status updates S1–S10, L1–L8, H1–H4, CAES-token diagnosis) |

Completed agent briefs: [`../tools/agent-prompts/archive/`](../tools/agent-prompts/archive/)
(S1–S10, D1–D3, H1–H4, L1–L9, Q1–Q3, R1–R7, V1–V8); live smoke evidence from V8:
[`../test-artifacts/v8-smoke/`](../test-artifacts/v8-smoke/).