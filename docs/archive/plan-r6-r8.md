
# Report

## Was ich gemacht habe
Projekt-Recherche gelesen (README.md, project.md §7.4/§11, next.md, src/search.ts, engines.ts, duckduckgo.ts, bing.ts, types.ts, status.ts, deadline.ts, persist.ts, navigate.ts, dedupe.ts, goto.ts, paths.ts, errors.ts, .pi/extensions/pi-search.ts + lib/schemas.ts, test/engines.test.ts, test/offline.ts, package.json) und den pi-webaio-Clone (`test-artifacts/pi-webaio`) ausgewertet: Engine-Health-Cooldowns (`src/search.ts` Z. 25–156: 2 Failures → 10 min; Google threshold 6 / 1 min), Pagination (`bin/google-cdp-broker.mjs` Z. 399–408, 1655+: `?start=` stride 10, `GOOGLE_PAGE_BUDGET_FLOOR_MS = 2000`, `GOOGLE_PAGE_EXTRACT_BUDGET_MS = 3500`, Page-2+-Failure → degrade statt discard), Consensus-Score (`scoreAndRankResults`: engine-weight-Summe + `(nEngines−1)×2` Consensus-Bonus, Domain-Cap 2).

## Ergebnis: Design-Dokument `docs/plan-r6-r8.md` (Text)

### Teil 1 — R8: SearchProvider + Fallback + Cooldowns + Consensus

**Dateien (neu):** `src/provider.ts` (Interface + Fallback-Plan, browserfrei), `src/health.ts` (Health-Store + Persistenz), `src/consensus.ts` (Ranking), `src/urls.ts` (URL-Normalisierung, geteilt mit R6).

**1.1 SearchProvider-Interface** (in `src/provider.ts`; Begründung neues Modul statt engines.ts: engines.ts bleibt Merge-Regeln der parallelen Sektionen, provider.ts wird die Schicht darüber — Provider-Auswahl/Health/Fallback; beide browser-/playwright-frei, stub-testbar):

```ts
// src/provider.ts
import type { EngineRunner, EngineRunOutcome } from "./engines.js";

export interface SearchProvider {
  readonly id: EngineId;          // google | duckduckgo | bing
  readonly weight: number;        // Ranking-Gewicht (google 10, bing 3, ddg 2)
  readonly run: EngineRunner;     // bestehender Runner-Contract (search.ts registriert)
}

/** Resultat der Provider-Planung (vor den Läufen). */
export interface ProviderPlan {
  /** Aktive Provider (nicht im Cooldown). */
  providers: Partial<Record<EngineId, SearchProvider>>;
  /** engines, die im Cooldown übersprungen wurden (+ Note-Text je Engine). */
  skipped: { id: EngineId; note: string }[];
  /** Referenz-Engine (referenceEngine()-Regel, engines.ts). */
  reference: EngineId;
}

export function planProviders(
  engines: EngineId[],
  runners: Partial<Record<EngineId, EngineRunner>>,
  health: EngineHealthStore,   // src/health.ts
  now?: () => number,          // injizierbar für Tests (Fake-Clock)
): ProviderPlan;
```

**Runner-Verpackung:** Die bestehenden Runner (`googleEngineRun`/`ddgEngineRun`/`bingEngineRun` in search.ts) bleiben unverändert; search.ts baut daraus `SearchProvider[]` (Gewichte-Konstante `PROVIDER_WEIGHTS: Record<EngineId, number> = { google: 10, bing: 3, duckduckgo: 2 }` — webaio-Muster) und reicht sie an `planProviders()`; `orchestrateEngines()` bekommt weiterhin `runners` (aus den Providern abgeleitet). Keine Signature-Änderung an duckduckgo.ts/bing.ts.

**1.2 Engine-Health-Cooldowns** (`src/health.ts`, webaio-Muster `src/search.ts` Z. 25–156):

```ts
export interface EngineHealthRecord {
  successes: number;
  consecutiveFailures: number;
  coolDownUntil?: number;        // epoch ms
  lastFailureAt?: number;
  lastFailureReason?: string;
}

export interface EngineHealthStore {
  get(id: EngineId): EngineHealthRecord | undefined;
  /** true = laufen lassen (Cooldown abgelaufen → Reset). */
  isAvailable(id: EngineId, now?: number): boolean;
  recordSuccess(id: EngineId, latencyMs: number): void;
  recordFailure(id: EngineId, reason: string): void;
  /** Nur Tests: In-Memory-Store leeren + Persistenz-Datei löschen. */
  reset(): void;
}

export function createEngineHealthStore(
  opts?: { now?: () => number; persistPath?: string },
): EngineHealthStore;
```

- **Thresholds:** generisch `FAILURE_THRESHOLD = 2` → `COOLDOWN_MS = 10 min`; Google eigene laxere Threshold `GOOGLE_FAILURE_THRESHOLD = 6` („life-depends leniency"), gleicher 10-min-Cooldown (webaio fährt dort 1 min — unser Google-Lauf ist teuer; Tuning-Konstanten, im Plan dokumentiert).
- **Was zählt als Failure:** Runner wirft (CaptchaError/GoogleSearchError) ODER Teilergebnis mit 0 Treffern / canary-drift. Reine Deferred-Notes zählen NICHT (Q2-Semantik). Success (≥1 Treffer, kein Wurf) setzt `consecutiveFailures = 0` + `coolDownUntil = undefined`.
- **Persistenz:** `.cache/engine-health.json` (`Record<EngineId, EngineHealthRecord>`, via `CACHE_DIR` aus paths.ts). Lazy-Load beim ersten `get()`, Schreib-through bei Mutation (fire-and-forget, Fehler geschluckt — wie saveSnapshot). Begründung: Pi-Sessions starten/enden häufig; ein In-Memory-only-Store würde Cooldowns bei jedem Neustart verlieren. Reset-Semantik wie `state.ts` (Test-Reset löscht File + Map).

**1.3 Auto-Switch-Trigger + Fallback-Kette** (in `src/provider.ts`, verdrahtet in search.ts nach `orchestrateEngines()`):

```ts
/** Fallback-Trigger-Klassifikation (status.ts oder provider.ts). */
export type FallbackTrigger =
  | { trigger: false }
  | { trigger: true; reason: string };  // z. B. "captcha", "0 Treffer (degraded)", "error: <msg>"

export function classifyFallback(
  outcome: { err?: unknown; section?: EngineSearchSection },
): FallbackTrigger;
```

Regeln:
1. **Referenz wirft** (`CaptchaError` → reason `"captcha"`; sonst `"error: <msg>"`) → Trigger.
2. **Referenz degraded** mit Zero-Hit-/Canary-Note (`/0 Treffer|Selector-Drift/` gegen section.status.notes) → Trigger.
3. **Nur Deadline-Cut-Note** → kein Trigger (keine Zeit für Fallback ohnehin).
4. **Budget-Gate:** `deadline.remainingMs() > 0` sonst kein Fallback.

Fallback-Flow in `googleSearch()` (search.ts): nach `orchestrateEngines()` bei Trigger → `fallbackOrder` = konfigurierte Nicht-Referenz-Engines (Reihenfolge: bing, duckduckgo — Bing vor DDG, da stabilere Wall-Story), die (a) nicht schon erfolgreich gelaufen sind (Sektion mit Treffern vorhanden → direkt promote, kein zweiter Lauf) und (b) `isAvailable()` sind → sequenziell `provider.run()` innerhalb des Rest-Budgets; erster Lauf mit ≥1 Treffer wird Referenz (top-level results/aiSummary/status), die übrigen Sektionen bleiben erhalten; Status-Notes: `"fallback: <ref> → <new> (<Grund>)"` + Health-Records für alle Beteiligten. Beide fallen aus → bisheriges Wurf-Verhalten (+ Cooldown-Note). Cooldown-Skips vor dem Lauf: Note `"engine-health: <id> im Cooldown übersprungen"` an der Referenz-Sektion (degraded).

`SearchOptions.fallback?: boolean` (Default **true**, wenn google konfiguriert ist — Rückwärtskompat: bisheriges Verhalten ist „google wirft = Wurf"; der Fallback macht daraus ein Teilergebnis; Opt-out für reine Vergleichsläufe) — Tool-Parameter `fallback` (bool) in schemas.ts/pi-search.ts.

**1.4 Consensus-Ranking** (`src/consensus.ts`):

```ts
/** URL-Normalisierung für Dedupe (geteilt mit R6-Pagination). */
export function canonicalUrl(url: string): string | null;
// lower-case Host, "www." weg, Trailing-Slash weg, Pfad+Query bleiben; ""/unparsebar → null

export interface ConsensusResult {
  url: string;
  title: string;
  snippet: string;
  foundIn: EngineId[];          // Engines, die diese URL gebracht haben
  score: number;                // weightSum + (foundIn.length - 1) * 2
}

export function rankConsensus(
  sections: Partial<Record<EngineId, EngineSearchSection>>,
  limit: number,                // = numResults
): ConsensusResult[];
```

- Buckets per `canonicalUrl` (URL-lose Treffer `url: ""` bleiben einzeln stehen, wie in dedupe.ts), Score = Gewichtssumme + Consensus-Bonus `(n−1)×2` (webaio-Formel), stabiler Tiebreak (erstes Vorkommen in Engine-Reihenfolge google > bing > ddg). Domain-Dedupe (max. 2/Domain) läuft NACH dem Scoring als Reorder-Pass (`applyDomainDedupe` aus dedupe.ts wiederverwenden).
- **Anwendung:** `SearchOptions.ranking?: "reference" | "consensus"` (Default `"reference"` — Rückwärtskompatibilität; `"consensus"` top-level = gemergte Liste, per-Engine-Sektionen bleiben). `SearchResult` bekommt optionales `foundIn?: EngineId[]`; `SearchResponse.ranking?: "reference" | "consensus"`. Tool-Parameter `ranking` (s4) + `RESULT_ITEM_SCHEMA.foundIn` (schemas.ts).

### Teil 2 — R6: Pagination

**2.1 Tool-/Options-Parameter:** `SearchOptions.pages?: number` (1–3, Default **1** = Opt-in; Tool-Parameter `pages` mit Beschreibung „?start=10-Pagination für >10 Treffer"). Bewusst kein Auto-Upgrade bei numResults>10 (Deadline-Risiko), stattdessen promptGuideline: „pages: 2 wenn numResults > 10".

**2.2 URL-Aufbau** (`src/navigate.ts`): `buildSearchUrl(query, hl, filters, start?: number)` — `start > 0` → `params.set("start", String(start))` (Stride 10: start ∈ {10, 20}; webaio `GOOGLE_PAGE_STRIDE = 10`). Reine Funktion → unit-testbar. `SearchFilters` bleibt unverändert.

**2.3 Merge + Dedupe (browserfreier Kern):**

```ts
// src/search.ts oder kleiner Helfer in consensus.ts (canonicalUrl reuse)
export interface PageMergeResult {
  results: SearchResult[];        // merged, deduped, repositioniert
  pages: { start: number; added: number; error?: string }[];
}
export function mergeSerpPages(
  page1: RawResult[], extraPages: RawResult[][], // pro Seite rohe Parser-Ergebnisse
  numResults: number,
): PageMergeResult;
```

URL-Dedupe über Seiten via `canonicalUrl` (Set), Positionen neu ab 1, dann `mapParsedResults`-Pfad (Domain-Dedupe → Slice) unverändert.

**2.4 Flow in `googleEngineRun()`** (nach `extractPhase`, vor `gotoPhase`):
- Loop `start ∈ {10, 20, …}` solange `pages > 1` und `results.length < numResults`:
  - **Budget-Regel (webaio):** `deadline.remainingMs() >= PAGE_BUDGET_FLOOR_MS (2_000)` sonst break (2. Seite nur attempted, wenn Restbudget reicht).
  - `page.goto(buildSearchUrl(…, start))` auf **derselben Page** (kein zweiter Page nötig — SERP identischer Query), Extract-Cap `min(remainingMs, PAGE_EXTRACT_BUDGET_MS = 3_500)` (Sparse-Seite kann die Suche nicht verbrennen).
  - Phase-Timings `paginate-2`/`paginate-3` + `deadline.notePhase()`; `step("Seite 2 laden…")`.
- **Failure-Semantik (webaio):** Page-1-Fehler propagiert wie bisher; Page-2+-Fehler (Nav-Fehler, Wall, leere Seite) → **degrade**: gemergte Seite-1-Ergebnisse bleiben, Status-Note `"pagination: Seite <n> fehlgeschlagen (<Grund>)"`, Level via `classifyStatus`.
- **Parser-Dedupe:** URL-Dedupe gegen Seiten-1-Set (2.3); Sitelinks/Wiederholer innerhalb einer Seite filtriert `mapParsedResults` schon.
- Cache/Snapshot: keine Schema-Änderung (merged `results`); `phaseTimings` trägt die paginate-Phasen. DDG/Bing bleiben Seite-1-only (DDG-`s=`/Bing-`first=`-Parameter = explizit out of scope).

### Teil 3 — Test-Plan

| Test-Datei | Deckung |
|---|---|
| `test/pagination.test.ts` (neu, headless-unit) | `buildSearchUrl(…, 10/20)`; `mergeSerpPages`: Dedupe über Seiten, Reposition, Page-2-Fehler → degrade; Budget-Regel (Fake-Clock: remaining < 2000 → kein Versuch) |
| `test/provider.test.ts` (neu) | `planProviders`: Cooldown-Skip + Note; `classifyFallback`: CaptchaError/degraded-0-Treffer/deadline-only/ok; Fallback-Kette mit Stub-Runnern (google wirft → bing promote; beide werfen → Wurf; bing-Sektion schon vorhanden → promote ohne zweiten Lauf) |
| `test/health.test.ts` (neu) | Threshold 2 vs. Google 6, Cooldown-Reset nach Ablauf (injizierter `now`), Persistenz-Roundtrip `.cache/engine-health.json` (echte Ablage wie engines.test.ts Cache-Roundtrip, Slug danach weg), `reset()` |
| `test/consensus.test.ts` (neu) | `canonicalUrl` (www/trailing-slash/query/leer), Score = weightSum + (n−1)×2, foundIn-Aggregation, Domain-Cap-Reorder, Tiebreak-Stabilität, Single-Engine-Passthrough |
| `test/fixtures/serp-page2.html` (neu) | Offline-Fixture: `test/offline.ts`-Pfad (headless `setContent`) parst eine echte Seite-2-Serp gegen `?start=10`-Snapshot (Snapshot aus `.cache/google/` nach erstem Live-Pagination-Lauf ziehen; Notfalls `test-artifacts/`) |
| Bestehend | `test/engines.test.ts`/`status.test.ts`/`query-filters.test.ts`/`psearch-args.test.ts` müssen unverändert grün bleiben (additiv); `npm run check` (lint + 2× typecheck + test + test:offline) grün am Ende jedes Steps s2–s4 |

**Reihenfolge:** s2 = R6 (`urls.ts`/`canonicalUrl` → navigate.ts → search.ts-Loop → types/schemas/extension → Tests) → s3 = R8a (`health.ts` → `provider.ts` → search.ts-Verdrahtung → Tests) → s4 = R8b (`consensus.ts` → ranking-Option + Extension-Parameter `pages`/`ranking`/`fallback` + renderCall-Badges → Tests).

### Offene Fragen / Hinweise für den Orchestrator
1. **Datei schreiben:** Role war read-only — `docs/plan-r6-r8.md` muss aus diesem Report erzeugt werden (s2-Schritt oder Orchestrator).
2. **`pages`-Default:** Opt-in (1) gewählt statt Auto bei numResults>10 (Deadline-Risiko); Alternative: Auto-2 bei numResults>10 mit Budget-Gate.
3. **Health-Persistenz:** `.cache/engine-health.json` über Prozess-Neustarts hinweg (Vorschlag); In-Memory-only wäre billiger, verliert aber Cooldowns bei jedem Pi-Neustart.
4. **Google-Cooldown-Dauer:** webaio nutzt 1 min bei Threshold 6; Vorschlag hier 10 min bei Threshold 6 (unser Google-Lauf ist teuer) — Tuning-Konstante.
5. **DDG/Bing-Pagination** bewusst out of scope (nur Google `?start=`).
6. **Fallback-Default:** `fallback: true` wenn google konfiguriert — kippt den bisher harten Wurf-Pfad in ein Teilergebnis; wer den harten Wurf will, setzt `fallback: false` (Vergleichsläufe/Tests).

## Orchestrator-Entscheidungen (2026-12-21)

1. **Plan-Datei:** erledigt (diese Datei).
2. **`pages`-Default:** 1 (opt-in) — wie geplant; promptGuideline „pages: 2 wenn numResults > 10".
3. **Health-Persistenz:** ja, `.cache/engine-health.json` (Schreib-through, Lazy-Load).
4. **Google-Cooldown:** 10 min @ Threshold 6 (Tuning-Konstanten in `health.ts`).
5. **DDG/Bing-Pagination:** out of scope (nur Google `?start=`).
6. **`fallback`-Default:** `true`, wenn google konfiguriert; `fallback: false` = bisheriger harter Wurf-Pfad.

Reihenfolge: s2 = R6 → s3 = R8a (health + provider + Fallback) → s4 = R8b (consensus + Extension-Parameter `pages`/`ranking`/`fallback`).
