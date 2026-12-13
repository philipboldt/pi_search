import * as path from "node:path";

/**
 * Zentrale Pfad-Anker für Profil, Cache und Diagnose-Artefakte.
 *
 * Wichtig für die globale Installation: Die Extension kann aus
 * ~/.pi/agent/extensions/ laufen, während process.cwd() ein beliebiges
 * Projekt ist. Ohne Ankering würde jedes Projekt ein eigenes
 * Chrome-Profil (.profile) und einen eigenen Cache bekommen.
 *
 * Verankert wird daher am Paket itself (Verzeichnis über src/), optional
 * per GOOGLESEARCH_HOME überschreibbar.
 */
export const PACKAGE_ROOT = process.env.GOOGLESEARCH_HOME
	? path.resolve(process.env.GOOGLESEARCH_HOME)
	: path.resolve(import.meta.dirname, "..");

/** Persistentes Chrome-Profil (Cookies, NID, Consent). Override: GOOGLESEARCH_PROFILE. */
export const PROFILE_DIR = process.env.GOOGLESEARCH_PROFILE
	? path.resolve(process.env.GOOGLESEARCH_PROFILE)
	: path.join(PACKAGE_ROOT, ".profile");

/** SERP-Snapshots + Response-Cache (LRU 100). */
export const CACHE_DIR = path.join(PACKAGE_ROOT, ".cache", "google");

/** Diagnose-Artefakte (Screenshot, URL, HTML bei Suchfehlern). */
export const ARTIFACT_DIR = path.join(PACKAGE_ROOT, "test-artifacts");