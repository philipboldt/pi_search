import * as path from "node:path";
import * as fs from "node:fs/promises";
import type { SearchResponse } from "./types.js";

/**
 * Persistenz für SERP-Snapshots: nach jeder Suche werden das rohe
 * Ergebnis-Seiten-HTML und die geparste Response lokal abgelegt
 * (.cache/google/<query-slug>/<zeitstempel>.html / .json).
 *
 * Zweck:
 *  - Parser/DOM-Analyse OFFLINE gegen echte Google-Seiten (kein zweiter
 *    Google-Besuch nötig)
 *  - optionaler Cache: frische Response für gleiche Query direkt ausliefern
 *
 * Layout:
 *  .cache/google/
 *    playwright-browser-automation/
 *      2026-12-13T06-08-45.html
 *      2026-12-13T06-08-45.json
 */

const CACHE_DIR = path.resolve(process.cwd(), ".cache", "google");
/** Pro Query-Slug werden nur die letzten N Snapshots behalten. */
const MAX_SNAPSHOTS_PER_QUERY = 5;

/** Query → Dateisystem-Slug. */
function slugify(query: string): string {
	return (
		query
			.toLowerCase()
			.normalize("NFD")
			.replace(/[\u0300-\u036f]/g, "")
			.replace(/[^a-z0-9]+/g, "-")
			.replace(/^-+|-+$/g, "")
			.slice(0, 60) || "query"
	);
}

function dirFor(query: string): string {
	return path.join(CACHE_DIR, slugify(query));
}

/** Alle Snapshot-Basisnamen (ohne Endung), sortiert (älteste zuerst). */
async function listStamps(dir: string): Promise<string[]> {
	try {
		const files = await fs.readdir(dir);
		const stamps = new Set<string>();
		for (const f of files) {
			const m = f.match(/^(.+)\.(html|json)$/);
			if (m) stamps.add(m[1]);
		}
		return [...stamps].sort();
	} catch {
		return [];
	}
}

/**
 * Snapshot einer erfolgreichen Suche speichern: rohes HTML + Response-JSON.
 * Ein Fehler beim Schreiben darf die Suche nie kippen – wir schlucken ihn.
 */
export async function saveSnapshot(
	query: string,
	html: string,
	response?: SearchResponse,
): Promise<{ htmlPath: string; jsonPath: string } | null> {
	try {
		const dir = dirFor(query);
		await fs.mkdir(dir, { recursive: true });
		const stamp = new Date().toISOString().replace(/[:.]/g, "-");
		const htmlPath = path.join(dir, `${stamp}.html`);
		const jsonPath = path.join(dir, `${stamp}.json`);
		await fs.writeFile(htmlPath, html, "utf8");
		if (response) {
			await fs.writeFile(jsonPath, JSON.stringify(response, null, 2), "utf8");
		}
		// Alte Snapshots aufräumen (nur die letzten N behalten).
		const stamps = await listStamps(dir);
		for (const old of stamps.slice(0, Math.max(0, stamps.length - MAX_SNAPSHOTS_PER_QUERY))) {
			await fs.rm(path.join(dir, `${old}.html`), { force: true });
			await fs.rm(path.join(dir, `${old}.json`), { force: true });
		}
		return { htmlPath, jsonPath };
	} catch {
		return null; // Snapshot darf nie die Suche kippen
	}
}

/** Pfad zum neuesten gespeicherten HTML-Snapshot (Query-spezifisch oder global). */
export async function latestSnapshotHtml(query?: string): Promise<string | null> {
	try {
		if (query) {
			const dir = dirFor(query);
			const stamps = await listStamps(dir);
			if (stamps.length) return path.join(dir, `${stamps[stamps.length - 1]}.html`);
		}
		// Global: neuester Snapshot über alle Slugs hinweg.
		const slugs = await fs.readdir(CACHE_DIR);
		let best: { p: string; stamp: string } | null = null;
		for (const slug of slugs) {
			const stamps = await listStamps(path.join(CACHE_DIR, slug));
			const last = stamps[stamps.length - 1];
			if (last && (!best || last > best.stamp)) {
				best = { p: path.join(CACHE_DIR, slug, `${last}.html`), stamp: last };
			}
		}
		return best?.p ?? null;
	} catch {
		return null;
	}
}

/**
 * Cached SearchResponse für eine Query laden, wenn nicht älter als maxAgeMs.
 * maxAgeMs = 0 oder fehlt → kein Cache-Lesezugriff (nur Speichern).
 */
export async function loadCachedResponse(
	query: string,
	maxAgeMs: number,
): Promise<SearchResponse | null> {
	if (maxAgeMs <= 0) return null;
	try {
		const dir = dirFor(query);
		const stamps = await listStamps(dir);
		for (let i = stamps.length - 1; i >= 0; i--) {
			const raw = await fs.readFile(path.join(dir, `${stamps[i]}.json`), "utf8");
			const response = JSON.parse(raw) as SearchResponse;
			const age = Date.now() - Date.parse(response.searchedAt);
			if (Number.isFinite(age) && age >= 0 && age <= maxAgeMs) {
				return response;
			}
			return null; // Neuester ist zu alt → nichts Älteres mehr frischer.
		}
		return null;
	} catch {
		return null;
	}
}