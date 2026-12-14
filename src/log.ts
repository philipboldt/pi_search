import * as fs from "node:fs";
import * as path from "node:path";
import { PACKAGE_ROOT } from "./paths.js";

/**
 * Telemetrie-Log für die Suche (ersetzt console.error in src/).
 *
 * Warum: Die Extension läuft IM Prozess des Pi-TUI. console.error()
 * schreibt dann direkt ins Terminal und übermalt die TUI-Darstellung —
 * z. B. `[goto] done 2/9 (+7 pending)` aus dem Deferred-Job, der nach
 * Return des Tool-Calls noch weiterläuft.
 *
 * Ablage: .cache/search.log (rotiert bei ~1 MB nach search.log.1).
 * Loggen darf einen Suche NIE kippen — jeder Fehler wird verschluckt.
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
			// Datei existiert noch nicht — nichts zu rotieren.
		}
		fs.appendFileSync(LOG_FILE, `${new Date().toISOString()} ${line}\n`);
	} catch {
		// Telemetrie ist best effort.
	}
}