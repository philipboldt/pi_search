#!/usr/bin/env node
/**
 * Live-Viewer für `pi --mode json` (run-agent.sh watch).
 *
 * Liest den JSONL-Event-Stream von stdin, schreibt ihn Zeile für Zeile
 * nach test-artifacts/agent-<step>.jsonl (Volle Persistenz) und gibt eine
 * kompakte Live-Ansicht auf stdout aus:
 *
 *   - tool_execution_start  →  ▸ tool    (args, eingekürzt, 1-Zeiler)
 *   - tool_execution_end    →  ✓/✗ tool  (durationMs, Fehler markiert)
 *   - text_delta (Assistant) →  Text wird gezeilt geschrieben
 *   - turn_start             →  ── Turn n ─────────────
 *   - message_end (Assistant) → Finaltext zusätzlich nach
 *                               test-artifacts/agent-<step>.out.log
 *                               (derselbe Pfad wie im --print-Modus)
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

const isTTY = Boolean(process.stdout.isTTY);
const COLS = () => (process.stdout.columns || 100);

/** Kurze, eingekürzte Ein-Zeilen-Darstellung von Tool-Args. */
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

let turn = 0;
let turnStarted = false;
let currentTool = new Map(); // toolCallId -> toolName

function onEvent(ev) {
	switch (ev.type) {
		case "turn_start":
			turn += 1;
			turnStarted = true;
			break;

		case "assistantMessageEventUpdate":
		case "message_update": {
			const e = ev.assistantMessageEvent;
			if (e === undefined) break;
			if (e.type === "text_delta" && typeof e.delta === "string") {
				// Assistant-Text live durchlassen (ohne vorangestellten Text
				// neu zu labeln — Blöcke werden eh hintereinander gesendet).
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
			// Vor dem nächsten Turn eine Zeile Luft.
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
			// Token-Usage, falls vorhanden.
			const usage = ev.usage ?? ev.message?.usage;
			if (usage !== undefined && typeof usage === "object") break;
			break;
		}

		default:
			break;
	}
}

// Stdin zeilenweise parsen (readline über chunks, Puffer für Teilzeilen).
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
	jsonl.write(chunk); // Rohstream persists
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
			continue; // Framing/Unbekanntes: durchwinken
		}
		try {
			onEvent(ev);
		} catch {
			// Viewer-Fehler dürfen den Lauf nie killen.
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