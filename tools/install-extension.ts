/**
 * Installiert die Googlesearch-Extension GLOBAL für Pi:
 * trägt den Entwicklungspfad in ~/.pi/agent/settings.json ("extensions") ein
 * (kein Kopieren, kein Drift, und Pi dedupliziert automatisch, wenn Pi direkt
 * in diesem Repo gestartet wird – im Gegensatz zu einer Wrapper-Datei unter
 * ~/.pi/agent/extensions/, die mit .pi/extensions/google-search.ts kollidiert).
 *
 *   npm run install:extension
 *
 * Entfernen: Eintrag aus ~/.pi/agent/settings.json ("extensions") löschen.
 * Pi neu starten (oder /reload) nach der Installation.
 */
import * as os from "node:os";
import * as path from "node:path";
import * as fs from "node:fs/promises";
import { PACKAGE_ROOT } from "../src/paths.js";

const AGENT_DIR = path.join(os.homedir(), ".pi", "agent");
const SETTINGS_FILE = path.join(AGENT_DIR, "settings.json");
const LEGACY_WRAPPER = path.join(AGENT_DIR, "extensions", "googlesearch.ts");
/** Quelle: die Projekt-Extension (ts-Datei, Pi lädt sie direkt und dedupliziert per Pfad). */
const SOURCE = path.join(PACKAGE_ROOT, ".pi", "extensions", "google-search.ts").replace(/\\/g, "/");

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

// Aufräumen: alte Wrapper-Datei entfernen, die sonst beim Start im Repo mit
// .pi/extensions/google-search.ts kollidiert.
try {
	await fs.unlink(LEGACY_WRAPPER);
	console.log(`Removed legacy wrapper: ${LEGACY_WRAPPER}`);
} catch (err) {
	if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
		throw err;
	}
}