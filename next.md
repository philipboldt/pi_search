# NEXT — Nächste Schritte

Stand: 2026-12-13, Branch `improve/robustness-v2.1` (Base `d7dd7dc` → `fa82865` → Hybrid-Commit).
Vertiefung der Problemanalyse in `project.md` (§10 Problemchronik, §11 Backlog R1–R8).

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

### B) Deferred Background-Resolution
- Antwort sofort mit Cite-URLs; fire-and-forget-Job löst bei t+70 s auf und
  **upgradet Cache-Snapshot + Response**
- ✅ schnelle Antwort; Deep-Links landen im Cache (nächster Look besser)
- ❌ Komplexität: Job-Handling, Cache-Rewrite mitten im Lauf, Status wird erst
  beim zweiten Look korrekt; Prozess-Exit-Kante (Browser-IDLE-Close!)

### C) Cite-Fallback akzeptieren
- Null-Code-Änderung; nur Note-Text/Status-Logik runterschärfen
  („cite-Fallback" ≠ degraded, sondern ok-with-note)
- ✅ einfachster Weg
- ❌ verliert Deep-Links; `/goto`-Auflösung wäre Dekoration

**Entschieden: A** (bzw. A-early, falls 70 s zu viel werden).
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
| R7 | CDP-Broker-Daemon (nur falls Latenz richtig wehtut) | groß |
| R8 | Fallback-Provider (DDG/Bing/Brave keyless) hinter `SearchProvider`-Interface | groß |

Nebenbei denkbar (nicht backlog-relevant, aber entdeckt):
- Validator: `resolvedVia`-Verteilung zählt jetzt auch `goto`-Erfolge → nach
  Schritt 6 sichtbar, ob die Reifezeit-Fix in der Praxis greift.
- `SearchStatus.notes`-Textevorschlag nach Fix: Note existiert nur noch, wenn
  ein Token **trotz** 70 s + Retry nicht reif wird (Seltenerfall → dann wirklich
  interessant für die Chronik).