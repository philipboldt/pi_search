import * as fs from "node:fs";
import * as path from "node:path";
import { PACKAGE_ROOT } from "./paths.js";

/**
 * Telemetry log for the search (replaces console.error in src/).
 *
 * Why: the extension runs IN the process of the Pi TUI. console.error()
 * then writes directly to the terminal and repaints the TUI rendering —
 * e.g. `[goto] done 2/9 (+7 pending)` from the deferred job that keeps
 * running after the tool call returned.
 *
 * Location: .cache/search.log (rotates to search.log.1 at ~1 MB).
 * Logging must NEVER break a search — every error is swallowed.
 */
const LOG_DIR = path.join(PACKAGE_ROOT, ".cache");
const LOG_FILE = path.join(LOG_DIR, "search.log");
const MAX_BYTES = 1_000_000;

export function searchLog(line: string): void {
	try {
		fs.mkdirSync(LOG_DIR, { recursive: true });
		try {
			if (fs.statSync(LOG_FILE).size > MAX_BYTES) {
				fs.renameSync(LOG_FILE, `${LOG_FILE}.1`);
			}
		} catch {
			// File doesn't exist yet — nothing to rotate.
		}
		fs.appendFileSync(LOG_FILE, `${new Date().toISOString()} ${line}\n`);
	} catch {
		// Telemetry is best effort.
	}
}