# L7 — Abschluss-Bericht: Latency-Benchmark (plan-latency.md)

Datum: 2026-12-13 · Branch `feat/latency-webaio-speed` · HEAD `b79230f` (L6)
`npm run check`: **grün** (eslint, tsc, 21 Tests, Offline-Kette — Exit 0)

## Ziel vs. Ist

| Metrik | Ziel | Ist | Bewertung |
|---|---|---|---|
| Warm p50 (10 Samples) | ≤ 10 s | **4,2 s** | ✅ (Stretch < 8 s ebenfalls) |
| Warm p95 | ≤ 15 s | **9,3 s** | ✅ |
| Stretch p50 < 8 s | < 8 s | 4,2 s | ✅ |
| Cold (3 Samples) | ohne Zielwert | p50 17,3 s / p95 20,5 s | ⚠️ siehe Abweichung A1 |
| Stealth-Human (3 Suche) | ohne Zielwert | 10,3 / 13,0 / 9,5 s | ✅ als Notausgang funktionsfähig |
| Parallel 18 Suchen | ≤ ~60 s | **32,2 s** | ✅ (S7-Baseline 51,6 s → −38 %) |
| Validator | 18/18 ok | **18/18** | ✅ |
| Tests/Check | grün | grün | ✅ |

## Phasen-Breakdown p50 (warm)

| Phase | p50 | p95 |
|---|---|---|
| connect | 0,0 s | 0,0 s |
| navigate | 0,5 s | 1,0 s |
| serp-wait | 0,2 s | 0,2 s |
| **scroll** | **3,1 s** | **7,6 s** |
| extract | 0,0 s | 0,0 s |
| goto-phase1 | 0,4 s | 0,6 s |
| snapshot | 0,1 s | 0,1 s |
| **total** | **4,2 s** | **9,3 s** |

Restkosten dominiert `scroll` (Stabilize-Runden mit 300–600-ms-Fenstern ×
bis 3 Runden + Early-Exit-Schwelle). Alle anderen Phasen ≤ 0,5 s.

## Parallel-Regression (validate:bundesliga)

- Wall-Time: **32,2 s** gesamt (Stagger 1500 ms) — pro Suche min 3,3 /
  median 5,2 / max 8,2 s. S7-Baseline: 51,6 s.
- **18/18 Teams mit validem Top-Treffer**, 0 kaputte URLs.
- Deferred-Zähler: **83 Tokens deferred, 77 post-deferred aufgelöst**.
- Via-Verteilung: first-pass `goto: 34, cite: 20`; post-deferred
  `goto: 51, cite: 3`.
- 16/18 Läufe `degraded` — Notes ausschließlich „/goto-Token deferred
  (Hintergrund-Job)“ (+2× „1 Treffer ohne auflösbare URL verworfen“).

## Abweichungen / Auffälligkeiten

- **A1 — Cold-Samples 2+3 mit `connect` 11–13,6 s**: `--cold` killt den
  Broker nur vor Sample 1; Sample 1 läuft 10,5 s durch, aber die
  Deferred-Hintergrundjobs aus Sample 1 (resolveDeferred-Runden, Budget bis
  400 s) halten offenbar den Browser/das Lock — Sample 2/3 warten lang auf
  `connect` und reißen die 15-s-Deadline (`serp-wait abgeschnitten`).
  Vermutung: Browser-Lock-Contention mit Deferred-Jobs, kein Broker-Start.
  Kein Fix (L7-Regel) — Kandidat für Backlog.
- **A2 — scroll variiert stark** (2,0–7,6 s): SERP-Abhängig (Ad-/News-Blöcke
  verzögern Stabilität). Ursache des p95 9,3 s.
- **A3 — degraded-Notes in fast allen Läufen**: rein informativ
  (Deferred-Zähler), Quality-Verlust nur wenn Runner Deferred nicht awaitet
  (Validator awaitet → 18/18).

## Judgment

**ZIEL ERREICHT.** Warm p50 4,2 s (Ziel 10 s, Stretch 8 s), p95 9,3 s
(Ziel 15 s), Parallel-Regression 32,2 s (Baseline 51,6 s), Validator 18/18,
Stealth-Human-Notausgang verifiziert, Tests grün. Einzelfund A1 (Cold-
Sample-2/3-Lock-Contention) ohne Zielwert-Verletzung → Bericht, kein Fix.

## Artefakte

- `test-artifacts/bench-l7-cold.log` — Cold-Lauf (3 Samples)
- `test-artifacts/bench-l7-warm.log` — Warm-Bench (10 Samples)
- `test-artifacts/bench-l7-stealth.ts` / `.log` — Human-Stichprobe (Ad-hoc)
- `test-artifacts/bench-l7-validate.log` — Parallel-Regression 18 Suchen
- `test-artifacts/bundesliga-validation.json` — Validator-Report
- `test-artifacts/bench-l7-smoke.log` / `bench-l7-smoke-live.log` — Einzel-Smoke