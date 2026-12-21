# Headless analysis — pi-webaio vs. pi_search (step H1)

Status: 2026-12-13, branch `feat/headless-option` (base `f8c7b84`, L9 state).
Question: **„Can we run headless?"** — pi-webaio reference (clone in
`test-artifacts/pi-webaio`), our own codebase, **live-measured** headless
fingerprints on this host, and web research on detection vectors 2025/26.
Result: current baseline + H2 work list + operations recommendation. Implementation is H2.

**Measurement environment:** Windows, real Chrome `159.0.8154.58` (Application folder
`C:/Program Files/Google/Chrome/Application/159.0.8154.58/`), Playwright
**1.66.0** (`channel: "chrome"`), Node v26.13.1.

---

## 1. pi-webaio: the headless strategy in detail

### 1.1 Mode resolution (`src/google-ai.ts` from line 2247, „Headless resolution")

`shouldUseHeadless(explicit?)`: **default ALWAYS headless**. Visible only via
explicit opt-in — the `headless: false` argument or `GREEDY_SEARCH_VISIBLE=1`.
No more `$DISPLAY` auto-detect (it popped up a window on Linux desktops for every
`aio-websearch` run and stole focus; [CHANGELOG entry][weaio-changelog],
entry „Always-headless Chrome"). `ensureChrome()` sets
`GREEDY_SEARCH_HEADLESS`/`GREEDY_SEARCH_VISIBLE` per spawn
and calls `bin/launch.mjs`.

**Mode-marker file + relaunch logic:** `launch.mjs` writes
`greedysearch-chrome-mode` (`headless`|`visible`) next to the PID/lock file in
`GREEDYSEARCH_STATE_DIR` (default `tmpdir()`). On the next launch: if a
headless Chrome is running but visible was requested → **kill + fresh launch**
(reverse direction: headless requested while a visible Chrome is running → it
stays running, „already running"). Plus: single-flight launch lock (`O_EXCL`),
ghost-Chrome cleanup via port-PID check, and validation of the PID file's
profile (two Luna-5.6 review findings, 2026-11-14). Visible mode is additionally
**minimized** via CDP `Browser.setWindowBounds` instead of closed.

### 1.2 Launch args (`bin/launch.mjs`) — why every flag

Raw spawn of `chrome.exe` (no Playwright), own port **9222**, own profile dir,
`--profile-directory=Default`:

| Flag | Mode | Why |
|---|---|---|
| `--remote-debugging-port=9222` | both | Broker's CDP connection (`google-cdp-broker.mjs`) |
| `--disable-features=DevToolsPrivacyUI` | both | Suppresses Google's „Remote debugging erlauben?" dialog/infobar from Chrome ~138 — without it the dialog appears before the port. (Playwright workaround: Playwright itself uses `--remote-debugging-pipe`, the dialog only hangs off the **TCP port**.) |
| `--no-first-run`, `--no-default-browser-check`, `--disable-default-apps` | both | No first-run/default-browser-check/app spam |
| `--disable-blink-features=AutomationControlled` | both | **Cloudflare/DataDome check this explicitly** (code comment); sets `navigator.webdriver` and triggers automation UI |
| `--user-data-dir` + `--profile-directory=Default` | both | Own profile (cookies/consent), not the user's main Chrome |
| `--window-size=1920,1080` | both | Sets viewport AND (with headless=new) the window geometry; their stealth script mirrors `screen`/`outerWidth/Height` onto it |
| `--lang=en-US` | both | Locale consistency with UA/`Accept-Language` (webaio is en-US, we are de-DE) |
| `--force-color-profile=srgb` | both | Deterministic color values (canvas fingerprint consistency) |
| `--no-sandbox` | root/container only | `process.getuid()===0` or `PI_WEBAIO_NO_SANDBOX=1`; otherwise the „unsupported flag" infobar |
| `about:blank` | both | Start URL instead of chrome://newtab |
| **`--headless=new`** | **headless** | New Headless (explicit on purpose — since M132 bare `--headless` is the same) |
| **`--user-agent=…Chrome/<major>.0.0.0…`** | **headless-only** | See 1.3 |

### 1.3 Why `--user-agent` ONLY in headless mode?

`getChromeVersion()` reads the major from the **versioned subfolder** of the
Chrome installation directory (ours: `159.0.8154.58` → `159`; fallback
`chrome --version`, then hardcoded `136`). The UA string is
`Mozilla/5.0 (Windows NT 10.0; Win64; x64) … Chrome/<major>.0.0.0 Safari/537.36`
— **without the „HeadlessChrome" token**. Reason: headless Chrome writes the token
into `navigator.userAgent` AND into the HTTP `User-Agent` header; that is the
cheapest detection check there is ([Intoli][intoli], [Arcjet 2026][arcjet]).
In **headed** mode the default UA is correct anyway → no override needed. The
stealth script derives `navigator.userAgentData` from it (brand versions from
the same UA string), so UA, client hints and the JS API never contradict.

### 1.4 Their stealth script (`extractors/stealth-script.mjs`)

Ported from `greedysearch-pi`, validated there: *„Sannysoft 20/20 clean,
identical CreepJS fingerprints headless vs visible"* ([CHANGELOG][weaio-changelog],
Issue #62). Inventory of what **we lack** (bold = headless-critical):

- **`navigator.webdriver` deleted via `delete`** (instance AND `Navigator.prototype`)
  instead of a getter override — an own-property getter returning `undefined` is
  itself a tell; with `--disable-blink-features` the property is deletable.
- Prototype-correct **plugin/MimeType arrays** (`setPrototypeOf` on
  `Plugin.prototype`, `enabledPlugin` backreferences, `item`/`namedItem`).
- **`userAgentData` derivation from the `--user-agent` flag** (brands +
  fullVersionList consistent with the UA major; „HeadlessChrome" brand out).
- **`window.outerWidth/Height` mirror** on `innerWidth/Height` (0 in raw
  headless = bot signal) + **`screen` hard-set to 1920×1080** (headless often
  reports 800×600 with a 1920×1080 viewport).
- **WebGL vendor spoof**: `UNMASKED_VENDOR/RENDERER` → „Intel Inc." /
  „Intel Iris OpenGL Engine" (catches the SwiftShader server).
- Canvas-/AudioContext-/WebGL-`readPixels` **noise** (breaks hash
  fingerprinting), `Function.prototype.toString` **masking** of the patched
  functions („[native code]"), **CDP runtime serialization guard**
  (console patching against `Runtime.enable` leak detection).
- Odds and ends: `platform`→Win32, `maxTouchPoints`→0, `pdfViewerEnabled`→true,
  `productSub/product`, `languages`→en-US, `connection`, `mediaDevices`,
  `hardwareConcurrency`→8, `deviceMemory`→8, `chrome.app/runtime/loadTimes/csi`.

### 1.5 Headless experiences: Issue #111 and the `/sorry/` path

Under **sustained parallel load** (18 parallel searches) Google soft-blocks the
client: the tab redirects to `/sorry/` (CAPTCHA). The broker polled the page
blindly until the 5-s lane cap → symptom `deadline_expired`. Fix: `/sorry/`
detection in the navigation/location check + extraction readiness probe,
**fail-fast** with a dedicated `captcha_blocked` code; page 1 throws, page 2+
degrades; no legacy fallback (that would deterministically run into the same
IP-level block).
**Lesson for us:** webaio runs headless in continuous operation and its
documented block mechanism is **load/rate limiting, not the headless
fingerprint itself** — the CAPTCHA counter per mode is exactly the H3 question
(„Is the headless broker more captcha-prone?").

---
## 2. Our current state — live-measured fingerprints

**Method:** `test-artifacts/headless-probe.ts` (throwaway, gitignored):
`launchPersistentContext` with **exactly** our `sharedLaunchOptions()` +
`stealthInitScript`, fresh temp profile, `channel: "chrome"`, `headless: true/false`
respectively; measured via `page.evaluate` (JS vectors), request-header listener
(HTTP vectors) and PowerShell CIM (real process args).
Raw data: `test-artifacts/probe-headless.json` / `probe-headed.json`.

### 2.1 Measurement table: vector | headed | headless today (ours) | webaio

| Vector | headed (Chrome 159) | **headless today (Playwright 1.66)** | webaio (headless) |
|---|---|---|---|
| `navigator.userAgent` (JS) | `Chrome/159.0.0.0` | **`HeadlessChrome/159.0.0.0`** ⚠️ | `Chrome/<major>.0.0.0` (`--user-agent`) |
| HTTP `User-Agent` header | `Chrome/159.0.0.0` | **`HeadlessChrome/159.0.0.0`** ⚠️ | `Chrome/<major>` |
| `sec-ch-ua` (HTTP) | `"Google Chrome";v="159"…` | `"Google Chrome";v="159"…` — **brand says Chrome, UA string says HeadlessChrome → server-side contradiction** ⚠️ | Chrome brands, derived from UA |
| `navigator.userAgentData` (JS) | `undefined` | `undefined` | object, derived from UA |
| `navigator.webdriver` | `undefined` (init script) | `undefined` (init script; Playwright passes the flag itself) | `delete` + flag |
| `navigator.plugins.length` | 5 (init script) | 5 (init script) | 3, prototype-correct |
| `languages` / `vendor` / `platform` | de-DE… / Google Inc. / Win32 | identical | en-US / Google Inc. / Win32 |
| WebGL renderer | `ANGLE (AMD, AMD Radeon RX 7800 XT … D3D11)` | **identical — real GPU rendering, NO SwiftShader string** | Intel-Iris spoof (server fallback) |
| `outerWidth` vs `innerWidth` | 1316 / 1300 (Δ16, window borders) | **1439 / 1439 (Δ0)** | 1920/1920 (mirrored on inner) |
| `outerHeight − innerHeight` | 134 (title bar) | 90 (Playwright device metrics) | 0 (mirrored) |
| `screen.width/height` | = viewport (Playwright override) | = viewport | hard 1920×1080 |
| `window.chrome` | object | object | object (more complete) |
| Permissions notifications | denied | denied | denied (patched consistently) |
| Launch flag headless | — | **`--headless`** (bare; = new headless, since M132) | `--headless=new` |
| `--window-size` | — | **missing** (viewport via CDP emulation) | `1920,1080` |
| `--force-color-profile=srgb` | ✓ (Playwright default!) | **✓ (Playwright default!)** | ✓ (explicit) |
| DevToolsPrivacyUI | — | **missing** (port flag comes from us; Playwright itself uses pipe) | ✓ |
| Pointer settings | — | `--blink-settings=primaryHoverType=2,primaryPointerType=4` (Playwright default, touch-foreign) | not set (mouse default) |
| SwiftShader | — | `--enable-unsafe-swiftshader` in the command (fallback path; GPU wins) | n/a |
| `--no-sandbox` | ✓ (Playwright default) | ✓ (Playwright default) | root only |

### 2.2 The real Playwright launch args (headless, measured)

```
chrome.exe --disable-field-trial-config --disable-background-networking …
  --force-color-profile=srgb --metrics-recording-only
  --no-first-run --password-store=basic --use-mock-keychain …
  --disable-search-engine-choice-screen --unsafely-disable-devtools-self-xss-warnings
  --enable-unsafe-swiftshader --disable-stack-profiler --disable-infobars
  --disable-sync --do-not-de-elevate
  --headless --hide-scrollbars --mute-audio
  --blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4
  --no-sandbox --disable-blink-features=AutomationControlled   ← ours
  --no-first-run --no-default-browser-check --lang=de-DE        ← ours
  --user-data-dir=<…> --remote-debugging-pipe about:blank
```

**Findings in brief:**

1. **`HeadlessChrome` in the UA is real** — in JS **and** HTTP header, with
   `channel: "chrome"` and no override at all. That is our detection-relevant
   delta No. 1 (headless vs. headed).
2. **`sec-ch-ua` still reports `"Google Chrome"`** (Chrome 159 no longer writes the
   HeadlessChrome brand into the client hints — unlike what [Arcjet][arcjet]
   describes for older builds/`chrome-headless-shell`). That creates a
   **consistency contradiction at the header level**: UA token „HeadlessChrome"
   vs. client-hint brand „Google Chrome" — evaluable without a single JS line.
3. **`srgb` was already handled** — Playwright 1.66 passes
   `--force-color-profile=srgb` itself. Same for
   `--disable-blink-features=AutomationControlled` (we set it twice).
4. **WebGL is real hardware** — even headless, the AMD RX 7800 XT renders via
   D3D11; `--enable-unsafe-swiftshader` is only a fallback. **No**
   SwiftShader spoofing needed (on this host).
5. **Window geometry is plausible** — Playwright device metrics deliver
   `outerWidth==innerWidth` and Δ90 height; raw headless would give 0/800×600.
6. **`navigator.userAgentData` is `undefined` in BOTH modes in Chrome 159**
   (JS API apparently removed; only the HTTP client hints remain). Not
   headless-specific → not an H2 problem, but cross-check on more hosts
   in H3.
7. **Pointer settings**: Playwright declares `primaryPointerType=4`
   (fine/touch-like) + `availablePointerTypes=4` — on a real Windows desktop
   Chrome, mouse pointers (1) are typically available too. A subtle
   consistency tell that webaio (raw spawn) doesn't set.

---
## 3. Detection-vector matrix 2025/26

Source landscape: [Arcjet „Detect headless browsers" (2026-12-07)][arcjet] (freshest
systematic: „consistency over single tells"), [AlterLab Selenium bot detection
(2026-02-19)][alterlab], [Antybrowser HeadlessChrome-UA analysis][anty],
[Chrome blog „Removing --headless=old" (M132)][chrome-old], [Intoli (the classic)][intoli],
[Scrapfly automation detector][scrapfly-detector], webaio CHANGELOG/stealth script.

**History in one sentence:** old headless (≙ separate light binary) leaked
~8 single-bit tells; since Chrome 112 headless = full browser binary, since
**M132** `--headless` is New Headless by default (`--headless=old` only as a
separate `chrome-headless-shell`); single-bit tells are patchable —
**in 2026 consistency across all signals counts** (scoring system).

| # | Vector | What is checked today | Us (headless, measured) | Priority |
|---|---|---|---|---|
| 1 | **UA token „HeadlessChrome"** | `navigator.userAgent` + HTTP header, one-line regex | **LEAKS** (JS + header) | **P0** |
| 2 | **UA ↔ client-hints consistency** | `sec-ch-ua` brand/version vs. UA; „HeadlessChrome" brand; major deviation ≥3 | sec-ch-ua says Chrome, UA says HeadlessChrome → contradiction | **P0** (fixed with #1) |
| 3 | `navigator.webdriver` | first check before page-load finish; `false`/own getter = tell | `undefined` via init script + flag | ✓ ok (webaio: `delete` is cleaner) |
| 4 | Plugins / MimeTypes | empty array = automation; prototype correctness | 5 entries, but plain objects (no `setPrototypeOf`) | medium (Google never flagged us headed with it) |
| 5 | `window.chrome` / runtime | missing = automated context | present (init script) | ✓ ok |
| 6 | Permissions API | inconsistent notification states | patched, `denied` consistent | ✓ ok |
| 7 | `outerWidth/Height` = 0 or ≡ inner | window-frame delta | 1439/1439, ΔH 90 — plausible | low |
| 8 | `screen` 800×600 with large viewport | viewport↔screen inconsistency | screen ≡ viewport (Playwright override) | low |
| 9 | **WebGL/SwiftShader** | `UNMASKED_RENDERER` = „SwiftShader"/„Google Vulkan" | **real AMD/D3D11** on this host | low here; **high on GPU-less servers** (operations note) |
| 10 | Canvas/audio/font hashes | rendering artifacts vs. claimed device; Linux fonts | real hardware rendering pipeline = identical to headed | low (noise spoofing would rather be risk than benefit) |
| 11 | CDP leaks | `Runtime.enable` serialization, `cdc_` variables (ChromeDriver), `__nightmare` etc. | `cdc_` = ChromeDriver-only (n/a for us); Playwright uses pipe, no port leak in pages; webaio patches console-getter guard | low |
| 12 | HTTP header anomalies | header order, missing `sec-fetch-*`/`sec-ch-ua`, forbidden headers via JS | real Chrome writes all headers itself; only Accept-Language override (consistent de-DE) | ✓ ok |
| 13 | TLS clientHello (JA3/JA4) | claimed browser vs. TLS stack | real Chrome → perfect Chrome TLS | ✓ ok (our strong suite vs. curl_cffi bots) |
| 14 | Behavior (pointer movement, typing) | RoH clicks, mouse trajectories before click | `human.ts` (approach/jitter/scroll) | ✓ ok |
| 15 | IP/net reputation | hosting range, rate | residential IP; rate via broker cooldown + warmup | ✓ ok (unchanged in H2) |
| 16 | Pointer/hover settings | `primaryPointerType`/`availablePointerTypes` in `--blink-settings` | Playwright: only pointer type 4 (fine) | low–medium (webaio has mouse default) |

**Answer to the plan question „`--headless=new` vs. old headless":** irrelevant
for the choice — identical since M132 ([Chrome blog][chrome-old]). webaio's
`--headless=new` is explicit backward compatibility; Playwright's bare
`--headless` runs the same thing. The only mode with a true character of its
own is the separate `chrome-headless-shell` binary — **that must never land in
our `channel`/`executablePath`** ([Antybrowser][anty]: „automation-only
binary").

---
## 4. H2 work list — decision list

| P | Hardening | What exactly | Rationale | Risk if wrong/left |
|---|---|---|---|---|
| **P0** | **UA override (mandatory)** | Playwright **context option** `userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) … Chrome/<major>.0.0.0 Safari/537.36"` — NOT the raw `--user-agent` flag. Playwright derives `userAgentMetadata` from it (`calculateUserAgentMetadata` in the coreBundle, verified) → `sec-ch-ua` follows automatically. Major from the Chrome installation folder (port of webaio's `getChromeVersion()`) instead of from `browser.version()` (would come out to the same value, but reading the folder is launch-free and established). | Fixes vectors #1 AND #2 in one go; webaio-proven path; the Playwright option is cleaner than webaio's flag+JS-spoof combination. | **Wrong major** (Chrome updates!): UA ↔ real binaries ↔ `--force-color-profile`… above all: major deviates >2–3 from the client hints/other signals → consistency tell. **UA string only without metadata override** would be worse than no override (Arcjet: contradictions no real browser produces). Hence: context option, not flag. |
| **P1** | **DevToolsPrivacyUI** | `--disable-features=DevToolsPrivacyUI` added to our stealth args (our broker appends `--remote-debugging-port` itself; Playwright internally uses pipe). | Chrome privacy UI (since ~138) can bring a dialog/infobar with the TCP debug port — webaio-learned from raw spawn. | Low: flag missing → possibly dialog on the first port bind (operational, not detection-relevant). Flag present → known harmless. |
| **P2** | **`--window-size`** | Optional: `--window-size=<viewport>` from `pickHumanViewport()`. Playwright already sets viewport+geometry via CDP; measurement #7 shows a plausible delta. | webaio needs it because of its screen/outer spoofs; we don't necessarily. | Adding: negligible. Omitting: no measured problem → **measure again in H3 first, then decide** (no invented spoofing, analogous to the WebGL principle in the plan). |
| **P3** | **srgb** | **Do nothing** — verified: Playwright 1.66 already passes `--force-color-profile=srgb` (measurement 2.2). | Already supplied by Playwright. | — (only document it, so H2's checklist doesn't do the work twice) |
| **P3** | **WebGL/SwiftShader** | **Don't spoof** on this host (real AMD rendering even headless, measurement #9). **Operations rule:** only if ever a GPU-less server/container → `UNMASKED_RENDERER` = SwiftShader → then webaio-style vendor spoof OR Xvfb/headed. | Plan: „H2 hardens ONLY if H1 prioritizes it." | Spoofing without need: Intel-Iris string + real AMD canvas rendering = **new** consistency contradiction (Arcjet principle). |
| **P3** | **userAgentData** | Do nothing: `undefined` in both modes (Chrome-159 quirk). Cross-check in H3 whether Playwright's `userAgentMetadata` override ever populates the JS side. | No headed/headless delta → no detection lever. | — |
| **P4** | Stealth script upgrade (webaio style) | Optional, deferred: `webdriver` via `delete` instead of getter; prototype-correct plugins; `Function.prototype.toString` masking; canvas/audio noise. | Google never flagged us headed with the lighter script; webaio's script is validated against Sannysoft/CreepJS, but noise spoofs bring rather consistency risk with Google. | Noise that breaks a real Chrome context (e.g. `productSub` spoof on real Chrome) = tell. **Only individually with evidence** (H3). |
| — | **Accept-Language consistency check** | With the UA override check: UA claims Windows/x64 (platform-compatible with `navigator.platform: Win32` ✓); header stays `de-DE,…` — a DE user on Windows Chrome is consistent (q-Values Chromium form ✓, Arcjet table). | webaio hardening argument: Cloudflare/DataDome check UA↔platform↔Accept-Language↔plugins together. | Mismatch e.g. Linux UA + Win32 platform = flag. |

**To measure in H3, not H2:** captcha/`/sorry/` rate headless vs.
headed (validator ×2, webaio issue-#111 learn-retry: fail-fast instead of
polling — our `captcha.ts`/`assertNoCaptchaUrl` already covers URL detection,
webaio's `captcha_blocked` lane status is the reference for the block counter).

---

## 5. Operations question: headless as default or option?

**Pro headless default:**
- Windows are annoying (the original motivation); webaio runs headless
  **stubbornly** in continuous operation since the CHANGELOG switch — the
  documented block mechanism there is rate limiting (#111), not the fingerprint.
- `--headless=new` is **the same binary, the same render pipeline** — our
  stealth argument „real Chrome" (project.md §1) survives the mode switch
  strictly speaking: Google sees no window; the window was never a Google signal
  (all 16 vectors of the matrix are JS/HTTP/behavior signals, no window signal).
- Fewer desktop collateral effects (focus steal, which webaio had to harden
  against on Linux).

**Pro headed default (as of today):**
- Our current headless state leaks **two P0 vectors** (UA token + header
  contradiction) — unhardened, headless is **worse than headed**.
- Captcha rate headless is **unproven** (exactly the H3 question).
- The visible Chrome is part of our identity story („warm, real,
  used profile") — but the user never sees it; only we do.

**Recommendation:**
1. **H2 hardens** (P0: UA override via Playwright context option; P1:
   DevToolsPrivacyUI; P2/P3: after measurement).
2. **`GOOGLESEARCH_HEADLESS` stays the switch in BOTH directions** —
   flip the headless default only once H3 proves it: validator ×2 headless
   vs. headed (baselines p50 4.2 s / 32.2 s), sorry/captcha counter = 0 delta,
   fingerprint smoke (UA/client hints/geometry consistent).
3. **Then: headless default**, `GOOGLESEARCH_HEADLESS` with inverted
   semantics (`GOOGLESEARCH_HEADLESS=0` = headed) as **emergency exit** —
   webaio semantics (default headless, opt-in visible via
   `GREEDY_SEARCH_VISIBLE=1`) is proven, and the emergency exit must be a
   single env change.
4. **Operations note for server edition:** GPU-less host ⇒ SwiftShader renderer
   ⇒ the WebGL spoof rule from §4 applies there (or headed/Xvfb).

---
## 6. Sources

- [Arcjet — How to detect headless Chrome, Puppeteer and stealth browsers (2026-12-07)](https://arcjet.com/learn/detect-headless-browsers) — consistency systematics, client-hints contradiction tables, stealth generations.
- [AlterLab — Selenium Bot Detection: Why You Get Flagged (2026-02-19)](https://alterlab.io/blog/selenium-bot-detection-and-how-to-fix-it) — vector-by-vector guide, headless-vs-headed matrix.
- [Antybrowser — HeadlessChrome User-Agent Detection](https://antybrowser.com/headless-browser-detection-test/headless-user-agent) — M132 history, `chrome-headless-shell`, UA↔client-hints coherence.
- [Chrome for Developers — Removing --headless=old from Chrome (2024-10-23)](https://developer.chrome.com/blog/removing-headless-old-from-chrome) — M132: `--headless` ≙ New Headless.
- [Intoli — It is not possible to detect and block Chrome headless](https://intoli.com/blog/not-possible-to-block-chrome-headless/) — the UA-token classic.
- [Scrapfly — Automation Detection Tool](https://scrapfly.io/web-scraping-tools/automation-detector).
- [pi-webaio clone][weaio]: `bin/launch.mjs` (flags, `getChromeVersion`, mode file, relaunch), `src/google-ai.ts` from line 2247 (`shouldUseHeadless`, `ensureChrome`), `extractors/stealth-script.mjs` (stealth inventory), `bin/google-cdp-broker.mjs` from line 544 + CHANGELOG Issue #111 (`/sorry/` fail-fast), `CHANGELOG.md` (always-headless default, stealth port from #62), `docs/architecture.md`/`docs/usage.md` (headless behavior).
- Own measurements 2026-12-13: `test-artifacts/headless-probe.ts` → `probe-headless.json`/`probe-headed.json` (§2).
- Playwright 1.66.0 `coreBundle.js`: `userAgentMetadata: calculateUserAgentMetadata(options)` — the context option `userAgent` sets UA **and** client-hint metadata.

[weaio]: ../test-artifacts/pi-webaio/
[weaio-changelog]: ../test-artifacts/pi-webaio/CHANGELOG.md
[arcjet]: https://arcjet.com/learn/detect-headless-browsers
[alterlab]: https://alterlab.io/blog/selenium-bot-detection-and-how-to-fix-it
[anty]: https://antybrowser.com/headless-browser-detection-test/headless-user-agent
[chrome-old]: https://developer.chrome.com/blog/removing-headless-old-from-chrome
[intoli]: https://intoli.com/blog/not-possible-to-block-chrome-headless/
[scrapfly-detector]: https://scrapfly.io/web-scraping-tools/automation-detector
---

## 7. Decision + follow-up (H2–H4)

Status: 2026-12-13, branch `feat/headless-option` (H1 `09d25fe` → H2
`d6d0ba5` → H3 `f4290e3` → H4 docs). This section is the follow-up on
§4/§5 after implementation and validation.

### 7.1 H2 — hardening implemented (commit `d6d0ba5`)

Work list from §4 fully worked through:

| Item | Implementation |
|---|---|
| **P0 UA override** | Playwright **context option** `userAgent` (not the raw flag), headless branch only — `sec-ch-ua` follows automatically via `userAgentMetadata`. Major via `getChromeMajor()` (port of webaio's `getChromeVersion()`: versioned subdirectory in the Chrome application folder, memoized; fallback `chrome --version` on macOS/Linux, last resort `136`). Platform token derived via `process.platform` (Windows host → Windows UA ≙ `Win32`). |
| **P1 DevToolsPrivacyUI** | `--disable-features=DevToolsPrivacyUI` in `stealthLaunchArgs` (both modes). |
| **P1/P3 srgb** | `--force-color-profile=srgb` explicit in `stealthLaunchArgs` (Playwright 1.66 already passes it anyway; explicit like webaio for the Chromium fallback path). |
| **P2 window-size** | `--window-size=1920,1080` **headless only** (webaio style; headed is provided by the window manager anyway — measurement #7 was plausible, headed unchanged). |
| **P3 WebGL/SwiftShader** | **Not spoofed** (H1: real AMD rendering even headless). Operations note for GPU-less servers remains (§4). |
| **Broker** | `tools/broker.ts`: the `--headless` flag sets `GOOGLESEARCH_HEADLESS=1` in the daemon env (`sharedLaunchOptions()` reads it); log line names `Modus headless=new`/`headed`. Port file/daemon behavior unchanged. Local-launch fallback runs through `sharedLaunchOptions()` automatically. |

Tests: 4 new cases in `test/stealth.test.ts` (headless UA + window-size,
headed stays UA-free, common flags in both modes, major plausibility).
Fingerprint smoke headless (google.com, before → after): UA/HTTP-UA
`HeadlessChrome/159` → `Chrome/159` ✓, `sec-ch-ua` contradiction → consistent ✓,
webdriver/plugins unchanged ✓, geometry plausible ✓, WebGL real
AMD/D3D11 ✓.

### 7.2 H3 — validation headed vs. headless (commit `f4290e3`)

Comparison against the L7/L9 baselines (report:
`test-artifacts/headless-h3-bericht.md`):

| Metric | headed (L7/L9) | headless (H3) |
|---|---|---|
| Bench warm p50 | 4.2 s | **7.0 s** (+2.8 s — scroll phase alone, lazy-load timing under headless=new rasterizing) |
| Bench warm p95 / min | 9.3 s / 3.5 s | **8.8 s / 3.4 s** (equivalent) |
| Validator wall / ok | 32.2 s / 18/18 | **31.9 / 32.3 s / 36/36** (×2 runs) |
| sorry/captcha counter | 0 | **0** (grep over all logs; 55 headless searches of the H3 session without a single hit) |
| Mixed operation (6 query pairs) | avg 5.3 s | avg 5.4 s — identical status notes per pair |
| Fingerprint (H1 matrix) | — | every vector headless ≙ headed (§3 of the H3 report) |

### 7.3 Judgment + default recommendation

**Judgment (H3 §6): HEADLESS PRODUCTION-READY.** Reliability proven
(36/36, wall identical, 0 sorry/captcha), fingerprint headless ≙ headed,
the only measurement difference is a timing character difference (scroll-p50).
The honesty about disputability is carried by the report itself: the block rate
is backed by n = 2×18 + 19 individual searches, not exhaustively (pi-webaio runs
headless stubbornly in production — external evidence).

**Recommendation (H3 §7, follows the H3 judgment): option, not default.**
`GOOGLESEARCH_HEADLESS=1` stays opt-in; headed is the more conservative,
„more human" default on this host (visible window, proven warm-profile
path). Headless is the switch for window-averse/server-side operations.
(pi-webaio inverts the default decision for focus-steal/CI reasons —
there the argument-reversal half-sentence applies; operations note
GPU-less servers: §4.)

**Still open (H4/next.md):** flipping the headless default (only on
demand — webaio semantics with inverted emergency exit
`GOOGLESEARCH_HEADLESS=0`), CI with a headless lane, WebGL spoof rule
for GPU-less servers.
