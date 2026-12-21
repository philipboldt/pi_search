import * as path from "node:path";

/**
 * Typed, validated configuration (step R2).
 *
 * Bundles ALL `process.env` access from src/ (GOOGLESEARCH_*):
 *  - GOOGLESEARCH_HOME       → packageRoot
 *  - GOOGLESEARCH_PROFILE    → profileDir
 *  - GOOGLESEARCH_CDP_PORT   → cdpPort
 *  - GOOGLESEARCH_HEADLESS   → headless
 *
 * Parsing rules:
 *  - Values are trimmed; empty strings (after trim) count like „unset".
 *  - Port: integer 1–65535, otherwise default 9333. Validity is validated
 *    SILENTLY (no searchLog warning: config.ts loads at module load, and
 *    log.ts → paths.ts → config.ts would be an import cycle; a
 *    mistyped visible port does not suffice for a hard error).
 *  - Headless is OPT-OUT as before: "0"/"false" (case-insensitive) →
 *    false, otherwise (incl. unset/junk) → true.
 *
 * Testability: `parseConfig(env)` is a pure function – tests feed
 * it directly with an env object. The exported `config` is additionally
 * reloaded via cache-buster dynamic import (`../src/config.js?t=…`)
 * (see test/config.test.ts).
 */

/** Default port of the CDP broker, if GOOGLESEARCH_CDP_PORT is missing/invalid. */
export const DEFAULT_CDP_PORT = 9333;

/** All values configurable at runtime + their path derivations. */
interface GoogleSearchConfig {
	/**
	 * Package root (directory above src/), anchor for all defaults.
	 * Env `GOOGLESEARCH_HOME` (path, gets resolved); default: the
	 * package's installation directory.
	 */
	packageRoot: string;
	/**
	 * Persistent Chrome profile (cookies, NID, consent).
	 * Env `GOOGLESEARCH_PROFILE` (path, gets resolved); default:
	 * `<packageRoot>/.profile`.
	 */
	profileDir: string;
	/**
	 * SERP snapshots + response cache (LRU 100). No env override.
	 * Derivation: `<packageRoot>/.cache/google`.
	 */
	cacheDir: string;
	/**
	 * Diagnostic artifacts (screenshot, URL, HTML on search failures).
	 * No env override. Derivation: `<packageRoot>/test-artifacts`.
	 */
	artifactDir: string;
	/**
	 * Port of the CDP broker (remote-debugging-port).
	 * Env `GOOGLESEARCH_CDP_PORT`: integer 1–65535, otherwise default
	 * {@link DEFAULT_CDP_PORT} (9333).
	 */
	cdpPort: number;
	/**
	 * Start Chrome headless? Opt-out semantics: env
	 * `GOOGLESEARCH_HEADLESS` = "0"/"false" (case-insensitive) → false,
	 * otherwise true (default, incl. unset/junk).
	 */
	headless: boolean;
}

/**
 * Read env value: trim; missing AND empty (after trim) treated like
 * „unset" → undefined.
 */
function readEnv(env: NodeJS.ProcessEnv, name: string): string | undefined {
	const raw = env[name];
	if (raw === undefined) return undefined;
	const trimmed = raw.trim();
	return trimmed === "" ? undefined : trimmed;
}

/** Parse port: integer 1–65535, otherwise default (silent fallback, see header). */
export function parseCdpPort(raw: string | undefined): number {
	if (raw === undefined) return DEFAULT_CDP_PORT;
	const port = Number(raw);
	return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : DEFAULT_CDP_PORT;
}

/** Parse headless: "0"/"false" (case-insensitive) → false, otherwise true. */
export function parseHeadless(raw: string | undefined): boolean {
	return !["0", "false"].includes((raw ?? "1").toLowerCase());
}

/**
 * Parse config from an env object (pure function, directly callable
 * for tests – no process.env, no module reload needed).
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
 * The runtime config: parsed once from process.env at module load
 * and frozen (the object is FLAT – all values are primitive strings/
 * numbers – hence Object.freeze() suffices as a deep freeze).
 */
export const config: GoogleSearchConfig = Object.freeze(parseConfig(process.env));