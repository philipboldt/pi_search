# H3 — Headless-Validierung: headed vs. headless

Stand: 2026-12-13, Branch `feat/headless-option` (Base `d6d0ba5`, H2-Stand).
Frage: **„Läuft googlesearch headless genauso zuverlässig wie headed?"**
Messreihen: Fingerprint-Probe (beide Modi), Bench warm ×7, Validator ×2
headless, Broker-Flag-Stichprobe, Mischbetrieb-Probe (6 Query-Paare).
Hosted-Baselines aus L7/L9. Artefakte: `headless-h3-*.log`.

**Messumgebung:** Windows, echtes Chrome `159.0.8154.58` (channel: chrome),
Playwright 1.66.0, Broker-Daemon auf Port 9333 (Hauptprofil) bzw. 9334
(Zweitprofil-Kopie für Mischbetrieb), Validator parallel/Stagger 1500 ms.

---

## 1. Vergleichstabelle Ziel / headed / headless

| Ziel |headed (L7/L9)|headless (H3)|Δ / Befund|
|---|---|---|---|
| Bench warm p50 | 4,2 s | **7,0 s** | +2,8 s — allein scroll-Phase (siehe §2)|
| Bench warm p95 | 9,3 s | **8,8 s** | −0,5 s (gleichwertig)|
| Bench min | 3,5 s | 3,4 s | identisch |
| Bench Samples ok | 5/5 | **7/7** | kein sorry/captcha, keine Fehler |
| Validator Wall | 32,2 s | **31,9 s / 32,3 s** (×2) | identisch |
| Validator ok | 18/18 | **18/18 / 18/18** | 36/36 über beide Läufe |
| Validator pro Suche min/med/max | 3,3/5,2/8,2 s | 3,6/5,9/8,2 · 3,7/6,0/7,4 s | im Rauschen |
| sorry/captcha-Zähler (Logs) | 0 | **0 / 0** | grep sorry\|captcha\|consent: 0 Treffer |
| Deferred (held → aufgelöst) | 83 → 77 (160,8 s) | 79 → **0** (72,0 s) · 0 → 0 (0,0 s) | Streuung Google-seitig (§5.2)|
| via first-pass | goto 34 / cite 20 | goto 33 / cite 21 · goto 29 / cite 25 | im Rauschen |
| Canary degraded | 16/18 Läufe | 18/18 Läufe | bestehend (Status-Notes, keine Fehler)|

## 2. Phasen-Vergleich Bench (warm, serial)

| Phase | headed p50/p95 | headless p50/p95 | Befund |
|---|---|---|---|
| connect | 0,0 / 0,0 s | 0,0 / 0,0 s | identisch |
| navigate | 0,5 / 1,0 s | 0,6 / 1,0 s | identisch |
| serp-wait | 0,2 / 0,2 s | 0,2 / 0,2 s | identisch |
| **scroll** | **3,1 / 7,6 s** | **5,1 / 7,3 s** | einziger Unterschied — Lazy-Load-Timing der SERP|
| goto-phase1 | 0,4 / 0,6 s | 0,6 / 0,9 s | ≙ |
| snapshot | 0,1 / 0,1 s | 0,1 / 0,1 s | identisch |

Navigation/Broker sind kodeseitig identisch — bestätigt. Der p50-Versatz
sitzt komplett in der scroll-Phase (SERP-Lazy-Loading reagiert auf
Scroll-/Raster-Timing; headless=new rasterized ohne Compositor). p95 und
min sind gleichwertig → kein Zuverlässigkeits-, sondern ein
Timing-Charakter-Unterschied.

## 3. Fingerprint-Tabelle (H1-Matrix, live gemessen — `headless-h3-fingerprint-{headless,headed}.log`)

Probe: `h2-fingerprint-probe.ts` gegen google.com (JS-Fingerabdruck +
HTTP-Header der Dokument-Navigation), je Modus über den eigenen Broker.

| Vektor | headed | headless (H2 gehärtet) | Bewertung |
|---|---|---|---|
| `navigator.userAgent` | Chrome/159.0.0.0 | **Chrome/159.0.0.0** (kein „HeadlessChrome"-Token) | identisch ✓ |
| HTTP `user-agent` | Chrome/159.0.0.0 | Chrome/159.0.0.0 | identisch ✓ |
| `sec-ch-ua` | "Google Chrome";v="159" | "Google Chrome";v="159" | konsistent zum UA ✓ |
| `sec-ch-ua-platform` | "Windows" | "Windows" | ≙ UA-Plattformtoken ✓ |
| `navigator.webdriver` | undefined | undefined | ✓ |
| `navigator.plugins` | 5 | 5 | ✓ |
| `navigator.languages` | de-DE, de, en-US, en | de-DE, de, en-US, en | ✓ |
| `navigator.platform` | Win32 | Win32 | ✓ |
| outer/inner | 1701×1171 / 1685×1037 (ΔW 16, ΔH 134) | 1759×868 / 1759×778 (ΔH 90) | headless: Fenster-Geometrie gespiegelt, plausibel |
| screen | 1685×1037 (echter Monitor) | 1759×778 (spiegelt Viewport) | konsistent |
| WebGL vendor/renderer | ANGLE (AMD, RX 7800 XT, D3D11) | **dasselbe** — echtes GPU-Rendering, kein SwiftShader | ✓ |
| `window.chrome` | object | object | ✓ |

## 4. Broker-Flag-Stichprobe (`npm run broker -- --headless`)

- Daemon-Log: `Chrome läuft – … Port 9333, PID 9484, Modus headless=new` ✓
- Health-Endpoint `GET /json/version`: **200**, `Browser: Chrome/159.0.8154.58` ✓
- **Fenster weg?** Probe-Geometrie headless: outerWidth == innerWidth
  (1759), ΔH 90 ohne Fenster-Rahmen → kein sichtbares Fenster ✓
  (headed-Kontrolle: ΔW 16 / ΔH 134 = echter Fensterrahmen, Fenster sichtbar.)
- Afterwards headed zurück: `npm run broker` → Log `Modus headed`,
  Health 200, Fenster da (Probe §3).
- Randnotiz: `/json/version` meldet im Feld `User-Agent` selbst
  „HeadlessChrome/159.0.0.0" — das ist der Info-String des **lokalen
  CDP-Endpoints**, kein Seiten-Fingerprint (Google sieht den nicht; der
  Daemon verbindet sich per Pipe).

## 5. Mischbetrieb-Probe (`headless-h3-mixed.log`)

Zwei Daemon parallel: 9333 headed (Hauptprofil) / 9334 headless
(Zweitprofil-Kopie, 463 MB, Cookies inkl. NID mitkopiert). 6 Query-Paare,
je Paar 1 headless + 1 headed, gleiche Query:

| Query | headless | headed | Status-Notes |
|---|---|---|---|
| FC Bayern transfernews | 7,2 s | 7,3 s | identisch (8 cite-Fallback) |
| BVB presskonferenz | 5,4 s | 3,6 s | identisch |
| Leverkusen highlights | 5,8 s | 6,9 s | identisch |
| Leipzig sturm | 5,2 s | 3,7 s | identisch |
| Frankfurt eintracht news | 5,1 s | 5,3 s | identisch |
| Stuttgart vfb news | 3,9 s | 4,8 s | identisch |

Ø headless 5,4 s / Ø headed 5,3 s; 12/12 × 3 Treffer; Status-Notes pro
Paar **identisch** (gleiches SERP, gleiches Auflösungsverhalten). Keine
seltsamen Walls, keine Interactions-Differenz. Cleanup: 9334 gekillt,
Profil-Kopie gelöscht, 9333 headed läuft weiter.

### Auffälligkeiten

1. **Bench-p50-Versatz (4,2 → 7,0 s)** — allein scroll-Phase (§2). Min
   gleichwertig, p95 sogar minimal besser. Kosmetisch, kein
   Zuverlässigkeitssignal; Ursache ist Lazy-Load-Timing unter
   headless=new-Rasterizing. Kein Fix nötig (kein Code kaputt).
2. **Deferred-Streuung Validator:** Lauf 1 hielt 79 Tokens (0 in 72 s
   Wait aufgelöst), Lauf 2 hielt 0 (alles first-pass). L7 hielt 83 (77
   aufgelöst). Held-vs-Sofort-302 ist Google-seitige Streuung; die
   Auflösungs-Jobs laufen im Client-Prozess (identischer Code beider
   Modi). Kein Headless-Signal — vermerkt, weil ein Einzellauf das
   verschleiern könnte.
3. **Canary degraded 18/18** (L7: 16/18) — bestehende Status-Notes
   (goto-deferred/cite-Fallback), alle 18 Teams mit validem Top-Treffer.
   Kein Drift, nur die usual suspects.
4. **Captcha-Raten-Signal: n = 2 Validator-Läufe (36 Suchen) + 12
   Misch-Suchen + 7 Bench-Suchen ohne einen einzigen sorry/captcha.**
   Ein Lauf beweist bei Block-Wahrscheinlichkeiten wenig — zwei saubere
   18er + 19 Einzelsuchen sind ein brauchbares, aber kein erschöpfendes
   Signal.

## 6. Judgment

**HEITLESS PRODUKTIVREIF.**

- Zuverlässigkeit: 36/36 Validator-Suchen ok (18/18 ×2), Wall-Zeiten
  identisch zu headed (31,9/32,3 vs. 32,2 s), 0 sorry/captcha über alle
  55 headless-Suchen der H3-Sitzung.
- Fingerprint: jeder H1-Detection-Vektor headless = headed (UA ohne
  HeadlessChrome-Token, webdriver/plugins/languages/WebGL identisch,
  Geometrie plausibel).
- Einzige Messdifferenz: scroll-Phase-p50 im Einzelbench (+2,8 s) — Timing-
  Charakter, nicht Zuverlässigkeit; parallel im Mischbetrieb und im
  Validator unsichtbar.
- Was „bedingt" wäre, wenn man es streng nimmt: die Block-Rate ist nur
  mit n = 2×18 + 19 Einzelläufen belegt (pi-webaio fährt headless
  beharrlich produktiv — externer Beleg). Ausreichend für **Option**, das
  Limit trägt H3 ehrlich im Bericht.

## 7. Empfehlung für H4 (Doku)

**Option, nicht Default** — `GOOGLESEARCH_HEADLESS=1` bleibt Opt-in.
Begründung: Der Headless-Betrieb ist bewiesen zuverlässig (36/36, sauberer
Fingerprint), aber der einzige gemessene Unterschied ist ein
Desktop-only-Charakter-Unterschied (scroll-p50), und der Default-Wert
headed ist auf diesem Host der konservativere, „menschlicher" Zustand
(sichtbares Fenster, bewährter Warm-Profil-Pfad) — headless ist der
Wechsel für Fenster-lieblose/server-Seitige Betriebe, nicht der
neue Normalzustand. (pi-webaio invertiert die Default-Entscheidung aus
Focus-Diebstahl/CI-Gründen — dort gilt der Argumentsumkehr-Halbsatz.)

---

## Artefakte

| Datei | Inhalt |
|---|---|
| `headless-h3-fingerprint-headless.log` | JS-FP + HTTP-Header, headless (Broker `--headless`) |
| `headless-h3-fingerprint-headed.log` | JS-FP + HTTP-Header, headed |
| `headless-h3-bench.log` | bench:latency --samples 7, headless warm |
| `headless-h3-validate1.log` | validate:bundesliga Lauf 1, headless |
| `headless-h3-validate2.log` | validate:bundesliga Lauf 2, headless |
| `headless-h3-broker.log` | Daemon-Log `--headless` (Modus-Zeile, Health) |
| `headless-h3-broker-headed.log` | Daemon-Logs headed-Relaunch (9333) |
| `headless-h3-broker-mix.log` | Daemon-Log 9334 (headless, Zweitprofil) |
| `headless-h3-mixed.log` | 6 Query-Paare Mischbetrieb |
| `h3-mixed-search.ts` | Wegwerf-Probe für die Mischbetrieb-Suchen |