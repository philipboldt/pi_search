#!/usr/bin/env node
/**
 * Live viewer for `pi --mode json` (run-agent.sh watch).
 *
 * Reads the JSONL event stream from stdin, writes it line by line
 * into test-artifacts/agent-<step>.jsonl (full persistence) and prints a
 * compact live view to stdout:
 *
 *   - tool_execution_start  →  ▸ tool    (args, truncated, one-liner)
 *   - tool_execution_end    →  ✓/✗ tool  (durationMs, error marked)
 *   - text_delta (Assistant) →  text written out as it arrives
 *   - turn_start             →  ── Turn n ─────────────
 *   - message_end (Assistant) → final text additionally into
 *                               test-artifacts/agent-<step>.out.log
 *                               (same path as in --print mode)
 *
 * Usage: pi --mode json … | node tools/watch-agent.mjs S1
 */
import * as fs from "node:fs";
import * as path from "node:path";

const step = process.argv[2] ?? "agent";
const outDir = "test-artifacts";
fs.mkdirSync(outDir, { recursive: true });
const jsonlPath = path.join(outDir, `agent-${step}.jsonl`);
const outPath = path.join(outDir, `agent-${step}.out.log`);

const jsonl = fs.createWriteStream(jsonlPath);
const out = fs.createWriteStream(outPath);

const COLS = () => (process.stdout.columns || 100);

/** Short, truncated one-line rendering of tool args. */
function summarizeArgs(args) {
	if (args === undefined || args === null) return "";
	let s;
	if (typeof args === "string") {
		s = args;
	} else if (typeof args.command === "string") {
		s = args.command;
	} else if (typeof args.path === "string") {
		s = args.path + (typeof args.offset === "number" ? ` (offset ${args.offset})` : "");
	} else {
		s = Object.entries(args)
			.map(([k, v]) => `${k}=${typeof v === "string" ? v : JSON.stringify(v)}`)
			.join(" ");
	}
	s = s.replace(/\s+/g, " ").trim();
	const max = COLS() - 12;
	return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function line(prefix, text) {
	const pad = " ".repeat(prefix.length);
	const width = Math.max(20, COLS() - prefix.length);
	const wrapped = String(text).match(new RegExp(`.{1,${width}}`, "g")) ?? [String(text)];
	return wrapped.map((w, i) => (i === 0 ? `${prefix}${w}` : `${pad}${w}`)).join("\n");
}

let turnStarted = false;
let currentTool = new Map(); // toolCallId -> toolName

function onEvent(ev) {
	switch (ev.type) {
		case "turn_start":
			turnStarted = true;
			break;

		case "assistantMessageEventUpdate":
		case "message_update": {
			const e = ev.assistantMessageEvent;
			if (e === undefined) break;
			if (e.type === "text_delta" && typeof e.delta === "string") {
				// Pass assistant text through live (without relabeling blocks
				// with a preceding text — blocks are sent one after another anyway).
				process.stdout.write(e.delta);
			}
			break;
		}

		case "tool_execution_start": {
			currentTool.set(ev.toolCallId, ev.toolName);
			const head = turnStarted ? "" : "";
			void head;
			process.stdout.write(
				line(`▸ ${ev.toolName}  `, summarizeArgs(ev.args)) + "\n",
			);
			break;
		}

		case "tool_execution_end": {
			const name = currentTool.get(ev.toolCallId) ?? ev.toolName ?? "tool";
			const ms = typeof ev.durationMs === "number" ? ` (${(ev.durationMs / 1000).toFixed(1)}s)` : "";
			const mark = ev.isError ? "✗" : "✓";
			process.stdout.write(`${mark} ${name}${ms}\n`);
			currentTool.delete(ev.toolCallId);
			break;
		}

		case "turn_end": {
			// One line of air before the next turn.
			if (turnStarted) process.stdout.write("\n");
			turnStarted = false;
			break;
		}

		case "message_end": {
			const msg = ev.message;
			if (msg !== undefined && msg.role === "assistant" && Array.isArray(msg.content)) {
				const text = msg.content
					.filter((c) => c !== null && typeof c === "object" && c.type === "text")
					.map((c) => c.text)
					.join("");
				if (text.length > 0) out.write(text + "\n\n");
			}
			// Token usage, if present.
			const usage = ev.usage ?? ev.message?.usage;
			if (usage !== undefined && typeof usage === "object") break;
			break;
		}

		default:
			break;
	}
}

// Parse stdin line by line (readline over chunks, buffer for partial lines).
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
	jsonl.write(chunk); // Raw stream persisted
	buf += chunk;
	let idx;
	while ((idx = buf.indexOf("\n")) >= 0) {
		const lineStr = buf.slice(0, idx);
		buf = buf.slice(idx + 1);
		if (lineStr.trim() === "") continue;
		let ev;
		try {
			ev = JSON.parse(lineStr);
		} catch {
			continue; // Framing/unknown: wave through
		}
		try {
			onEvent(ev);
		} catch {
			// Viewer errors must never kill the run.
		}
	}
});
process.stdin.on("end", () => {
	if (buf.trim() !== "") {
		try {
			onEvent(JSON.parse(buf));
		} catch { /* ignore */ }
	}
	jsonl.end();
	out.end();
});