#!/usr/bin/env bash
# Orchestrator: starts a subagent for one plan step.
#
# Usage: bash tools/run-agent.sh S1 [watch|quiet]
#
#   watch (default when stdout is a TTY)
#       pi --mode json: live view in its own terminal — tool starts/
#       ends, assistant text, token usage; the complete JSONL stream
#       lands in test-artifacts/agent-S1.jsonl, the scrubbed
#       assistant answer in agent-S1.out.log (as before).
#   quiet
#       pi --print as before: only final text, logs into artifacts.
#       (Automatic when stdout is not a TTY, e.g. in tmux/CI.)
#
# Exit code = pi exit code.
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

# watch: format the JSONL stream live + store it persistence-capably
# at the same time (node filters itself — no jq assumption, no buffering problem).
node "$cli" --mode json --no-session "$prompt" \
	2> "test-artifacts/agent-${step}.err.log" \
	| node tools/watch-agent.mjs "$step"
code=${PIPESTATUS[0]}
echo
echo "=== run-agent ${step}: exit=${code} ==="
echo "Stream:  test-artifacts/agent-${step}.jsonl"
echo "Antwort: test-artifacts/agent-${step}.out.log"
exit $code