# Plan: Googlesearch optimal in den Pi-Coding-Agenten einbauen

Stand: 2026-12-13 · Quellen: Live-SERP („pi coding agent extensions custom tools
documentation") + offizielle Doku (`docs.pi.dev` → `extensions.md`, 3400 Zeilen)

## Suchergebnisse (Live-SERP)

| # | Treffer | Relevanz |
|---|---------|----------|
| 1 | docs.pi.dev › latest › extensions | **Primärquelle** — `registerTool`, `executionMode`, `outputSchema`, `signal`/`onUpdate`, Installation |
| 2 | github.com › oh-my-pi › custom-tools.md | Zweite Implementierung derselben Idee (Referenz für Tool-Design) |
| 3–5 | pi.dev, heypi.dev, pi.ubitools.com | Bestätigen: Extension (nicht MCP) ist der kanonische Weg |
| 6–9 | pi.dev/packages, kieran.build, joelclaw.com, dev.to | Distribution via `pi install` / packages |

**Kernaussage der Doku:** Custom Tools via `pi.registerTool()` sind der
kanonische Integrationsweg (besser als MCP: kein Separate-Prozess, volle
Typpartizipation, `/reload`-Hot-Reload, Zugriff auf `ctx.ui`).

## Ausgangslage

Der Einbau existiert bereits als **Projekt-Extension**
(`.pi/extensions/google-search.ts`):

- `google_search` — Top-Treffer (Standard 10) als JSON + `aiSummary`
- `google_ai_search` — nur die KI-Zusammenfassung
- `/gsearch <query>`, `/cache list|clear` — Commands
- Sichtbarer Chrome mit persistentem Profil, Stealth, Rate-Limit, LRU-Cache

Heute hat der Live-Betrieb zwei Schwächen offengelegt, die die Doku
explizit adressiert:

1. **Parallel-Race**: Pi führt Tool-Calls einer Assistant-Nachricht
   standardmäßig parallel aus. Zwei gleichzeitige `google_search`-Calls
   teilten sich denselben Browser-Context → leeres SERP-Parsing.
   *Gehärtet (Commit folgt):* `executionMode: "sequential"` + Promise-Chain-
   Mutex (`withBrowserLock`) + Extraktions-Retry.
2. **Stille Fehler**: „Keine Suchtreffer" war ein `throw` ohne Kontext.

## Phase 1 — Tool-Qualität (Pi-nativ, hoher Nutzen)

1. **`promptSnippet` + `promptGuidelines`** — damit das Modell weiß, *wann*
   es `google_search` statt des internen Suchwerkzeugs nimmt, z. B.:
   - Snippet: „Websuche bei Google: Top-Treffer (JSON) + KI-Zusammenfassung"
   - Guidelines (müssen den Tool-Namen nennen!):
     „Use google_search when current/live web results or the Google AI
     Overview are needed; repeat queries within 24 h are served from cache."
2. **`outputSchema` + `structuredContent`** — `SearchResponse` als
   strukturiertes Ergebnis deklarieren; Codemode-Skripte erhalten dann
   `structuredContent` statt Text (Doku: „Structured output").
3. **Fehler via `isError: true` statt `throw`** — `CaptchaError`/
   `GoogleSearchError` abfangen und als Resultat mit `details` zurückgeben,
   damit Modell *und* Nutzer den Grund sehen („Captcha erkannt — im Chrome-
   Fenster lösen" statt nacktem Stack).
4. **`signal` + `onUpdate`** — Abbruch propagation (Esc während 30–60 s
   Suchlauf) und Fortschritt („Browser startet…", „Tippe Query…",
   „Scrolle SERP…") in die Tool-UI.
5. **`renderCall` / `renderResult`** — kompakte TUI-Darstellung: Query,
   Trefferzahl, KI-Zusammenfassungs-Badge (Muster: `examples/extensions/todo.ts`).

## Phase 2 — Installation & Distribution (global statt nur Projekt)

Websuche ist projektübergreifend nützlich → **globale Extension**:

1. Struktur als Pi-Package (Doku „Package with dependencies"):
   ```
   ~/.pi/agent/extensions/googlesearch/
     package.json        # dependencies: playwright; pi.extensions: ["./index.ts"]
     index.ts            # Extension-Entry (aktuelle google-search.ts)
     src/…               # search.ts, browser.ts, stealth.ts, …
   ```
   oder per `pi install` / `settings.json` → `"extensions": ["C:/Users/phili/googlesearch/.pi/extensions"]`.
2. **⚠ Pfad-Problem (wichtigster Punkt!):** `.profile/` und `.cache/` werden
   aktuell **cwd-relativ** aufgelöst — als globale Extension würde das
   Profil/der Cache pro Projekt wandern (pro JDK-Workspace ein frisches
   Chrome-Profil + leerer Cache). Fix: in `browser.ts`/`persist.ts` vom
   Projekt-cwd auf die **Extension-Wurzel** umbiegen
   (`import.meta.dirname`-basiert) oder per settings konfigurierbar.
3. Dev-Loop behalten: RePO bleibt eigenständig, `settings.json` zeigt auf
   den Entwicklungspfad → `/reload` nach jeder Änderung.

## Phase 3 — Betrieb

1. **`session_shutdown`**: idempotenten Handler für `closeBrowser()` registrieren
   (Doku: „Long-lived resources and shutdown" — Ressourcen erst bei
   `session_start`/erstem Call starten, das tut `browser.ts` bereits).
2. **Profil-Lock-Doku/Verhalten**: Extension-Chrome und CLI
   (`npm run debug:dom --live`) teilen `.profile` — ein zweiter Start
   scheitert mit „Wird in einer aktuellen Browsersitzung geöffnet".
   Options: a) Warte-Retry bei Launch-Fehler, b) getrennte CLI-Profil-
   variablen, c) Doku „erst `/cache`-Chrome zu".
3. **`ctx.hasUI`-Guards** in den Commands (RPC/Print-Mode: notify ist
   no-op, aber Select/Custom nicht).

## Phase 4 — Tests & Workflow (unverändert gültig)

- Lint → typecheck → test → `test:offline` (Snapshots) → **erst dann**
  `test:live` (ein Google-Visit).
- Neu: ein Live-Test, der **zwei parallele** `google_search`-Calls macht
  (Regressionstest für den Race von heute).

## Reihenfolge & Aufwand

| Phase | Inhalt | Aufwand | Status |
|-------|--------|---------|--------|
| 0 ✅ | Race-Härtung (sequential + Mutex + Retry) | erledigt | ✅ `05f6054` |
| 1 ✅ | promptSnippet/Guidelines, structuredContent, isError, signal/onUpdate, Renderer | ~1 h | ✅ `1a37ba4` |
| 2 ✅ | Globale Installation + Pfad-Anker (Extension-Wurzel) | ~1–2 h | ✅ Pfad + install:extension |
| 3 ✅ | Shutdown-Handler, Profil-Lock, hasUI-Guards | ~30 min | ✅ |
| 4 ✅ | Regressionstest + README | ~30 min | ✅ test:parallel live grün |

**Alle Phasen umgesetzt.** Live-Regression `npm run test:parallel`: beide
parallelen Suchen („pi coding agent“ + „playwright stealth“) liefen über den
Mutex seriell durch und parsten beide Treffer (Snapshots 06:57).

**Empfehlung:** Phase 1 sofort (reiner Datei-Umbau in
`.pi/extensions/google-search.ts`), Phase 2 als nächster größerer Schritt
(dadurch wird die Suche in *jedem* Projekt nutzbar), Phase 3–4 danach.