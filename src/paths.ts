import { config } from "./config.js";

/**
 * Central path anchors for profile, cache and diagnostics artifacts.
 *
 * The values are computed in src/config.ts from process.env
 * (GOOGLESEARCH_HOME / GOOGLESEARCH_PROFILE) and only re-exported here
 * so existing imports (`./paths.js`) don't break (step R2).
 *
 * Important for the global installation: the extension can run from
 * ~/.pi/agent/extensions/ while process.cwd() is any arbitrary
 * project. Without anchoring, every project would get its own
 * Chrome profile (.profile) and its own cache. Anchoring is therefore
 * at the package itself (the directory above src/).
 */

/** Package root (env `GOOGLESEARCH_HOME` wins.; default: directory above src/). */
export const PACKAGE_ROOT = config.packageRoot;

/** Persistent Chrome profile (cookies, NID, consent). Env `GOOGLESEARCH_PROFILE`. */
export const PROFILE_DIR = config.profileDir;

/** SERP snapshots + response cache (LRU 100). */
export const CACHE_DIR = config.cacheDir;

/** Diagnostics artifacts (screenshot, URL, HTML on search failures). */
export const ARTIFACT_DIR = config.artifactDir;