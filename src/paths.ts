import { config } from "./config.js";

/**
 * Zentrale Pfad-Anker für Profil, Cache und Diagnose-Artefakte.
 *
 * Die Werte werden in src/config.ts aus process.env berechnet
 * (GOOGLESEARCH_HOME / GOOGLESEARCH_PROFILE) und hier nur noch
 * re-exportiert, damit bestehende Importe (`./paths.js`) nicht
 * brechen (Schritt R2).
 *
 * Wichtig für die globale Installation: Die Extension kann aus
 * ~/.pi/agent/extensions/ laufen, während process.cwd() ein beliebiges
 * Projekt ist. Ohne Ankering würde jedes Projekt ein eigenes
 * Chrome-Profil (.profile) und einen eigenen Cache bekommen.
 * Verankert wird daher am Paket itself (Verzeichnis über src/).
 */

/** Paket-Root (Env `GOOGLESEARCH_HOME` wins.; Default: Verzeichnis über src/). */
export const PACKAGE_ROOT = config.packageRoot;

/** Persistentes Chrome-Profil (Cookies, NID, Consent). Env `GOOGLESEARCH_PROFILE`. */
export const PROFILE_DIR = config.profileDir;

/** SERP-Snapshots + Response-Cache (LRU 100). */
export const CACHE_DIR = config.cacheDir;

/** Diagnose-Artefakte (Screenshot, URL, HTML bei Suchfehlern). */
export const ARTIFACT_DIR = config.artifactDir;