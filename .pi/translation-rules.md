# Übersetzungs-Regeln (Deutsch→Englisch) / Translation Rules

Shared rulebook for the translation steps (e1–e9 = Markdown, c1–c6 = code comments).
Applied IN PLACE (files overwritten, no renames, no parallel copies).

## MD rules (e1–e9)

1. Natural technical English, tone 1:1 with the German original (no summaries, no literal-translation traps).
2. Preserve: heading levels + structure, tables (columns/cells), code fences VERBATIM, inline code, links/paths, badges, lists.
3. Code fences stay 100 % verbatim; German LITERAL STRINGS in prose/tables (e.g. quoted notes like „bing: Filler-SERP erkannt …") stay German — they reference code literals.
4. In-file anchor links (#slug) adapted to translated headings; cross-file links untouched.
5. No renames; identifiers (R6, S9, A0–B2, H2, s1–s4, …), commit hashes, engine/file names stay.
6. After writing: completeness check (line count ≈ original ±5 %, `git diff --stat`).
7. Agent briefs (`tools/agent-prompts/archive/`) keep their IMPERATIVE style.

## Code-comment rules (c1–c6)

1. Translate COMMENTS ONLY: line comments, block comments, JSDoc (natural technical English, rationale tone 1:1 — no shortening/summarizing).
2. Code tokens, identifiers, string/template literals, regexes stay 100 % VERBATIM — including German runtime strings (notes like „bing: Filler-SERP erkannt (n/3 …)", „0 Treffer extrahiert", log messages, error messages).
3. Literals quoted INSIDE comments stay German: only the surrounding prose is translated (e.g. `// Note 'bing: Filler-SERP erkannt' → Fallback-Trigger` → `// Note 'bing: Filler-SERP erkannt' → fallback trigger`).
4. JSDoc tags (@param/@returns/@example) stay, only their prose is translated; @example blocks verbatim.
5. Identifier names (ZERO_HIT_DRIFT_RE, PAGE_BUDGET_FLOOR_MS, EngineId …) stay.
6. Tests: test-name strings, assertion strings, fixture data and German result titles in fixtures stay verbatim (test() descriptions are strings!).
7. Extension: promptGuideline-/command-description STRINGS stay verbatim (runtime literals, even German ones).
8. JSON configs: only `//` comments are translated; keys/strings verbatim.

## Pitfalls

- Tool-argument stringification: long multi-edit calls / huge arrays can arrive as JSON strings → prefer 1–2 targeted edits per file or a small node/python script.
- CRLF files: `edit` anchors with `\n` don't match → work line-based.
- Line count at end ≈ original ±2 % (code) / ±5 % (MD).

## Glossary (DE→EN)

| Deutsch | English |
|---|---|
| Treffer | results |
| Wurf / Lauf | run / attempt |
| zweiter Wurf | second attempt |
| Zeitfilter | time filter |
| Graceful Degrade | graceful degrade |
| Rest-Deadline / Rest-Budget | remaining deadline / budget |
| Deferred | deferred |
| Canary | canary |
| Cooldown | cooldown |
| Backlog-Point | backlog item |
| Aufwand | effort |
| erledigt | done |
| lebende Datei | living document |
| Problemchronik | issue chronology |
| Dateitabelle | file table |
| Wettbewerbsrecherche | competitive research |
| Offene Punkte | open items |
| Filler-SERP | filler SERP |
| Wall / Bot-Wall | wall / bot wall |
| Interstitial | interstitial |
| Nachlauf (Nachlauf-Lauf) | follow-up run |
| Sektion | section |
| Frische | freshness |
| Consensus | consensus |
| Wegwerf-Skript | throwaway script |
| Probe | probe |
| Wartezeit | latency |
| Ausfall | failure |
| Aufrösung | resolution |

## Gate (per step)

- MD steps: only MD changes + 1 commit (`docs: English translation — <scope>`).
- Code steps: `npm run lint && npm run typecheck && npm test` (230 tests) + 1 commit (`docs: English code comments — <scope>`).
- Full `npm run check` only in the final review step.
- Commit message via file (`.commit-msg.txt`) if quotes truncate in `-m`.