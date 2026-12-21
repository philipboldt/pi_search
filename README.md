# pi_search

Web search for [Pi](https://github.com/earendil-works/pi-coding-agent) — your coding
agent's way to actually look things up on the internet.

Ask a question, get the best search results back as structured JSON, **plus** the AI
summary from the Google AI Overview. No API key, no scraping service — a real Chrome
runs the search for you.

## What you get

- **Search results** — top hits with title, URL and snippet, as clean JSON
- **AI summary** — the AI Overview of the search page, straight from Google
- **Multiple engines** — Google, DuckDuckGo and Bing in parallel, with consensus
  ranking across them
- **Fresh news** — time filters for the last day, week, month or year
- **Cache** — repeated searches are served instantly, no engine visit
- **A `/psearch` command** — search from the Pi prompt, no agent needed

Two tools are available for the agent:

| Tool | Purpose |
|---|---|
| `pi_search` | Full search: results + AI summary, one engine or several |
| `pi_ai_search` | Just the AI summary to a question |

## Install

```bash
git clone https://github.com/philipboldt/pi_search.git
cd pi_search
npm install
npm run install:extension
```

The installer doesn't copy anything — it registers the extension in
`~/.pi/agent/settings.json`, so Pi runs it straight from the clone (no drift:
edit the repo, restart Pi, done). Chrome is managed automatically — a warm
broker keeps searches fast (p50 ≈ 4 s).

> Moving or deleting the clone later? Remove the entry from
> `~/.pi/agent/settings.json` ("extensions") and re-register, or just re-run
> `npm run install:extension` from the new location.

## Usage

In Pi, just ask the agent something it needs to look up — or use the command:

```
/psearch latest Pi release
/psearch pi coding agent +ddg      # google + duckduckgo in parallel
```

## How it works (the short version)

A persistent Chrome runs in the background with its own profile. Searches get
their own page, scroll like a human, and survive consent modals and captchas.
The results page is parsed into clean JSON and snapshotted, so the agent (and you)
can inspect exactly what came back.

Full architecture and internals: [`project.md`](project.md) and [`docs/`](docs/).

## A note on Google's rules

Automated access to Google can technically violate its terms of service —
this is the honest caveat of doing it with a browser. For production or
regulated use, the official alternatives are the
[Google Custom Search JSON API](https://developers.google.com/custom-search/v1/overview)
and the Gemini API.

---

Built with ❤️ and AI.