# Headless-Analyse — pi-webaio vs. googlesearch (Schritt H1)

Stand: 2026-12-13, Branch `feat/headless-option` (Base `f8c7b84`, L9-Stand).
Frage: **„Können wir headless fahren?"** — pi-webaio-Referenz (Clone in
`test-artifacts/pi-webaio`), eigene Codebasis, **live gemessene** Headless-
Fingerabdrücke auf diesem Host und Web-Recherche zu Detection-Vektoren 2025/26.
Ergebnis: Ist-Baseline + H2-Arbeitsliste + Betriebs-Empfehlung. Umsetzung ist H2.

**Messumgebung:** Windows, echtes Chrome `159.0.8154.58` (Application-Ordner
`C:/Program Files/Google/Chrome/Application/159.0.8154.58/`), Playwright
**1.66.0** (`channel: "chrome"`), Node v26.13.1.

---

## 1. pi-webaio: die Headless-Strategie im Detail

### 1.1 Modus-Auflösung (`src/google-ai.ts` ab Z. 2247, „Headless resolution")

`shouldUseHeadless(explicit?)`: **Default IMMER headless**. Visible nur per
explizitem Opt-in — `headless: false`-Argument oder `GREEDY_SEARCH_VISIBLE=1`.
Kein `$DISPLAY`-Auto-Detect mehr (der poppte auf Linux-Desktops bei jedem
`aio-websearch` ein Fenster und stahl Focus; [CHANGELOG-Eintrag][weaio-changelog],
Entry „Always-headless Chrome"). `ensureChrome()` setzt pro Spawn
`GREEDY_SEARCH_HEADLESS`/`GREEDY_SEARCH_VISIBLE` und ruft `bin/launch.mjs`.

**Mode-Marker-Datei + Relaunch-Logik:** `launch.mjs` schreibt
`greedysearch-chrome-mode` (`headless`|`visible`) neben PID-/Lock-File in
`GREEDYSEARCH_STATE_DIR` (Default `tmpdir()`). Beim nächsten Launch: läuft ein
Headless-Chrome, aber Visible angefragt → **Kill + Fresh-Launch** (umgekehrte
Richtung: Headless angefragt bei laufendem Visible-Chrome → bleibt stehen,
„already running"). Dazu: Single-flight-Launch-Lock (`O_EXCL`),
Ghost-Chrome-Cleanup per Port-PID-Check und Profil-Validierung der PID-Datei
(zwei Luna-5.6-Review-Findings, 2026-11-14). Visible-Modus wird zusätzlich per
CDP `Browser.setWindowBounds` **minimiert** statt geschlossen.

### 1.2 Launch-Args (`bin/launch.mjs`) — Warum jedes Flag

Roh-Spawn von `chrome.exe` (kein Playwright), eigener Port **9222**, eigenes
Profil-Dir, `--profile-directory=Default`:

| Flag | Modus | Warum |
|---|---|---|
| `--remote-debugging-port=9222` | both | CDP-Anbindung des Brokers (`google-cdp-broker.mjs`) |
| `--disable-features=DevToolsPrivacyUI` | both | Unterdrückt Googles „Remote debugging erlauben?"-Dialog/Infobar ab Chrome ~138 — ohne ihn steht der Dialog vor dem Port. (Playwright-Umfahrung: Playwright selbst fährt `--remote-debugging-pipe`, der Dialog hängt nur am **TCP-Port**.) |
| `--no-first-run`, `--no-default-browser-check`, `--disable-default-apps` | both | Kein First-Run/Default-Browser-Check/App-Spam |
| `--disable-blink-features=AutomationControlled` | both | **Cloudflare/DataDome prüfen das explizit** (Kommentar im Code); setzt `navigator.webdriver` und triggert Automation-UI |
| `--user-data-dir` + `--profile-directory=Default` | both | Eigenes Profil (Cookies/Consent), ohne das user's Haupt-Chrome |
| `--window-size=1920,1080` | both | Setzt Viewport UND (bei headless=new) die Fenster-Geometrie; ihr Stealth-Script spiegelt `screen`/`outerWidth/Height` darauf |
| `--lang=en-US` | both | Locale-Konsistenz zum UA/`Accept-Language` (webaio ist en-US, wir de-DE) |
| `--force-color-profile=srgb` | both | Deterministische Farbwerte (Canvas-Fingerprint-Konsistenz) |
| `--no-sandbox` | nur root/Container | `process.getuid()===0` oder `PI_WEBAIO_NO_SANDBOX=1`; sonst „unsupported flag"-Infobar |
| `about:blank` | both | Start-URL statt chrome://newtab |
| **`--headless=new`** | **headless** | New Headless (selbst explizit — ab M132 ist auch nacktes `--headless` dasselbe) |
| **`--user-agent=…Chrome/<major>.0.0.0…`** | **headless-only** | Sieht 1.3 |

### 1.3 Warum `--user-agent` NUR im Headless-Modus?

`getChromeVersion()` liest die Major aus dem **versionierten Unterordner** des
Chrome-Installationsverzeichnisses (bei uns: `159.0.8154.58` → `159`; Fallback
`chrome --version`, dann Hardcode `136`). Der UA-String ist
`Mozilla/5.0 (Windows NT 10.0; Win64; x64) … Chrome/<major>.0.0.0 Safari/537.36`
— **ohne „HeadlessChrome"-Token**. Grund: Headless-Chrome schreibt den Token
in `navigator.userAgent` UND ins HTTP-`User-Agent`-Header; das ist der
billigste Detection-Check überhaupt ([Intoli][intoli], [Arcjet 2026][arcjet]).
Im **headed**-Modus stimmt der Default-UA ohnehin → kein Override nötig. Der
Stealth-Script leitet daraus `navigator.userAgentData` ab (Brand-Versionen aus
demselben UA-String), damit UA, Client Hints und JS-API nie widersprechen.

### 1.4 Ihr Stealth-Script (`extractors/stealth-script.mjs`)

Aus `greedysearch-pi` portiert, dort validiert: *„Sannysoft 20/20 clean,
identical CreepJS fingerprints headless vs visible"* ([CHANGELOG][weaio-changelog],
Issue #62). Inventar, das **bei uns fehlt** (fett = headless-kritisch):

- **`navigator.webdriver` per `delete`** (Instanz UND `Navigator.prototype`)
  statt Getter-Override — ein own-property-Getter, der `undefined` liefert, ist
  selbst ein Tell; mit `--disable-blink-features` ist das Property deletebar.
- Prototype-korrekte **Plugin-/MimeType-Array**s (`setPrototypeOf` auf
  `Plugin.prototype`, `enabledPlugin`-Backreferences, `item`/`namedItem`).
- **`userAgentData`-Ableitung aus dem `--user-agent`-Flag** (Brands +
  fullVersionList konsistent zur UA-Major; „HeadlessChrome"-Brand raus).
- **`window.outerWidth/Height`-Spiegel** auf `innerWidth/Height` (0 in rohem
  Headless = Bot-Signal) + **`screen` hart auf 1920×1080** (headless meldet oft
  800×600 bei 1920×1080-Viewport).
- **WebGL-Vendor-Spoof**: `UNMASKED_VENDOR/RENDERER` → „Intel Inc." /
  „Intel Iris OpenGL Engine" (fängt SwiftShader-Server ab).
- Canvas-/AudioContext-/WebGL-`readPixels`-**Rauschen** (bricht Hash-
  Fingerprinting), `Function.prototype.toString`-**Maskierung** der gepatchten
  Funktionen („[native code]"), **CDP-Runtime-Serialization-Guard**
  (console-Patching gegen `Runtime.enable`-Leak-Detektion).
- Kleinkram: `platform`→Win32, `maxTouchPoints`→0, `pdfViewerEnabled`→true,
  `productSub/product`, `languages`→en-US, `connection`, `mediaDevices`,
  `hardwareConcurrency`→8, `deviceMemory`→8, `chrome.app/runtime/loadTimes/csi`.

### 1.5 Headless-Erfahrungen: Issue #111 und der `/sorry/`-Pfad

Unter **anhaltender Parallel-Last** (18 parallele Suchen) soft-blockt Google den
Client: Redirect der Tab-Auf `/sorry/` (CAPTCHA). Der Broker pollte die Seite
blind bis zum 5-s-Lane-Cap → Symptom `deadline_expired`. Fix: `/sorry/`-Erkennung
in Navigation/Location-Check + Extraction-Readiness-Probe, **fail-fast** mit
dediziertem `captcha_blocked`-Code; Page-1 wirft, Page-2+ degradiert; kein
Legacy-Fallback (der würde deterministisch in denselben IP-Level-Block laufen).
**Lehre für uns:** webaio fährt headless im Dauerbetrieb und ihr dokumentierter
Block-Mechanismus ist **Last/Rate-Limiting, nicht der Headless-Fingerprint
selbst** — der CAPTCHA-Zähler pro Modus ist genau die H3-Frage („Ist der
headless-Broker captcha-anfälliger?").

---

## 2. Unser Ist-Zustand — live gemessene Fingerabdrücke

**Methode:** `test-artifacts/headless-probe.ts` (wegwerfbar, gitignored):
`launchPersistentContext` mit **exakt** unseren `sharedLaunchOptions()` +
`stealthInitScript`, frisches Temp-Profil, `channel: "chrome"`, jeweils
`headless: true/false`; gemessen per `page.evaluate` (JS-Vektoren),
Request-Header-Listener (HTTP-Vektoren) und PowerShell-CIM (echte Prozess-Args).
Rohdaten: `test-artifacts/probe-headless.json` / `probe-headed.json`.

### 2.1 Mess-Tabelle: Vektor | headed | headless heute (uns) | webaio

| Vektor | headed (Chrome 159) | **headless heute (Playwright 1.66)** | webaio (headless) |
|---|---|---|---|
| `navigator.userAgent` (JS) | `Chrome/159.0.0.0` | **`HeadlessChrome/159.0.0.0`** ⚠️ | `Chrome/<major>.0.0.0` (`--user-agent`) |
| HTTP-`User-Agent`-Header | `Chrome/159.0.0.0` | **`HeadlessChrome/159.0.0.0`** ⚠️ | `Chrome/<major>` |
| `sec-ch-ua` (HTTP) | `"Google Chrome";v="159"…` | `"Google Chrome";v="159"…` — **Brand sagt Chrome, UA-String sagt HeadlessChrome → server-seitiger Widerspruch** ⚠️ | Chrome-Brands, aus UA abgeleitet |
| `navigator.userAgentData` (JS) | `undefined` | `undefined` | Objekt, aus UA abgeleitet |
| `navigator.webdriver` | `undefined` (Init-Script) | `undefined` (Init-Script; Playwright fährt das Flag selbst mit) | `delete` + Flag |
| `navigator.plugins.length` | 5 (Init-Script) | 5 (Init-Script) | 3, prototype-korrekt |
| `languages` / `vendor` / `platform` | de-DE… / Google Inc. / Win32 | identisch | en-US / Google Inc. / Win32 |
| WebGL-Renderer | `ANGLE (AMD, AMD Radeon RX 7800 XT … D3D11)` | **identisch — echtes GPU-Rendering, KEIN SwiftShader-String** | Intel-Iris-Spoof (Server-Fallback) |
| `outerWidth` vs `innerWidth` | 1316 / 1300 (Δ16, Fensterränder) | **1439 / 1439 (Δ0)** | 1920/1920 (Spiegel auf inner) |
| `outerHeight − innerHeight` | 134 (Titelleiste) | 90 (Playwright-Device-Metrics) | 0 (gespiegelt) |
| `screen.width/height` | = Viewport (Playwright-Override) | = Viewport | hart 1920×1080 |
| `window.chrome` | Objekt | Objekt | Objekt (vollständiger) |
| Permissions notifications | denied | denied | denied (patched konsistent) |
| Launch-Flag headless | — | **`--headless`** (nackt; = new headless, ab M132) | `--headless=new` |
| `--window-size` | — | **fehlt** (Viewport via CDP-Emulation) | `1920,1080` |
| `--force-color-profile=srgb` | ✓ (Playwright-Default!) | **✓ (Playwright-Default!)** | ✓ (explizit) |
| DevToolsPrivacyUI | — | **fehlt** (Port-Flag kommt von uns; Playwright selbst fährt Pipe) | ✓ |
| Pointer-Settings | — | `--blink-settings=primaryHoverType=2,primaryPointerType=4` (Playwright-Default, touch-fremd) | nicht gesetzt (Maus-Default) |
| SwiftShader | — | `--enable-unsafe-swiftshader` im Kommando (Fallback-Pfad; GPU gewinnt) | n/a |
| `--no-sandbox` | ✓ (Playwright-Default) | ✓ (Playwright-Default) | nur bei root |

### 2.2 Die echten Playwright-Launch-Args (headless, gemessen)

```
chrome.exe --disable-field-trial-config --disable-background-networking …
  --force-color-profile=srgb --metrics-recording-only
  --no-first-run --password-store=basic --use-mock-keychain …
  --disable-search-engine-choice-screen --unsafely-disable-devtools-self-xss-warnings
  --enable-unsafe-swiftshader --disable-stack-profiler --disable-infobars
  --disable-sync --do-not-de-elevate
  --headless --hide-scrollbars --mute-audio
  --blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4
  --no-sandbox --disable-blink-features=AutomationControlled   ← unseres
  --no-first-run --no-default-browser-check --lang=de-DE        ← unsere
  --user-data-dir=<…> --remote-debugging-pipe about:blank
```

**Befunde in Kurzform:**

1. **`HeadlessChrome` im UA ist real** — in JS **und** HTTP-Header, bei
   `channel: "chrome"` ohne jeden Override. Das ist unser detectionsrelevantes
   Delta Nr. 1 (Headless vs. Headed).
2. **`sec-ch-ua` meldet trotzdem `"Google Chrome"`** (Chrome 159 schreibt den
   HeadlessChrome-Brand nicht mehr in die Client-Hints — anders als [Arcjet][arcjet]
   für ältere Builds/`chrome-headless-shell` beschreibt). Damit entsteht ein
   **Konsistenz-Widerspruch auf Header-Ebene**: UA-Token „HeadlessChrome" vs.
   Client-Hint-Brand „Google Chrome" — ohne ein einziges JS-Zeile auswertbar.
3. **`srgb` war schon erledigt** — Playwright 1.66 fährt
   `--force-color-profile=srgb` selbst mit. Gleiches gilt für
   `--disable-blink-features=AutomationControlled` (wir setzen es doppelt).
4. **WebGL ist hardware-echt** — sogar headless rendert der AMD RX 7800 XT via
   D3D11; `--enable-unsafe-swiftshader` ist nur Fallback. **Kein**
   SwiftShader-Spoofing nötig (auf diesem Host).
5. **Fenster-Geometrie ist plausibel** — Playwright-Device-Metrics liefern
   `outerWidth==innerWidth` und Δ90 Höhe; rohes Headless hätte 0/800×600.
6. **`navigator.userAgentData` ist in Chrome 159 in BEIDEN Modi `undefined`**
   (JS-API offenbar entfernt; nur die HTTP-Client-Hints bleiben). Nicht
   headless-spezifisch → kein H2-Problem, aber in H3 auf weiteren Hosts
   gegenchecken.
7. **Pointer-Settings**: Playwright deklariert `primaryPointerType=4`
   (fein/touch-artig) + `availablePointerTypes=4` — bei echtem Windows-Desktop-
   Chrome stehen typischerweise auch Maus-Pointer (1) zur Verfügung. Feiner
   Konsistenz-Tell, den webaio (Roh-Spawn) nicht setzt.

---

## 3. Detection-Vektoren-Matrix 2025/26

Quellenlage: [Arcjet „Detect headless browsers" (2026-12-07)][arcjet] (frischste
Systematik: „Konsistenz statt Einzel-Tells"), [AlterLab Selenium-Bot-Detection
(2026-02-19)][alterlab], [Antybrowser HeadlessChrome-UA-Analyse][anty],
[Chrome-Blog „Removing --headless=old" (M132)][chrome-old], [Intoli (Klassiker)][intoli],
[Scrapfly Automation-Detector][scrapfly-detector], webaio-CHANGELOG/-Stealth-Script.

**Historie in einem Satz:** Old Headless (≙ separates Light-Binary) leckte
~8 Single-Bit-Tells; ab Chrome 112 ist Headless = voller Browser-Binary, ab
**M132** ist `--headless` per Default New Headless (`--headless=old` nur noch
als separates `chrome-headless-shell`); Single-Bit-Tells sind patchbar —
**2026 zählt Konsistenz über alle Signale hinweg** (Scoring-System).

| # | Vektor | Was heute geprüft wird | Uns (headless, gemessen) | Priorität |
|---|---|---|---|---|
| 1 | **UA-Token „HeadlessChrome"** | `navigator.userAgent` + HTTP-Header, Ein-Zeilen-Regex | **LECKT** (JS + Header) | **P0** |
| 2 | **UA ↔ Client-Hints-Konsistenz** | `sec-ch-ua`-Brand/-Version vs. UA; „HeadlessChrome"-Brand; Major-Abweichung ≥3 | sec-ch-ua sagt Chrome, UA sagt HeadlessChrome → Widerspruch | **P0** (mit #1 behoben) |
| 3 | `navigator.webdriver` | Erst-Check vor Page-Load-Finish; `false`/own-Getter = Tell | `undefined` via Init-Script + Flag |✓ ok (webaio: `delete` ist sauberer) |
| 4 | Plugins / MimeTypes | leere Array = Automation; Prototype-Korrektheit | 5 Einträge, aber Plain-Objekte (kein `setPrototypeOf`) | mittel (Google hat uns headed damit nie geflaggt) |
| 5 | `window.chrome` / runtime | fehlt = automatisierter Kontext | vorhanden (Init-Script) | ✓ ok |
| 6 | Permissions-API | inkonsistente notification-States | patched, `denied` konsistent | ✓ ok |
| 7 | `outerWidth/Height` = 0 oder ≡ inner | Fensterrahmen-Delta | 1439/1439, ΔH 90 — plausibel | niedrig |
| 8 | `screen` 800×600 bei großem Viewport | Inkonsistenz Viewport↔Screen | screen ≡ Viewport (Playwright-Override) | niedrig |
| 9 | **WebGL/SwiftShader** | `UNMASKED_RENDERER` = „SwiftShader"/„Google Vulkan" | **echtes AMD/D3D11** auf diesem Host | niedrig hier; **Hoch auf GPU-losen Servern** (Betriebs-Notiz) |
| 10 | Canvas-/Audio-/Font-Hashes | Rendering-Artefakte vs. behauptetes Gerät; Linux-Fonts | echte Hardware-Rendering-Pipeline = headed identisch | niedrig (Noise-Spoofing wäre eher Risiko als Nutzen) |
| 11 | CDP-Leaks | `Runtime.enable`-Serialization, `cdc_`-Variablen (ChromeDriver), `__nightmare` etc. | `cdc_` = ChromeDriver-only (bei uns n/a); Playwright fährt Pipe, kein Port-Leak in Pages; webaio patcht console-Getter-Guard | niedrig |
| 12 | HTTP-Header-Anomalien | Header-Reihenfolge, fehlende `sec-fetch-*`/`sec-ch-ua`, verbotene Header per JS | Echter Chrome schreibt alle Headers selbst; nur Accept-Language-Override (konsistent de-DE) | ✓ ok |
| 13 | TLS-ClientHello (JA3/JA4) | Claimed-Browser vs. TLS-Stack | Echter Chrome → perfektes Chrome-TLS | ✓ ok (unsere Strong-Suite vs. curl_cffi-Bots) |
| 14 | Behavior (Pointer-Bewegung, Tippen) | RoH-Klicks, Maus-Trajektorien vor Klick | `human.ts` (Approach/Jitter/Scroll) | ✓ ok |
| 15 | IP-/Netzt-Reputation | Hosting-Range, Rate | Wohn-IP; Rate via Broker-Cooldown + Warmup | ✓ ok (unverändert in H2) |
| 16 | Pointer-/Hover-Settings | `primaryPointerType`/`availablePointerTypes` in `--blink-settings` | Playwright: nur Pointer-Typ 4 (fein) | niedrig–mittel (webaio hat Maus-Default) |

**Antwort auf die Plan-Frage „`--headless=new` vs. old headless":** irrelevant
für die Wahl — ab M132 identisch ([Chrome-Blog][chrome-old]). webaio's
`--headless=new` ist explizite Backward-Kompatibilität; Playwright's nacktes
`--headless` fährt dasselbe. Der einzige Modus mit echtem Eigencharakter ist
das separate `chrome-headless-shell`-Binary — **das darf bei uns nie in
`channel`/`executablePath` landen** ([Antybrowser][anty]: „automation-only
binary").

---

## 4. H2-Arbeitsliste — Entscheidungs-Liste

| P | Härtung | Was konkret | Begründung | Risiko, wenn falsch/gelassen |
|---|---|---|---|---|
| **P0** | **UA-Override (Pflicht)** | Playwright-**Context-Option** `userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) … Chrome/<major>.0.0.0 Safari/537.36"` — NICHT das rohe `--user-agent`-Flag. Playwright leitet daraus `userAgentMetadata` ab (`calculateUserAgentMetadata` im coreBundle, verifiziert) → `sec-ch-ua` zieht automatisch nach. Major aus dem Chrome-Installationsordner (webaio-`getChromeVersion()`-Port) statt aus `browser.version()` (liefe auf demselben Wert raus, aber Ordner-Lesart ist launch-kostenlos und etabliert). | Behebt Vektor #1 UND #2 in einem Zug; webaio-bewährter Weg; Playwright-Option ist sauberer als webaio's Flag+JS-Spoof-Kombination. | **Falscher Major** (Chrome updated!): UA ↔ reale Binaries ↔ `--force-color-profile`… vor allem: Major weicht >2–3 von den Client-Hints/anderen Signalen ab → Konsistenz-Tell. **Nur UA-String ohne Metadata-Override** wäre schlimmer als kein Override (Arcjet: contradictions no real browser produces). Deshalb: Context-Option, nicht Flag. |
| **P1** | **DevToolsPrivacyUI** | `--disable-features=DevToolsPrivacyUI` zu unseren Stealth-Args (unser Broker hängt `--remote-debugging-port` selbst dran; Playwright intern fährt Pipe). | Chrome-Privacy-UI (ab ~138) kann beim TCP-Debug-Port einen Dialog/Infobar bringen — webaio-Learned aus Raw-Spawn. | Niedrig: Flag fehlt → ggf. Dialog beim ersten Port-Bind (operativ, nicht detektionsrelevant). Flag vorhanden → bekannt harmlos. |
| **P2** | **`--window-size`** | Optional: `--window-size=<viewport>` aus `pickHumanViewport()`. Playwright setzt Viewport+Geometrie bereits per CDP; Messung #7 zeigt plausibles Delta. | webaio braucht es wegen seiner screen/outer-Spoofs; wir nicht zwingend. | Hinzufügen: vernachlässigbar. Weglassen: kein gemessenes Problem → **erst in H3 nachmessen, dann entscheiden** (kein erfundenes Spoofing, analog zum WebGL-Prinzip im Plan). |
| **P3** | **srgb** | **Nichts tun** — verifiziert: Playwright 1.66 fährt `--force-color-profile=srgb` bereits (Messung 2.2). | Bereits von Playwright mitgeliefert. | — (nur dokumentieren, damit H2's Checkliste nicht doppelt arbeitet) |
| **P3** | **WebGL/SwiftShader** | **Nicht spoofen** auf diesem Host (echtes AMD-Rendering auch headless, Messung #9). **Betriebs-Regel:** nur wenn je GPU-loser Server/Container → `UNMASKED_RENDERER` = SwiftShader → dann webaio-artiger Vendor-Spoof ODER Xvfb/headed. | Plan: „H2 härtet NUR wenn H1 es prioritisiert." | Spoofen ohne Not: Intel-Iris-String + echtes AMD-Canvas-Rendering = **neuer** Konsistenz-Widerspruch (Arcjet-Prinzip). |
| **P3** | **userAgentData** | Nichts tun: `undefined` in beiden Modi (Chrome-159-Besonderheit). In H3 gegenchecken, ob Playwright's `userAgentMetadata`-Override die JS-Seite je befüllt. | Kein headed/headless-Delta → kein Detektions-Hebel. | — |
| **P4** | Stealth-Script-Upgrade (webaio-Stil) | Optional, vertagt: `webdriver` per `delete` statt Getter; prototype-korrekte Plugins; `Function.prototype.toString`-Maskierung; Canvas-/Audio-Noise. | Google hat uns headed mit dem leichteren Script nie geflaggt; webaio's Script ist gegen Sannysoft/CreepJS validiert, aber Noise-Spoofs bringen bei Google eher Konsistenzrisiko. | Noise, das echten Chrome-Kontext bricht (z. B. `productSub`-Spoof bei echtem Chrome) = Tell. **Nur einzeln mit Evidenz** (H3). |
| — | **Konsistenz-Check Accept-Language** | Bei UA-Override prüfen: UA behauptet Windows/x64 (Plattform-kompatibel zu `navigator.platform: Win32` ✓); Header bleibt `de-DE,…` — DE-Nutzer an Windows-Chrome ist konsistent (q-Values-Chromium-Form ✓, Arcjet-Tabelle). | webaio-Härtungs-Argument: Cloudflare/DataDome prüfen UA↔Platform↔Accept-Language↔plugins zusammen. | Mismatch z. B. Linux-UA + Win32-Platform = Flag. |

**Nicht in H2, sondern H3 zu messen:** Captcha-/`/sorry/`-Rate headless vs.
headed (Validator ×2, webaio-Issue-#111-Lernretry: Fail-fast statt Pollen —
unser `captcha.ts`/`assertNoCaptchaUrl` deckt URL-Erkennung schon, webaio's
`captcha_blocked`-Lane-Status ist die Referenz für den Block-Counter).

---

## 5. Betriebs-Frage: Headless als Default oder Option?

**Pro Headless-Default:**
- Fenster nerven (die Original-Motivation); webaio fährt headless **beharrlich**
  im Dauerbetrieb seit der CHANGELOG-Umstellung — der dokumentierte Block-Mechanismus
  dort ist Rate-Limiting (#111), nicht der Fingerprint.
- `--headless=new` ist **derselbe Binary, dieselbe Render-Pipeline** — unser
  Stealth-Argument „echter Chrome" (project.md §1) überlebt den Moduswechsel
  strikt genommen: Google sieht kein Fenster; Fenster war nie ein Google-Signal
  (alle 16 Vektoren der Matrix sind JS/HTTP-/Verhaltens-Signale, kein
  Fenster-Signal).
- Weniger Desktop-Kollaterals (Focus-Steal, wie webaio es auf Linux hardten musste).

**Pro Headed-Default (Stand heute):**
- Unser Ist-Zustand headless leckt **zwei P0-Vektoren** (UA-Token + Header-
  Widerspruch) — ungehärtet ist headless **schlechter als headed**.
- Captcha-Rate headless ist **unbewiesen** (genau die H3-Frage).
- Der sichtbare Chrome ist Teil unseres Identitäts-Story („warm, echt,
  gebrauchtes Profil") — aber der Nutzer sieht ihn nie; nur wir.

**Empfehlung:**
1. **H2 härtet** (P0: UA-Override via Playwright-Context-Option; P1:
   DevToolsPrivacyUI; P2/P3: nach Messung).
2. **`GOOGLESEARCH_HEADLESS` bleibt der Schalter in BEIDE Richtungen** —
   Headless-Default erst schalten, wenn H3 es beweist: Validator ×2 headless
   vs. headed (Baselines p50 4,2 s / 32,2 s), sorry/captcha-Zähler = 0-Delta,
   Fingerprint-Smoke (UA/Client-Hints/Geometrie konsistent).
3. **Danach: Headless default**, `GOOGLESEARCH_HEADLESS` mit invertierter
   Semantik (`GOOGLESEARCH_HEADLESS=0` = headed) als **Notausgang** —
   webaio-Semantik (Default headless, Opt-in visible via
   `GREEDY_SEARCH_VISIBLE=1`) ist bewährt, und der Notausgang muss ein
   Single-Env-Wechsel sein.
4. **Betriebs-Notiz für Server-Edition:** GPU-loser Host ⇒ SwiftShader-Renderer
   ⇒ dort greift die WebGL-Spoof-Regel aus §4 (oder headed/Xvfb).

---

## 6. Quellen

- [Arcjet — How to detect headless Chrome, Puppeteer and stealth browsers (2026-12-07)](https://arcjet.com/learn/detect-headless-browsers) — Konsistenz-Systematik, Client-Hints-Widerspruchstabellen, Stealth-Generationen.
- [AlterLab — Selenium Bot Detection: Why You Get Flagged (2026-02-19)](https://alterlab.io/blog/selenium-bot-detection-and-how-to-fix-it) — Vektor-für-Vektor-Guide, Headless-vs-Headed-Matrix.
- [Antybrowser — HeadlessChrome User-Agent Detection](https://antybrowser.com/headless-browser-detection-test/headless-user-agent) — M132-Historie, `chrome-headless-shell`, UA↔Client-Hints-Kohärenz.
- [Chrome for Developers — Removing --headless=old from Chrome (2024-10-23)](https://developer.chrome.com/blog/removing-headless-old-from-chrome) — M132: `--headless` ≙ New Headless.
- [Intoli — It is not possible to detect and block Chrome headless](https://intoli.com/blog/not-possible-to-block-chrome-headless/) — UA-Token-Klassiker.
- [Scrapfly — Automation Detection Tool](https://scrapfly.io/web-scraping-tools/automation-detector).
- [pi-webaio-Clone][weaio]: `bin/launch.mjs` (Flags, `getChromeVersion`, Mode-File, Relaunch), `src/google-ai.ts` Z. 2247 ff. (`shouldUseHeadless`, `ensureChrome`), `extractors/stealth-script.mjs` (Stealth-Inventar), `bin/google-cdp-broker.mjs` Z. 544 ff. + CHANGELOG Issue #111 (`/sorry/`-Failfast), `CHANGELOG.md` (Always-headless-Default, Stealth-Port aus #62), `docs/architecture.md`/`docs/usage.md` (Headless-Verhalten).
- Eigene Messungen 2026-12-13: `test-artifacts/headless-probe.ts` → `probe-headless.json`/`probe-headed.json` (§2).
- Playwright 1.66.0 `coreBundle.js`: `userAgentMetadata: calculateUserAgentMetadata(options)` — die Context-Option `userAgent` setzt UA **und** Client-Hint-Metadata.

[weaio]: ../test-artifacts/pi-webaio/
[weaio-changelog]: ../test-artifacts/pi-webaio/CHANGELOG.md
[arcjet]: https://arcjet.com/learn/detect-headless-browsers
[alterlab]: https://alterlab.io/blog/selenium-bot-detection-and-how-to-fix-it
[anty]: https://antybrowser.com/headless-browser-detection-test/headless-user-agent
[chrome-old]: https://developer.chrome.com/blog/removing-headless-old-from-chrome
[intoli]: https://intoli.com/blog/not-possible-to-block-chrome-headless/
[scrapfly-detector]: https://scrapfly.io/web-scraping-tools/automation-detector
---

## 7. Entscheidung + Nachzug (H2–H4)

Stand: 2026-12-13, Branch `feat/headless-option` (H1 `09d25fe` → H2
`d6d0ba5` → H3 `f4290e3` → H4 Doku). Diese Sektion ist der Nachzug auf
§4/§5 nach Umsetzung und Validierung.

### 7.1 H2 — Härtung umgesetzt (Commit `d6d0ba5`)

Arbeitsliste aus §4 vollständig abgearbeitet:

| Punkt | Umsetzung |
|---|---|
| **P0 UA-Override** | Playwright-**Context-Option** `userAgent` (nicht rohes Flag), nur im Headless-Zweig — `sec-ch-ua` zieht per `userAgentMetadata` automatisch nach. Major via `getChromeMajor()` (Port aus webaio's `getChromeVersion()`: versioniertes Subverzeichnis im Chrome-Application-Ordner, memoisiert; Fallback `chrome --version` auf macOS/Linux, letzte Reserve `136`). Plattform-Token per `process.platform` abgeleitet (Windows-Host → Windows-UA ≙ `Win32`). |
| **P1 DevToolsPrivacyUI** | `--disable-features=DevToolsPrivacyUI` in `stealthLaunchArgs` (beide Modi). |
| **P1/P3 srgb** | `--force-color-profile=srgb` explizit in `stealthLaunchArgs` (Playwright 1.66 fährt es eh schon mit; explizit wie webaio für den Chromium-Fallback-Pfad). |
| **P2 window-size** | `--window-size=1920,1080` **nur headless** (webaio-Bauart; headed liefert der Window-Manager ohnehin — Messung #7 war plausibel, headed unverändert). |
| **P3 WebGL/SwiftShader** | **Nicht gespoofet** (H1: echtes AMD-Rendering auch headless). Betriebs-Notiz für GPU-lose Server bleibt (§4). |
| **Broker** | `tools/broker.ts`: `--headless`-Flag setzt `GOOGLESEARCH_HEADLESS=1` in der Daemon-Env (`sharedLaunchOptions()` liest sie); Log-Zeile nennt `Modus headless=new`/`headed`. Port-File/Daemon-Verhalten unverändert. Local-Launch-Fallback läuft automatisch über `sharedLaunchOptions()`. |

Tests: 4 neue Fälle in `test/stealth.test.ts` (headless-UA + window-size,
headed bleibt UA-frei, Common-Flags in beiden Modi, Major-Plausibilität).
Fingerprint-Smoke headless (google.com, vorher → nachher): UA/HTTP-UA
`HeadlessChrome/159` → `Chrome/159` ✓, `sec-ch-ua`-Widerspruch → konsistent ✓,
webdriver/plugins unverändert ✓, Geometrie plausibel ✓, WebGL echtes
AMD/D3D11 ✓.

### 7.2 H3 — Validierung headed vs. headless (Commit `f4290e3`)

Vergleich gegen die L7/L9-Baselines (Bericht:
`test-artifacts/headless-h3-bericht.md`):

| Metrik | headed (L7/L9) | headless (H3) |
|---|---|---|
| Bench warm p50 | 4,2 s | **7,0 s** (+2,8 s — allein scroll-Phase, Lazy-Load-Timing unter headless=new-Rasterizing) |
| Bench warm p95 / min | 9,3 s / 3,5 s | **8,8 s / 3,4 s** (gleichwertig) |
| Validator Wall / ok | 32,2 s / 18/18 | **31,9 / 32,3 s / 36/36** (×2 Läufe) |
| sorry/captcha-Zähler | 0 | **0** (grep über alle Logs; 55 headless-Suchen der H3-Sitzung ohne einen einzigen Treffer) |
| Mischbetrieb (6 Query-Paare) | Ø 5,3 s | Ø 5,4 s — identische Status-Notes pro Paar |
| Fingerprint (H1-Matrix) | — | jeder Vektor headless ≙ headed (§3 des H3-Berichts) |

### 7.3 Judgment + Default-Empfehlung

**Judgment (H3 §6): HEADLESS PRODUKTIVREIF.** Zuverlässigkeit bewiesen
(36/36, Wall identisch, 0 sorry/captcha), Fingerprint headless ≙ headed,
einzige Messdifferenz ist ein Timing-Charakter-Unterschied (scroll-p50).
Streitbar-Ehrlichkeit trägt der Bericht selbst: die Block-Rate ist mit
n = 2×18 + 19 Einzelsuchen belegt, nicht erschöpfend (pi-webaio fährt
headless beharrlich produktiv — externer Beleg).

**Empfehlung (H3 §7, folgt dem H3-Judgment): Option, nicht Default.**
`GOOGLESEARCH_HEADLESS=1` bleibt Opt-in; headed ist auf diesem Host der
konservativere, „menschlichere" Default (sichtbares Fenster, bewährter
Warm-Profil-Pfad). Headless ist der Wechsel für Fenster-lieblose/
server-seitige Betriebe. (pi-webaio invertiert die Default-Entscheidung
aus Focus-Diebstahl/CI-Gründen — dort gilt der Argumentsumkehr-Halbsatz;
Betriebs-Notiz GPU-lose Server: §4.)

**Offen bleibt (H4/next.md):** Headless-Default-Umschaltung (nur bei
Bedarf — webaio-Semantik mit invertiertem Notausgang `GOOGLESEARCH_HEADLESS=0`),
CI mit Headless-Lane, WebGL-Spoof-Regel für GPU-lose Server.
