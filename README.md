# googlesearch

Websuche für [Pi](https://github.com/earendil-works/pi-coding-agent): Google-Suchergebnisse
(Top-Treffer als JSON-Struktur) **plus** die Zusammenfassung aus der Google-KI-Suche
(AI Overview) – gesteuert über einen **sichtbaren, echten Chrome** (nicht headless)
mit eigenem persistentem Profil.

## Was es tut

- **`google_search`** – googelt einen Begriff und liefert:
  - die besten Treffer (Standard: **5**, max. 10) als JSON mit `title`, `url`, `snippet`
  - die **KI-Zusammenfassung** (`aiSummary`) von der Suchseite
- **`google_ai_search`** – fragt nur die Google-KI-Zusammenfassung (AI Overview) zu einem Prompt ab
- **`/gsearch <query>`** – Shortcut-Command in Pi

Beide Tools stehen in Pi als Custom Tools zur Verfügung und können vom Agenten
autonom aufgerufen werden.

## Architektur

```
.pi/extensions/google-search.ts   Pi-Extension: registriert die Tools
src/
  browser.ts    Chrome-Verwaltung (sichtbar, persistentes Profil, Idle-Close, Consent)
  search.ts     Google-Websuche: Query → Treffer + KI-Zusammenfassung
  aiSearch.ts   nur die KI-Zusammenfassung
  parser.ts     typsichere Oberfläche der DOM-Extraktion
  parserDom.js DOM-Extraktion (reines JS, damit page.evaluate() sie sauber serialisiert)
  rateLimit.ts  min. 5 s Abstand zwischen Suchen
  human.ts      menschliche Anmutung (zufällige Viewports, natürliches
                Scrollen, Pausen, Maus-Approach)
  errors.ts     CaptchaError / GoogleSearchError
test/
  parser.test.ts   Unit-Tests gegen HTML-Fixtures (headless)
  human.test.ts    Unit-Tests der menschlichen Anmutung (headless)
  live.ts          Live-Smoke-Test gegen echtes google.com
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

### Kommandozeile (Live-Test)

```bash
npm run test:live                 # feste Demo-Suche
npm run test:live "Deine Anfrage"
```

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

## Tests

```bash
npm test        # Parser-Unit-Tests gegen lokale HTML-Fixtures (headless, offline)
npm run typecheck
```

## Design-Grenzen (bewusst)

- **Kein Umgehen der Bot-Erkennung**: Bei Captcha (`CaptchaError`) wird abgebrochen.
- **Menschliche Anmutung, kein aggressives Spoofing**: Zufällige, stabile
  Viewport-Größen, natürliches Scrollen mit Pausen und menschliche
  Maus-Approach – ein normaler, erkennbarer Chrome, der wie ein
  menschlicher Besucher wirkt.
- **Rate-Limit**: mindestens 5 Sekunden Abstand zwischen zwei Suchen.
- **Consent nur einmal**: Das Cookie-Banner wird wie bei einem normalen Besucher
  bestätigt; das Profil persistiert die Entscheidung.

## Troubleshooting

**`CaptchaError` / „ungewöhnlicher Datenverkehr“ (google.com/sorry/…):**
Google blockiert temporär auf IP-Ebene (häufig bei VPN,共享/ mobiler IP oder
instabiler Verbindung). Das Programm bricht dann bewusst ab.
Options:
1. Später erneut versuchen – die Sperre ist meist temporär.
2. Netzwerk wechseln (z. B. Mobile-Hotspot statt VPN/öffentliches WLAN).
3. Auf die offiziellen APIs ausweichen (Custom Search JSON API / Gemini API).

Bei jedem Suchfehler legt das Tool einen Screenshot + URL in `test-artifacts/`
ab (nur Diagnose, gitignored).

## Hinweis zu den Nutzungsbedingungen

Automatisierter Zugriff auf Google kann gegen die Terms of Service verstoßen.
Für produktive/regulated Nutzung sind die offiziellen Alternativen
[Google Custom Search JSON API](https://developers.google.com/custom-search/v1/overview)
bzw. die Gemini API der saubere Weg.
