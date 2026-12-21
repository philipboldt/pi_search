> **Status: done, archived (step V7, 2026-12).** H1–H4 (headless hardening + validation — judgment: production-ready)
>
# plan-headless.md — Headless option: webaio latency era, webaio headless path

> Branch: `feat/headless-option` (base `f8c7b84`, state of L9). Motivation:
> **The browser windows are annoying.** pi-webaio drives its Google broker
> PERSISTENTLY headless (`--headless=new` default, visible only via
> `GREEDY_SEARCH_VISIBLE=1`). We have `GOOGLESEARCH_HEADLESS=1` already,
> but unhardened (no UA override → „HeadlessChrome"-UA = detection signal
> No. 1). Question: **Can we run headless?** Answer: analysis (H1),
> hardening (H2), evidence (H3), docs (H4).

---

## 1. Known facts (research state before plan creation)

- pi-webaio `bin/launch.mjs`: headless by default; headless args:
  `--headless=new`, `--user-agent=…Chrome/<major>…` (major from the
  install folder, WITHOUT „HeadlessChrome"); both modes:
  `--window-size=1920,1080`, `--force-color-profile=srgb`,
  `--disable-features=DevToolsPrivacyUI`; `about:blank`; `--no-sandbox`
  only when root. Mode-marker file + kill-and-relaunch on mode switch.
- Us `src/stealth.ts`: `GOOGLESEARCH_HEADLESS=1` → Playwright
  `headless: true`. Init script patches webdriver/chrome/plugins/languages.
  **Missing**: UA override, window-size, srgb, DevToolsPrivacyUI.
- Host: Windows → `--headless=new` without Xvfb. Playwright ^1.58.

## 2. Steps (EACH ONE agent, sequential, commit per step)

| # | Step | Core |
|---|---|---|
| **H1** | Analysis + web research | `docs/headless-analysis.md`: webaio strategy, **live-measured** headless fingerprints on our machine (UA/webdriver/plugins/WebGL), detection-vectors matrix 2025/26 with sources, H2 work list |
| **H2** | Hardening | UA override (real Chrome major), `--window-size`, srgb, DevToolsPrivacyUI; `npm run broker -- --headless`; fingerprint smoke + search smoke |
| **H3** | Validation | bench + validator **×2** headless vs. headed baselines (p50 4.2 s / 32.2 s); sorry/captcha counters; judgment PRODUCTION-READY/CONDITIONAL/NO + default recommendation |
| **H4** | Docs | project.md §2/§7.4/§9/§10, README, docs/headless-analysis.md (decision), next.md |

## 3. Risks

- **Captcha rate headless**: unproven — hence validator ×2 in H3;
  escape hatch stays `GOOGLESEARCH_HEADLESS` off (headed).
- **UA-override consistency**: UA ↔ platform ↔ Accept-Language ↔ plugins
  have to match (webaio argument: Cloudflare/DataDome check that).
- **WebGL/SwiftShader** in headless=new: renderer string could differ;
  H1 measures, H2 hardens ONLY if H1 prioritizes it (no invented spoofing).
- **18-way parallel headless**: pages share the browser — should be
  behaviorally totally identical, H3 validator covers it.

## 4. Conventions (for all agents)

- Branch `feat/headless-option`, one commit per step; tabs, double
  quotes, ESM `.js` suffixes, German JSDoc; no new dependencies;
  `npm run check` green before commit; `npm run lint:fix` allowed.
- Agents commit themselves; orchestrator verifies.
