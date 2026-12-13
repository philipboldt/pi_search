#!/usr/bin/env bash
# Orchestrator: startet einen Subagent (pi --print) für einen Plan-Schritt.
# Usage: bash tools/run-agent.sh S1
set -u
step="$1"
cli="C:/Users/phili/AppData/Roaming/npm/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js"
node "$cli" --print --no-session "$(cat "tools/agent-prompts/${step}.md")" \
	> "test-artifacts/agent-${step}.out.log" 2> "test-artifacts/agent-${step}.err.log"
code=$?
echo "=== run-agent ${step}: exit=${code} ==="
tail -40 "test-artifacts/agent-${step}.out.log"
exit $code