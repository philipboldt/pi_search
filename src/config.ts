import * as path from "node:path";

/**
 * Typisierte, validierte Konfiguration (Schritt R2).
 *
 * Bündelt ALLEN `process.env`-Zugriff von src/ (GOOGLESEARCH_*):
 *  - GOOGLESEARCH_HOME       → packageRoot
 *  - GOOGLESEARCH_PROFILE    → profileDir
 *  - GOOGLESEARCH_CDP_PORT   → cdpPort
 *  - GOOGLESEARCH_HEADLESS   → headless
 *
 * Parsing-Regeln:
 *  - Werte werden getrimmt; leere Strings (nach Trim) zählen wie „unset".
 *  - Port: Integer 1–65535, sonst Default 9333. Gültigkeit wird STILL
 *    validiert (kein searchLog-Warn: config.ts lädt beim Modul-Load, und
 *    log.ts → paths.ts → config.ts wäre ein Import-Zyklus; ein
 *    Miss-Tipp sichtbarer Port reicht nicht für einen harten Fehler).
 *  - Headless ist OPT-OUT wie bisher: "0"/"false" (case-insensitiv) →
 *    false, sonst (inkl. unset/Müll) → true.
 *
 * Testbarkeit: `parseConfig(env)` ist eine reine Funktion – Tests füttern
 * sie direkt mit einem Env-Objekt. Das exportierte `config` wird zusätzlich
 * per Cache-Buster-Dynamic-Import (`../src/config.js?t=…`) neu geladen
 * (see test/config.test.ts).
 */

/** Default-Port des CDP-Brokers, wenn GOOGLESEARCH_CDP_PORT fehlt/ungültig. */
export const DEFAULT_CDP_PORT = 9333;

/** Alle zur Laufzeit konfigurierbaren Werte + ihre Pfad-Ableitungen. */
export interface GoogleSearchConfig {
	/**
	 * Paket-Root (Verzeichnis über src/), Anker für alle defaults.
	 * Env `GOOGLESEARCH_HOME` (Pfad, wird resolved); Default: das
	 * Installationsverzeichnis des Pakets.
	 */
	packageRoot: string;
	/**
	 * Persistentes Chrome-Profil (Cookies, NID, Consent).
	 * Env `GOOGLESEARCH_PROFILE` (Pfad, wird resolved); Default:
	 * `<packageRoot>/.profile`.
	 */
	profileDir: string;
	/**
	 * SERP-Snapshots + Response-Cache (LRU 100). Kein Env-Override.
	 * Ableitung: `<packageRoot>/.cache/google`.
	 */
	cacheDir: string;
	/**
	 * Diagnose-Artefakte (Screenshot, URL, HTML bei Suchfehlern).
	 * Kein Env-Override. Ableitung: `<packageRoot>/test-artifacts`.
	 */
	artifactDir: string;
	/**
	 * Port des CDP-Brokers (remote-debugging-port).
	 * Env `GOOGLESEARCH_CDP_PORT`: Integer 1–65535, sonst Default
	 * {@link DEFAULT_CDP_PORT} (9333).
	 */
	cdpPort: number;
	/**
	 * Chrome headless starten? Opt-out-Semantik: Env
	 * `GOOGLESEARCH_HEADLESS` = "0"/"false" (case-insensitiv) → false,
	 * sonst true (Default, inkl. unset/Müll).
	 */
	headless: boolean;
}

/**
 * Env-Wert lesen: trimmen; fehlend UND leer (nach Trim) wie „unset"
 * behandeln → undefined.
 */
function readEnv(env: NodeJS.ProcessEnv, name: string): string | undefined {
	const raw = env[name];
	if (raw === undefined) return undefined;
	const trimmed = raw.trim();
	return trimmed === "" ? undefined : trimmed;
}

/** Port parsen: Integer 1–65535, sonst Default (stiller Fallback, s. Kopf). */
export function parseCdpPort(raw: string | undefined): number {
	if (raw === undefined) return DEFAULT_CDP_PORT;
	const port = Number(raw);
	return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : DEFAULT_CDP_PORT;
}

/** Headless parsen: "0"/"false" (case-insensitiv) → false, sonst true. */
export function parseHeadless(raw: string | undefined): boolean {
	return !["0", "false"].includes((raw ?? "1").toLowerCase());
}

/**
 * Config aus einem Env-Objekt parsen (reine Funktion, für Tests direkt
 * aufrufbar – kein process.env, kein Modul-Reload nötig).
 */
export function parseConfig(env: NodeJS.ProcessEnv): GoogleSearchConfig {
	const home = readEnv(env, "GOOGLESEARCH_HOME");
	const packageRoot = home ? path.resolve(home) : path.resolve(import.meta.dirname, "..");
	const profile = readEnv(env, "GOOGLESEARCH_PROFILE");
	return {
		packageRoot,
		profileDir: profile ? path.resolve(profile) : path.join(packageRoot, ".profile"),
		cacheDir: path.join(packageRoot, ".cache", "google"),
		artifactDir: path.join(packageRoot, "test-artifacts"),
		cdpPort: parseCdpPort(readEnv(env, "GOOGLESEARCH_CDP_PORT")),
		headless: parseHeadless(readEnv(env, "GOOGLESEARCH_HEADLESS")),
	};
}

/**
 * Die Laufzeit-Config: einmalig beim Modul-Load aus process.env geparst
 * und gefroren (das Objekt ist FLACH – alle Werte sind primitive Strings/
 * Numbers –, daher genügt Object.freeze() als Deep-Freeze).
 */
export const config: GoogleSearchConfig = Object.freeze(parseConfig(process.env));