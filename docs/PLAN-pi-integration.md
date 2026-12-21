# Plan: Integrate Googlesearch optimally into the Pi coding agent

Status: 2026-12-13 · Sources: live SERP („pi coding agent extensions custom tools
documentation") + official docs (`docs.pi.dev` → `extensions.md`, 3400 lines)

## Search results (live SERP)

| # | Result | Relevance |
|---|---------|----------|
| 1 | docs.pi.dev › latest › extensions | **Primary source** — `registerTool`, `executionMode`, `outputSchema`, `signal`/`onUpdate`, installation |
| 2 | github.com › oh-my-pi › custom-tools.md | Second implementation of the same idea (reference for tool design) |
| 3–5 | pi.dev, heypi.dev, pi.ubitools.com | Confirm: extension (not MCP) is the canonical path |
| 6–9 | pi.dev/packages, kieran.build, joelclaw.com, dev.to | Distribution via `pi install` / packages |

**Core statement of the docs:** Custom tools via `pi.registerTool()` are the
canonical integration path (better than MCP: no separate process, full type
participation, `/reload` hot reload, access to `ctx.ui`).

## Starting point

The integration already exists as a **project extension**
(`.pi/extensions/pi-search.ts`):

- `pi_search` — top results (default 10) as JSON + `aiSummary`
- `pi_ai_search` — just the AI summary
- `/psearch <query>`, `/cache list|clear` — commands
- Visible Chrome with persistent profile, stealth, rate limit, LRU cache

Live operation has today exposed two weaknesses that the docs address
explicitly:

1. **Parallel race**: Pi executes the tool calls of an assistant message
   in parallel by default. Two concurrent `pi_search` calls
   shared the same browser context → empty SERP parsing.
   *Hardened (commit follows):* `executionMode: "sequential"` + promise-chain
   mutex (`withBrowserLock`) + extraction retry.
2. **Silent failures**: „Keine Suchtreffer" was a `throw` without context.

## Phase 1 — Tool quality (Pi-native, high payoff)

1. **`promptSnippet` + `promptGuidelines`** — so the model knows *when*
   it takes `pi_search` instead of the internal search tool, e.g.:
   - Snippet: „Websuche bei Google: Top-Treffer (JSON) + KI-Zusammenfassung"
   - Guidelines (must name the tool!):
     „Use pi_search when current/live web results or the Google AI
     Overview are needed; repeat queries within 24 h are served from cache."
2. **`outputSchema` + `structuredContent`** — declare `SearchResponse` as
   a structured result; codemode scripts then receive
   `structuredContent` instead of text (docs: „Structured output").
3. **Errors via `isError: true` instead of `throw`** — catch `CaptchaError`/
   `GoogleSearchError` and return them as a result with `details`,
   so the model *and* the user see the reason („Captcha erkannt — im Chrome-
   Fenster lösen" instead of a bare stack).
4. **`signal` + `onUpdate`** — abort propagation (Esc during a 30–60 s
   search run) and progress („Browser startet…", „Tippe Query…",
   „Scrolle SERP…") into the tool UI.
5. **`renderCall` / `renderResult`** — compact TUI rendering: query,
   result count, AI-summary badge (pattern: `examples/extensions/todo.ts`).

## Phase 2 — Installation & distribution (global instead of project-only)

Web search is useful across projects → **global extension**:

1. Structure as a Pi package (docs „Package with dependencies"):
   ```
   ~/.pi/agent/extensions/pi_search/
     package.json        # dependencies: playwright; pi.extensions: ["./index.ts"]
     index.ts            # extension entry (current pi-search.ts)
     src/…               # search.ts, browser.ts, stealth.ts, …
   ```
   or via `pi install` / `settings.json` → `"extensions": ["C:/Users/phili/pi_search/.pi/extensions"]`.
2. **⚠ Path problem (most important point!):** `.profile/` and `.cache/` are
   currently resolved **relative to the cwd** — as a global extension, the
   profile/cache would move per project (a fresh Chrome profile + empty cache
   per JDK workspace). Fix: reroute from the project cwd to the
   **extension root** in `browser.ts`/`persist.ts` (based on
   `import.meta.dirname`) or make it configurable via settings.
3. Keep the dev loop: the repo stays standalone, `settings.json` points at
   the development path → `/reload` after every change.

## Phase 3 — Operations

1. **`session_shutdown`**: register an idempotent handler for `closeBrowser()`
   (docs: „Long-lived resources and shutdown" — resources only start at
   `session_start`/first call, which `browser.ts` already does).
2. **Profile-lock docs/behavior**: the extension Chrome and the CLI
   (`npm run debug:dom --live`) share `.profile` — a second start
   fails with „Wird in einer aktuellen Browsersitzung geöffnet".
   Options: a) wait-retry on launch error, b) separate CLI profile
   variables, c) docs „close the `/cache` Chrome first".
3. **`ctx.hasUI` guards** in the commands (RPC/print mode: notify is
   a no-op, but Select/Custom are not).

## Phase 4 — Tests & workflow (still valid)

- Lint → typecheck → test → `test:offline` (snapshots) → **only then**
  `test:live` (one Google visit).
- New: a live test that makes **two parallel** `pi_search` calls
  (regression test for today's race).

## Order & effort

| Phase | Content | Effort | Status |
|-------|---------|--------|--------|
| 0 ✅ | Race hardening (sequential + mutex + retry) | done | ✅ `05f6054` |
| 1 ✅ | promptSnippet/guidelines, structuredContent, isError, signal/onUpdate, renderers | ~1 h | ✅ `1a37ba4` |
| 2 ✅ | Global installation + path anchor (extension root) | ~1–2 h | ✅ path + install:extension |
| 3 ✅ | Shutdown handler, profile lock, hasUI guards | ~30 min | ✅ |
| 4 ✅ | Regression test + README | ~30 min | ✅ test:parallel live green |

**All phases implemented.** Live regression `npm run test:parallel`: both
parallel searches („pi coding agent" + „playwright stealth") ran serially
through the mutex and both parsed results (snapshots 06:57).

**Recommendation:** Phase 1 immediately (pure file rework in
`.pi/extensions/pi-search.ts`), Phase 2 as the next larger step
(which makes the search usable in *every* project), Phases 3–4 after that.