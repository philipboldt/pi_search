/**
 * Installs the Googlesearch extension GLOBAL for Pi:
 * writes the development path into ~/.pi/agent/settings.json ("extensions")
 * (no copying, no drift, and Pi deduplicates automatically when Pi is started
 * directly in this repo — unlike a wrapper file under
 * ~/.pi/agent/extensions/, which would collide with .pi/extensions/pi-search.ts).
 *
 *   npm run install:extension
 *
 * Removal: delete the entry from ~/.pi/agent/settings.json ("extensions").
 * Restart Pi (or /reload) after the installation.
 */
import * as os from "node:os";
import * as path from "node:path";
import * as fs from "node:fs/promises";
import { PACKAGE_ROOT } from "../src/paths.js";

const AGENT_DIR = path.join(os.homedir(), ".pi", "agent");
const SETTINGS_FILE = path.join(AGENT_DIR, "settings.json");
const LEGACY_WRAPPER = path.join(AGENT_DIR, "extensions", "googlesearch.ts");
/** Source: the project extension (ts file, Pi loads it directly and dedupes by path). */
const SOURCE = path.join(PACKAGE_ROOT, ".pi", "extensions", "pi-search.ts").replace(/\\/g, "/");

function normalizeKey(p: string): string {
	const resolved = path.resolve(p).replace(/\\/g, "/");
	return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

await fs.mkdir(AGENT_DIR, { recursive: true });

let settings: Record<string, unknown> = {};
try {
	const raw = await fs.readFile(SETTINGS_FILE, "utf8");
	settings = JSON.parse(raw) as Record<string, unknown>;
} catch (err) {
	if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
		throw err;
	}
}

const existing = Array.isArray(settings.extensions) ? (settings.extensions as unknown[]) : [];
const sourceKey = normalizeKey(SOURCE);
const alreadyPresent = existing.some((entry) => typeof entry === "string" && normalizeKey(entry) === sourceKey);

if (!alreadyPresent) {
	settings.extensions = [...existing, SOURCE];
	await fs.writeFile(SETTINGS_FILE, JSON.stringify(settings, null, 2) + "\n", "utf8");
	console.log(`Installed in ${SETTINGS_FILE}\n  → ${SOURCE}`);
} else {
	console.log(`Already installed in ${SETTINGS_FILE}\n  → ${SOURCE}`);
}

// Cleanup: remove the old wrapper file that would otherwise collide at startup
// in the repo with .pi/extensions/pi-search.ts.
try {
	await fs.unlink(LEGACY_WRAPPER);
	console.log(`Removed legacy wrapper: ${LEGACY_WRAPPER}`);
} catch (err) {
	if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
		throw err;
	}
}