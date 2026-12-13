# googlesearch

Websuche für [Pi](https://github.com/earendil-works/pi-coding-agent): Google-Suchergebnisse
(Top-Treffer als JSON-Struktur) **plus** die Zusammenfassung aus der Google-KI-Suche
(AI Overview) – gesteuert über einen **sichtbaren, echten Chrome** (nicht headless)
mit eigenem persistentem Profil.

**Status:** Pipeline läuft end-to-end durch – Warmup → Consent-Modal → menschliches
Tippen → SERP → Parser → Snapshot, **ohne Captcha**. SERP-Snapshots ermöglichen
Parser-/DOM-Analyse komplett offline.

**Workflow-Regeln:** Vor jedem Commit `npm run lint`, `npm run typecheck` und
`npm test` laufen lassen (alles muss grün sein); DOM-/Parser-Änderungen zuerst
offline gegen einen Snapshot validieren (`npm run test:offline`), erst dann
einen Live-Besuch gegen Google verbrauchen.

## Was es tut

- **`google_search`** – googelt einen Begriff und liefert:
  - die besten Treffer (Standard: **10**, max. 10) als JSON mit `title`, `url`, `snippet`
  - die **KI-Zusammenfassung** (`aiSummary`) von der Suchseite
- **`google_ai_search`** – fragt nur die Google-KI-Zusammenfassung (AI Overview) zu einem Prompt ab
- **`/gsearch <query>`** – Shortcut-Command in Pi
- **`/cache list | clear`** – Such-Cache ansehen oder zurücksetzen

Beide Tools stehen in Pi als Custom Tools zur Verfügung und können vom Agenten
autonom aufgerufen werden. Pi-native Integration (docs/extensions.md):

- `executionMode: "sequential"` + interner Browser-Mutex – parallele
  Tool-Calls teilen sich denselben Chrome-Context (sonst: leeres SERP-Parsing)
- `outputSchema`/`structuredContent` – strukturiertes `SearchResponse` für Skripte
- Fehler kommen als `isError: true` + Grund zurück (Captcha/Parser), nicht als throw
- `signal`/`onProgress` – Esc-Abbruch + Fortschritt („SERP scrollen…“) in der Tool-UI
- `renderCall`/`renderResult` – kompakte TUI-Anzeige mit KI-Zusammenfassungs-Badge

Der Einbau-/Ausbau-Plan liegt in [`PLAN.md`](PLAN.md).

## Architektur

```
.pi/extensions/google-search.ts   Pi-Extension: registriert die Tools
src/
  paths.ts      Pfad-Anker (Paket-Wurzel statt cwd): Profil, Cache, Artefakte –
                überlebt die globale Installation in ~/.pi/agent/extensions/
  browser.ts    Chrome-Verwaltung (sichtbar, persistentes Profil, Idle-Close,
                Consent-Modal/Redirect, Profil-Warmup, Lock-Retry, Browser-Mutex)
  search.ts     Google-Websuche: Query → Treffer + KI-Zusammenfassung
  aiSearch.ts   nur die KI-Zusammenfassung
  parser.ts     typsichere Oberfläche der DOM-Extraktion
  parserDom.js DOM-Extraktion (reines JS, damit page.evaluate() sie sauber
                serialisiert). Zwei Layout-Pässe: aktuelles SERP (div.yuRUbf +
                a[jsname=UWckNb] + Snippet-Zelle .VwiC3b, Sitelinks exclusion)
                mit Fallback auf den alten Anker-Scan; URL-Auflösung direkt →
                /url?q= → /goto-CAES-Blob (fetch mit Timeout/Retry, parallel
                begrenzt) → cite-Brotkrume (…-Segmente) → Domain
  persist.ts    SERP-Snapshots (.cache/google/) + Response-Cache (LRU 100)
  rateLimit.ts  zufälliger Abstand zwischen Suchen (8–25 s)
  human.ts      menschliche Anmutung (zufällige Viewports, Scroll-Kurven,
                Pausen, Maus-Approach, Tippen Zeichen für Zeichen)
  stealth.ts    Init-Script + Launch-Args (navigator.webdriver, chrome-APIs,
                plugins, languages, vendor, permissions, Accept-Language)
  captcha.ts    Captcha-Erkennung + menschliche Checkbox-Lösung
  errors.ts     CaptchaError / GoogleSearchError
tools/
  cache.ts          npm run cache:list / cache:clear
  install-extension.ts  globale Installation (Eintrag in ~/.pi/agent/settings.json)
  test-parallel.ts  Live-Regression: zwei parallele Suchen (npm run test:parallel)
  validate-bundesliga.ts  Live-Validierung: 1 News-Suche pro Bundesliga-Team
                (npm run validate:bundesliga → 18/18 geprüft)
test/
  parser.test.ts    Unit-Tests gegen HTML-Fixtures (headless)
  lock.test.ts      Browser-Mutex-Serialisierung (Regression des Parallel-Race)
  human.test.ts     Unit-Tests der menschlichen Anmutung (headless)
  stealth.test.ts   Fingerprint-Verifikation (webdriver, plugins, chrome-APIs)
  live.ts           Live-Smoke-Test gegen echtes google.com
  offline.ts        Parser gegen gespeicherte Snapshots (ohne Google)
  debug-dom.ts      DOM-Struktur-Diagnose (offline-first, --live erzwingt)
```

## Setup

```bash
npm install
npx playwright install chromium   # nur für die headless Tests nötig
```

Die Extension wird von Pi automatisch unter `.pi/extensions/` gefunden
(bzw. nach `C:/Users/phili/googlesearch` als ProjektVerzeichnis starten oder die
Datei nach `~/.pi/agent/extensions/` kopieren).

## Nutzung

### In Pi (empfohlen)

```
/gsearch Playwright Tutorial
```

oder der Agent ruft das Tool `google_search` mit `{"query": "..."}` auf.

### Kommandozeile

```bash
npm run test:live                 # feste Demo-Suche (sichtbarer Chrome)
npm run test:live "Deine Anfrage"
npm run test:offline              # Parser gegen gespeicherten Snapshot (headless)
npm run validate:bundesliga       # Live: 1 News-Suche pro Bundesliga-Team (18 Suchen)
npm run debug:dom -- "query"      # DOM-Diagnose (offline, --live = echt)
```

## SERP-Snapshots & Cache (`.cache/google/`)

Nach jeder Suche (und auch bei Fehlern) wird das **rohe Ergebnis-HTML** plus
die geparste Response unter `.cache/google/<query-slug>/<zeitstempel>.json|.html`
espeichert (gitignored, letzte 5 Snapshots pro Query, **max. 100 Queries**
gesamt – LRU nach letztem Zugriff/Speichern). Dadurch:

- **Parser/DOM-Analyse offline**: `npm run test:offline` und `npm run debug:dom`
  laufen headless gegen den Snapshot – kein zweiter Google-Besuch.
- **Response-Cache (Standard an, 24 h TTL)**: `googleSearch(query)` liefert
  eine gespeicherte Response ≤ 24 h alt direkt aus, **ohne Google-Besuch**.
  Überschreibbar per `cacheTtlMs` (ms); `0` = immer frisch suchen.
  Das Tool `google_search` nimmt `cacheTtlMs` ebenfalls direkt an.

Cache-Befehle:

```bash
npm run cache:list    # alle gecachten Queries (LRU, Alter, Snapshot-Anzahl)
npm run cache:clear   # Cache komplett zurücksetzen (alle 100er-Slots frei)
```

In Pi zusätzlich als Command:

```
/cache list     # Stats der gecachten Queries
/cache clear    # Cache zurücksetzen
```

## Installation in Pi (global)

```bash
npm run install:extension   # trägt die Extension in ~/.pi/agent/settings.json ein
```

Der Eintrag unter `"extensions"` verweist direkt auf den Entwicklungspfad
(`.pi/extensions/google-search.ts`) – kein Kopieren, kein Drift, und Pi
dedupliziert automatisch, wenn Pi direkt in diesem Repo gestartet wird.
Änderungen im Repo wirken nach Neustart bzw. `/reload`. Profil (`.profile/`)
und Cache (`.cache/`) liegen paket-verankert an der Repo-Wurzel
(`src/paths.ts`), nicht am Projekt-cwd – überschreibbar per
`GOOGLESEARCH_HOME`. Deinstallation: Eintrag aus `~/.pi/agent/settings.json` entfernen.

Ergebnis (JSON-Struktur):

```json
{
  "query": "Playwright Tutorial",
  "results": [
    { "position": 1, "title": "...", "url": "https://...", "snippet": "..." }
  ],
  "aiSummary": "… Zusammenfassung aus der Google-KI-Suche …",
  "searchedAt": "2025-12-12T18:00:00.000Z",
  "source": "google"
}
```

## Tests & Linting

```bash
npm run lint        # ESLint (Flat-Config: JS + TypeScript, tsx-Quellen)
npm run lint:fix    # ESLint mit Auto-Fix
npm run typecheck   # tsc --noEmit
npm test            # Unit-Tests: Parser, menschliche Anmutung, Stealth-Fingerprints
```

Domänen-Reihenfolge vor einem Commit:

```bash
npm run test:offline   # Parser gegen gespeicherten Snapshot (kein Google-Besuch)
npm run test:live      # erst jetzt echter Besuch gegen google.com
```

## Anti-Erkennung (Was Google „menschlich" findet)

Angelehnt an die Evasions-Module von puppeteer-extra-plugin-stealth /
playwright-stealth, adaptiert für Playwright + Google:

1. **Navigations-Reihenfolge**: Cold-Profil fährt zuerst die google-Startseite
   an (Warmup), dann wird die Query ins Suchfeld **getippt** (Zeichen für
   Zeichen mit Denk-Pausen) statt direkt auf `/search?q=…` zu springen.
2. **Stealth-Init-Script**: `navigator.webdriver → undefined`,
   `window.chrome`-Emulation (runtime/csi/loadTimes), plugins, languages,
   vendor `Google Inc.`, permissions-API, iframe-contentWindow.
3. **Launch-Flags**: `--disable-blink-features=AutomationControlled`,
   `--enable-automation` raus, Locale `de-DE`, `Accept-Language`-Header
   konsistent zur JS-Umgebung (Consistency-Checks).
4. **Menschliche Anmutung**: zufällige Viewports, Scroll-Kurven mit
   Abbremsen, Maus-Approach mit Jitter + RoH-Klicks (down/up),
   Consent-Modal wird wie von einem Besucher weggeklickt.
5. **Rate-Limit**: zufälliger Abstand 8–25 s zwischen Suchen.
6. **Captcha-Recovery-Ladder**: bei Prüfaufforderung menschlicher
   Checkbox-Klick → ein Neustart → erst dann `CaptchaError`.
7. **Kein aggressives Spoofing**: WebGL/GPU/Media-Codecs bleiben echt
   (sichtbarer Chrome auf echter Hardware).

**Grenzen**: IP-Reputation und TLS-Fingerprinting (JA4) liegen unterhalb
aller JS-Patches – bei blockierter IP hilft nur ein Netzwerkwechsel.

## Troubleshooting

**`CaptchaError` / „ungewöhnlicher Datenverkehr“ (google.com/sorry/…):**
Google blockiert temporär auf IP-Ebene (häufig bei VPN, geteilter/mobiler IP
oder instabiler Verbindung). options:
1. Später erneut versuchen – die Sperre ist meist temporär.
2. Netzwerk wechseln (z. B. Mobile-Hotspot statt VPN/öffentliches WLAN).
3. Auf die offiziellen APIs ausweichen (Custom Search JSON API / Gemini API).

Bei jedem Suchfehler legt das Tool einen Screenshot + URL **+ das rohe HTML**
in `test-artifacts/` ab (nur Diagnose, gitignored); das HTML landet zusätzlich
als Snapshot in `.cache/google/`, damit die Analyse offline geht.

## Hinweis zu den Nutzungsbedingungen

Automatisierter Zugriff auf Google kann gegen die Terms of Service verstoßen.
Für produktive/regulated Nutzung sind die offiziellen Alternativen
[Google Custom Search JSON API](https://developers.google.com/custom-search/v1/overview)
bzw. die Gemini API der saubere Weg.
