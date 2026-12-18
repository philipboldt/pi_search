#!/usr/bin/env bash
# Orchestrator: startet einen Subagent für einen Plan-Schritt.
#
# Usage: bash tools/run-agent.sh S1 [watch|quiet]
#
#   watch (Default, wenn stdout ein TTY ist)
#       pi --mode json: Live-Ansicht im eigenen Terminal — Tool-Starts/
#       Ends, Assistententext, Token-Usage; der komplette JSONL-Stream
#       landet in test-artifacts/agent-S1.jsonl, die gescrubte
#       Assistenten-Antwort in agent-S1.out.log (wie bisher).
#   quiet
#       pi --print wie bisher: nur Finaltext, Logs nach artifacts.
#       (Automatisch, wenn stdout kein TTY ist, z. B. in tmux/CI.)
#
# Exit-Code = pi-Exit-Code.
set -u
step="$1"
mode="${2:-}"
cli="C:/Users/phili/AppData/Roaming/npm/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js"
prompt="$(cat "tools/agent-prompts/${step}.md")"

if [ -z "$mode" ]; then
	if [ -t 1 ]; then mode="watch"; else mode="quiet"; fi
fi

if [ "$mode" = "quiet" ]; then
	node "$cli" --print --no-session "$prompt" \
		> "test-artifacts/agent-${step}.out.log" 2> "test-artifacts/agent-${step}.err.log"
	code=$?
	echo "=== run-agent ${step}: exit=${code} ==="
	tail -40 "test-artifacts/agent-${step}.out.log"
	exit $code
fi

# watch: JSONL-Stream live formatieren + gleichzeitig persistence-fähig
# ablegen (node filtert selbst — keine jq-Annahme, kein buffering-Problem).
node "$cli" --mode json --no-session "$prompt" \
	2> "test-artifacts/agent-${step}.err.log" \
	| node tools/watch-agent.mjs "$step"
code=${PIPESTATUS[0]}
echo
echo "=== run-agent ${step}: exit=${code} ==="
echo "Stream:  test-artifacts/agent-${step}.jsonl"
echo "Antwort: test-artifacts/agent-${step}.out.log"
exit $code