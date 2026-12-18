> **Status: erledigt, archiviert (Schritt V7, 2026-12).** Q1–Q3 (mehr/bessere/frischere Treffer, Deferred-Honesty)
>
# Plan: Suchqualität — mehr, bessere, frischere Google-Treffer

**Branch:** `feat/search-quality` (ab `main` @ 60e65c3)
**Methodik:** ein Agent pro Schritt (`bash tools/run-agent.sh Q<n>`),
danach `npm run check`, dann Commit.
**Abschluss-Test:** `npm run test:ddg-parallel` (Titanic-Cast) +
News-Query („Bosch News" mit `timeRange`-Filter).

## Beobachtete Schwächen (Motivation)

Titanic-Livetest (12/2026):
- Google lieferte **6 von 10** numResults-Treffern (DDG: 10) —
  Parser verwirft URL-lose Einträge hart (`parserDom.ts:387 dropped++`)
- Google-Sektion **degraded** wegen „4 /goto-Token deferred" — dabei
  lösen die Tokens im Hintergrund fast immer auf → Degraded-Score ist
  zu streng
- numResults hart auf 10 geklemmt (`search.ts:104`), Scroll-Cap
  `SCROLL_MAX_ROUNDS = 3` (`serp.ts:49`)
- Cast/Listen-Queries wollen 15–20 Slots
News-Query („Bosch News"):
- Ohne Zeitfilter dominierten alte Artikel; Google-URLs unterstützen
  `tbs=qdr:d|w|m|y` — wir setzen nie `tbs`, Domain ist immer `google.com`
  (bei `hl=de` wäre `google.de`/native Region naheliegender)

## Zielbild

| Fähigkeit | Vorher | Nachher |
|---|---|---|
| numResults | ≤ 10 | ≤ 20 (Scroll-Runden 3→5) |
| URL-lose Treffer | verworfen | behalten als `resolvedVia: "title"`, klar als Teiltreffer markiert |
| Deferred-Notes | degraded | Hinweis-Note, degraded nur bei echten Ausfällen |
| Zeitfilter | — | `timeRange?: "day" \| "week" \| "month" \| "year"` → `tbs` |
| Domain | google.com | `gl=de`-Parameter (Domain-Umbau optional, s. Q3) |

---

## Schritt Q1 — Treffer-Vielfalt (Parser + Scroll + Cap)

**Dateien:** `src/parserDom.ts`, `src/search.ts`, `src/serp.ts`, `src/types.ts`

1. **Cap öffnen:** `numResults`-Clamp 10→20; `SCROLL_MAX_ROUNDS` 3→5,
   `SCROLL_FAST_PATH_MIN_HITS` 10→15 (Fastpath greift erst, wenn wirklich
   viel da ist), Stabilisierungs-Kriterium prüfen (2 stabile Runden
   bleiben ok).
2. **URL-lose Treffer retten:** `dropped`-Einträge im Kernel nicht
   verwerfen, sondern mit `url: ""` + neuem `resolvedVia: "title"`
   (Union-Erweiterung in `types.ts`) bis zum Ende durchreichen; in
   `search.ts`-Mapping: Position behalten, Snippet/Title trotzdem;
   `SearchResult.url` darf `""` sein → **Doku + Schema-Check** in der
   Extension (RESULT_ITEM_SCHEMA: url bleibt String, ok).
   Verworfene werden nur noch, wenn auch Titel UND Snippet leer sind.
3. **Domain-Dedupe (leicht):** pro Domain max. 2 Treffer in der
   Ergebnisliste (bester = erster); Rest rutscht nach hinten statt
   nach vorn verdrängt zu werden — Reihenfolge stabil, Slots effizient.
4. **Tests:** Fixture mit URL-losem Eintrag (Behalten + Markierung),
   Domain-Dedupe-Test, Cap-Test (numResults 15 → bis zu 15 Treffer),
   Scroll-Runden-Konstanten-Test wo testbar.
5. Gate: `npm run check` grün. **Nicht committen.**

## Schritt Q2 — Deferred-Honesty + Goto-Parität

**Dateien:** `src/search.ts`, `src/resolveGoto.ts`, `src/types.ts`

1. **Goto-Phase-1 straffen:** `MAX_PARALLEL` 4→6, `GOTO_PHASE1_CAP_MS`
   3_000→5_000 (Rest-Deadline-Klemmung greift weiterhin), Phase-1 nur
   für die **ersten numResults** Tokens (Rest bleibt deferred —
   bisher werden alle aufgelöst, auch die jenseits der Auslieferung).
2. **Status-Semantik:** reine „X Tokens deferred (laufen im
   Hintergrund)"-Notes machen `degraded` NICHT mehr zu degraded,
   sondern bleiben Info-Notes bei `level: "ok"` — **nur** wenn zugleich
   echte Teilausfälle vorliegen (canary drift, 0 Treffer, Parse-Fehler)
   → degraded. `SearchStatus`-Doku präzisieren; Notes-Array bleibt.
3. **Cache-Hit-Honesty:** `loadCachedResponse` liefert SnAPSHOT-Stand;
   nach Upgrade-Pfad prüfen, ob frische upgrades den Status改掉 →
   Agent bewertet (klein halten: Note im Response-Mapping glätten,
   kein Nachladen im Hotpath).
4. **Tests:** Status-Semantik (deferred-only → ok; drift + deferred →
   degraded), Phase-1-Scope (nur Top-N), MAX_PARALLEL-Verhalten wo
   unit-testbar (mapLimit-Reihenfolge).
5. Gate: `npm run check` grün. **Nicht committen.**

## Schritt Q3 — Query-Filter (timeRange + Region)

**Dateien:** `src/types.ts`, `src/navigate.ts`, `src/search.ts`, Extension

1. **`SearchOptions.timeRange?: "day"|"week"|"month"|"year"`** →
   Google-`tbs`-Parameter: `qdr:d|w|m|y` (Mapping in navigate.ts,
   an Direkt-URL UND Home-Pfad-Weiterleitung). Extension-Parameter
   `timeRange` (Enum) + `/gsearch`-Flag (`+day`/`+week`/`+month`/`+year`).
2. **Region:** `gl`-Option (Default aus `hl`-Mapping: de→DE) als
   URL-Parameter; KEIN Domain-Umbau auf google.de (Consent-/
   Redirect-Risiko) — nur Parameter, dokumentierte Begründung.
3. **Stealth-Check:** tbs/gl dürfen den Human-Pfad (Tippen) nicht
   brechen — Fallback-Pfad verifiziert (Direkt-URL trägt Parameter,
   Home-Pfad: Parameter nach Enter-Redirect prüfen/anhängen).
4. **Tests:** URL-Bau-Tests (tbs/gl-Kombinationen, unbekanntes timeRange
   → kein tbs), Extension-Parameter-Test wo im Extension-Check,
   Live-Smoke per Skript („Bosch News" timeRange=day → frische URLs).
5. Gate: `npm run check` + Extension-Check (`tsc -p tsconfig.extension.json`)
   grün. **Nicht committen.**

## Abschluss-Test (kein Agent)

```
npm run check
npm run test:ddg-parallel            # Titanic-Cast, beide Engines
npx tsx tools/test-ddg-parallel.ts "Bosch News" --cache 0   # + Q3-Smoke
```
Erwartung:
- Titanic: Google **10+ Treffer** (vorher 6), URL-lose als
  `resolvedVia:"title"` gelabelt statt verschollen, Status ok
  (deferred-only = Info), numResults 20 durchreichbar
- Bosch News mit `timeRange:"day"`: frische Meldungen (Datum der
  Top-Treffer ≤ 1 Tag), keine Legacy-Artikel in den Top 5

---

## Agent-Briefs

`tools/agent-prompts/Q1.md` … `Q3.md`, gestartet via
`bash tools/run-agent.sh Q<n>` (Log: `test-artifacts/agent-Q<n>.out.log`).
Agent editiert + prüft selbst (`npm run check`), committet nicht —
Commit macht der Orchestrator.