> **Status: erledigt, archiviert (Schritt V7, 2026-12).** H1–H4 (Headless-Härtung + Validierung — Judgment: produktivreif)
>
# plan-headless.md — Headless-Option: webaio-Latenz-Ära, webaio-Headless-Weg

> Branch: `feat/headless-option` (Base `f8c7b84`, L9-Stand). Motivation:
> **Die Browser-Fenster nerven.** pi-webaio fährt seinen Google-Broker
> BEHARRLICH headless (`--headless=new` Default, sichtbar nur per
> `GREEDY_SEARCH_VISIBLE=1`). Wir haben `GOOGLESEARCH_HEADLESS=1` zwar schon,
> aber ungehärtet (kein UA-Override → „HeadlessChrome"-UA = Detection-Signal
> Nr. 1). Frage: **Können wir headless fahren?** Antwort: Analyse (H1),
> Härtung (H2), Evidenz (H3), Doku (H4).

---

## 1. Bekannte Fakten (Recherche-Stand vor Plan-Erstellung)

- pi-webaio `bin/launch.mjs`: Default headless; Headless-Args:
  `--headless=new`, `--user-agent=…Chrome/<major>…` (Major aus dem
  Installationsordner, OHNE „HeadlessChrome"); Both-modes:
  `--window-size=1920,1080`, `--force-color-profile=srgb`,
  `--disable-features=DevToolsPrivacyUI`; `about:blank`; `--no-sandbox`
  nur bei root. Mode-Marker-File + Kill-and-Relaunch bei Modewechsel.
- Wir `src/stealth.ts`: `GOOGLESEARCH_HEADLESS=1` → Playwright
  `headless: true`. Init-Script patcht webdriver/chrome/plugins/languages.
  **Fehlen**: UA-Override, window-size, srgb, DevToolsPrivacyUI.
- Host: Windows → `--headless=new` ohne Xvfb. Playwright ^1.58.

## 2. Schritte (je EIN Agent, sequenziell, Commit pro Schritt)

| # | Schritt | Kern |
|---|---|---|
| **H1** | Analyse + Web-Recherche | `docs/headless-analysis.md`: webaio-Strategie, **live gemessene** Headless-Fingerabdrücke bei uns (UA/webdriver/plugins/WebGL), Detection-Vektoren-Matrix 2025/26 mit Quellen, H2-Arbeitsliste |
| **H2** | Härtung | UA-Override (echte Chrome-Major), `--window-size`, srgb, DevToolsPrivacyUI; `npm run broker -- --headless`; Fingerprint-Smoke + Such-Smoke |
| **H3** | Validierung | bench + Validator **×2** headless vs. headed-Baselines (p50 4,2 s / 32,2 s); sorry/captcha-Zähler; Judgment PRODUKTIVREIF/BEDINGT/NEIN + Default-Empfehlung |
| **H4** | Doku | project.md §2/§7.4/§9/§10, README, docs/headless-analysis.md (Entscheidung), next.md |

## 3. Risiken

- **Captcha-Rate headless**: unbewiesen — deshalb Validator ×2 in H3;
  Notausgang bleibt `GOOGLESEARCH_HEADLESS` weg (headed).
- **UA-Override-Konsistenz**: UA ↔ Platform ↔ Accept-Language ↔ plugins
  müssen zusammenpassen (webaio-Argument: Cloudflare/DataDome prüfen das).
- **WebGL/SwiftShader** in headless=new: Renderer-String könnte anders sein;
  H1 misst, H2 härtet NUR wenn H1 es prioritisiert (kein erfundenes Spoofing).
- **18-fach-Parallel headless**: Pages teilen den Browser — sollte
  verhaltenstotal identisch sein, H3 Validator deckt es ab.

## 4. Konventionen (für alle Agenten)

- Branch `feat/headless-option`, ein Commit pro Schritt; Tabs, doppelte
  Quotes, ESM `.js`-Suffixe, deutsche JSDoc; keine neuen Dependencies;
  `npm run check` grün vor Commit; `npm run lint:fix` erlaubt.
- Agenten committen selbst; Orchestrator verifiziert.
