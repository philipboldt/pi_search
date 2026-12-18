import * as path from "node:path";
import * as fs from "node:fs/promises";
import { classifyStatus, smoothStatus, smoothEngines, unresolvedGotoNote } from "./status.js";
import type { PhaseTracker } from "./phases.js";
import type { SearchResponse } from "./types.js";
import { CACHE_DIR } from "./paths.js";

/**
 * Persistenz + Cache für SERP-Snapshots:
 *  - nach jeder Suche werden rohes Ergebnis-HTML und geparste Response lokal
 *    abgelegt (.cache/google/<query-slug>/<zeitstempel>.html / .json)
 *  - Cache-LRU: die letzten MAX_CACHED_QUERIES (= 100) Queries bleiben
 *    erhalten; identische Queries laufen innerhalb der TTL ohne Google-Besuch.
 *
 * Snapshot-Schema (additiv, D2): Das Response-JSON ist 1:1 die
 * SearchResponse — seit Schritt D2 (plan-ddg-parallel.md) kann es die
 * optionale `engines`-Sektion (EngineSearchSection je Engine) enthalten.
 * Alte Snapshots ohne engines laden weiter (Feld fehlt → Consumer wie
 * bisher); upgradeSnapshot() rüstet nur die TOP-LEVEL-Results auf (DDG-
 * URLs sind schon Klartext → KEIN goto-Upgrade für die engines-Sektion).
 *
 * Zweck:
 *  - Parser/DOM-Analyse OFFLINE gegen echte Google-Seiten (kein zweiter
 *    Google-Besuch nötig)
 *  - Cache: identische Queries innerhalb der TTL laufen ohne Google
 *
 * Layout:
 *  .cache/google/
 *    playwright-browser-automation/
 *      2026-12-13T06-08-45.html
 *      2026-12-13T06-08-45.json
 */

/** Pro Query-Slug werden nur die letzten N Snapshots behalten. */
const MAX_SNAPSHOTS_PER_QUERY = 5;
/** Maximale Anzahl gecachter Queries (LRU): älteste Slugs werden verworfen. */
const MAX_CACHED_QUERIES = 100;
/** Standard-Cache-Alter: 24 Stunden. */
export const DEFAULT_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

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
			const stamp = f.match(/^(.+)\.(html|json)$/)?.[1];
			if (stamp !== undefined) stamps.add(stamp);
		}
		return [...stamps].sort();
	} catch {
		return [];
	}
}

/** LRU-Touch: Verzeichnis-Mitzeit auf jetzt setzen (für die 100er-Grenze). */
async function touchDir(dir: string): Promise<void> {
	try {
		const now = new Date();
		await fs.utimes(dir, now, now);
	} catch {
		/* Touch darf nie kippen */
	}
}

/** Nur Verzeichnis-Einträge (Slugs) unterhalb des Cache-Verzeichnisses. */
async function listSlugDirs(): Promise<string[]> {
	try {
		const entries = await fs.readdir(CACHE_DIR, { withFileTypes: true });
		return entries.filter((e) => e.isDirectory()).map((e) => e.name);
	} catch {
		return [];
	}
}

/**
 * LRU-Aufräumen: Es bleiben maximal MAX_CACHED_QUERIES Query-Slugs.
 * Verworfen wird nach Mitzeit (wird beim Speichern und beim Cache-Treffer
 * per touchDir aufaktualisiert).
 */
async function trimCacheToLimit(): Promise<void> {
	const slugs = await listSlugDirs();
	if (slugs.length <= MAX_CACHED_QUERIES) return;
	const withTimes = await Promise.all(
		slugs.map(async (slug) => {
			const st = await fs.stat(path.join(CACHE_DIR, slug));
			return { slug, mtime: st.mtimeMs };
		}),
	);
	withTimes.sort((a, b) => a.mtime - b.mtime); // älteste zuerst
	for (const { slug } of withTimes.slice(0, withTimes.length - MAX_CACHED_QUERIES)) {
		await fs.rm(path.join(CACHE_DIR, slug), { recursive: true, force: true });
	}
}

/**
 * Snapshot einer erfolgreichen Suche speichern: rohes HTML + Response-JSON.
 * Ein Fehler beim Schreiben darf die Suche nie kippen – wir schlucken ihn.
 * Das JSON ist die SearchResponse 1:1 (inkl. optionaler `engines`-Sektion,
 * D2 — altes Schema ohne engines bleibt lesbar).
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
		// LRU-Grenze: maximal 100 Queries im Cache behalten.
		await touchDir(dir);
		await trimCacheToLimit();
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
 * Bei einem Treffer wird der Slug per touchDirLRU nach vorne geschoben.
 */
export async function loadCachedResponse(
	query: string,
	maxAgeMs: number,
): Promise<SearchResponse | null> {
	if (maxAgeMs <= 0) return null;
	try {
		// Neuester Stamp zuerst; ist er zu alt, ist nichts Älteres frischer.
		const jsonPath = await latestResponseJson(query);
		if (!jsonPath) return null;
		const dir = path.dirname(jsonPath);
		const raw = await fs.readFile(jsonPath, "utf8");
		const response = JSON.parse(raw) as SearchResponse;
		const age = Date.now() - Date.parse(response.searchedAt);
		if (Number.isFinite(age) && age >= 0 && age <= maxAgeMs) {
			void touchDir(dir); // LRU-Touch bei Cache-Treffer
			return response;
		}
		return null;
	} catch {
		return null;
	}
}

/**
 * Cache-Hit-Antwortpfad (S2/V2, aus googleSearch() herausgezogen —
 * reine Code-Verschiebung): der gesamte Antwort-Block bei Cache-Treffer
 * — Slice auf numResults, Glättung + Tracker-SingleShot "cache".
 * Ort-Begründung: die Cache-Seite besitzt den Cache-Antwort-Pfad;
 * persist → status ist die bestehende Import-Richtung (kein Zyklus;
 * status.ts importiert nur types, PhaseTracker nur als Typ).
 *
 * Cache-Treffer (L1): eigene Wall-Time + Einzel-Phase "cache".
 * Cache-Hit-Honesty (Q2): der Snapshot trägt den Status vom
 * Suchzeitpunkt — ein späteres Deferred-Upgrade (upgradeSnapshot) kann
 * ihn nur GEGEN „degraded" geglättet haben. Reine deferred-Notes sind
 * Info-Notes (Q2-Status-Semantik): level "ok" bleibt "ok"; ein
 * "degraded" ohne echte Teilausfall-Note wird geglättet. KEIN
 * Nachladen im Hotpath. Dasselbe gilt für die engines-Sektionen
 * (upgradeSnapshot glättet nur den Top-Level-Status) — Sektions-
 * Status mitglätten, sonst steht in engines.google womöglich
 * "degraded" bei deferred-only.
 * exactOptionalPropertyTypes: status/engines nur mitschreiben, wenn
 * der Snapshot überhaupt welches trägt (alte Snapshots: Feld fehlt →
 * Consumer behandelt es wie bisher, kein Glätten nötig).
 */
export function cacheHitResponse(
	cached: SearchResponse,
	numResults: number,
	wallMs: number,
	tracker: PhaseTracker,
): SearchResponse {
	tracker.end("cache");
	const smoothedStatus = smoothStatus(cached.status);
	const smoothedEngines = smoothEngines(cached.engines);
	return {
		...cached,
		results: cached.results.slice(0, numResults),
		...(smoothedStatus !== undefined ? { status: smoothedStatus } : {}),
		...(smoothedEngines !== undefined ? { engines: smoothedEngines } : {}),
		wallTimeMs: wallMs,
		phaseTimings: tracker.timings,
	};
}

/**
 * Neuestes Response-JSON für eine Query finden (Pfad, nicht Inhalt).
 * null, wenn kein Snapshot existiert. loadCachedResponse nutzt dasselbe
 * Schema (dirFor + listStamps, jüngster Stamp zuerst).
 *
 * Exportiert (S7), damit Runner wie tools/validate-bundesliga.ts den
 * Snapshot-Pfad einer Suche per Query-Slug im Cache-Verzeichnis auflösen
 * können — ohne dass der Pfad durch SearchResponse/Response durchgereicht
 * werden müsste (post-deferred-Analyse nach waitForDeferredResolutions).
 */
export async function latestResponseJson(query: string): Promise<string | null> {
	try {
		const dir = dirFor(query);
		const stamps = await listStamps(dir);
		for (let i = stamps.length - 1; i >= 0; i--) {
			const p = path.join(dir, `${stamps[i]}.json`);
			if (await fs
				.stat(p)
				.then(
					() => true,
					() => false,
				))
				{
				return p;
			}
		}
		return null;
	} catch {
		return null;
	}
}

/**
 * Status-Notes, die von (nicht/aufgelöst-en) /goto-Tokens handeln.
 * Filter für den upgradeSnapshot()-Note-Korrekturen (grobe Teilmengen-
 * Prüfung: matcht sowohl die deferred-Info-Notes als auch die
 * unresolved-Notes — BEIDE werden nach dem Upgrade rausgesiebt und
 * ggf. neu geschrieben). Verwandt, aber bewusst LOKAL: das ist ein
 * anderes Muster als das SSOT-GOTO_DEFERRED_NOTE_RE in status.ts
 * (das matcht NUR die exakte deferred-Note; see dort).
 */
const GOTO_NOTE_RE = /\/goto|deferred/i;

// Q2-Status-Semantik (Notes → Level, deferred-only bleibt "ok") lebt
// seit S1 in src/status.ts (SSOT, classifyStatus) — hier nur noch der
// Aufruf im upgradeSnapshot()-Glättungs-Pfad.

/**
 * Cacheden Snapshot nach der /goto-Auflösung nachrüsten (Deferred-Upgrade):
 *  - hat ein Result ein `gotoHref`, das in `resolutions` (href → Ziel-URL)
 *    vorkommt → `url` auf die Ziel-URL setzen, `resolvedVia = "goto"`
 *  - Status-Notes korrigieren: /goto-Notes ("N /goto-URL(s) nicht
 *    auflösbar" / "deferred") entfernen bzw. mit der restlichen
 *    Unresolved-Anzahl neu schreiben; `status.level` von "degraded"
 *    zurück auf "ok", wenn keine Notes mehr übrig sind
 *  - Q2-Cache-Hit-Honesty (Befund): war der Level "degraded" und
 *    tragen ÜBERLEBENDE Notes ausschließlich reine Deferred-Info-
 *    Notes, wird der Level ebenfalls auf "ok" geglättet (deferred-
 *    only = Info, keine echte Teilausfall-Note) — Notes bleiben
 *    erhalten, nur der Level ändert sich. KEIN Nachladen im Hotpath.
 *  - mit 2-Space-JSON zurückschreiben (wie saveSnapshot)
 *
 * Darf nie kippen: Leseparse-/Schreibfehler werden geschluckt (null).
 *
 * @param jsonPath    Pfad zum Snapshot-Response-JSON
 * @param resolutions href → aufgelöste Ziel-URL (Map oder Record)
 * @param options     `touch`: LRU-Touch des Slug-Verzeichnisses (Standard true)
 * @returns Anzahl upgegradeter Results (null bei Lesefehler)
 */
export async function upgradeSnapshot(
	jsonPath: string,
	resolutions: Map<string, string> | Record<string, string>,
	options: { touch?: boolean } = {},
): Promise<{ upgraded: number } | null> {
	try {
		const map =
			resolutions instanceof Map
				? resolutions
				: new Map(Object.entries(resolutions));
		const raw = await fs.readFile(jsonPath, "utf8");
		const response = JSON.parse(raw) as SearchResponse;

		// 1) Results aufrüsten: gotoHref → Ziel-URL + resolvedVia "goto".
		let upgraded = 0;
		for (const r of response.results) {
			const target = r.gotoHref ? map.get(r.gotoHref) : undefined;
			if (target) {
				r.url = target;
				r.resolvedVia = "goto";
				upgraded++;
			}
		}

		// 2) Status-Notes korrigieren.
		const status = response.status;
		if (status && Array.isArray(status.notes)) {
			const hadGotoNotes = status.notes.some((n) => GOTO_NOTE_RE.test(n));
			if (hadGotoNotes) {
				// Restlich unverlösbare /goto-Hrefs: gotoHref gesetzt, aber
				// nicht in der Auflösungs-Map.
				const unresolved = response.results.filter(
					(r) => r.gotoHref && !map.has(r.gotoHref),
				).length;
				status.notes = status.notes.filter((n) => !GOTO_NOTE_RE.test(n));
				if (unresolved > 0) {
					status.notes.unshift(
						unresolvedGotoNote(unresolved),
					);
				}
			}
			// "degraded" zurück auf "ok", wenn keine Notes mehr übrig sind;
			// Q2: zusätzlich, wenn nur reine Deferred-Info-Notes übrig sind
			// (SSOT: status.ts classifyStatus).
			status.level = classifyStatus(status.notes);
		}

		// 3) Zurückschreiben (2-Space-JSON wie saveSnapshot).
		await fs.writeFile(jsonPath, JSON.stringify(response, null, 2), "utf8");
		if (options.touch !== false) void touchDir(path.dirname(jsonPath));
		return { upgraded };
	} catch {
		return null; // Upgrade darf nie kippen
	}
}

/**
 * Cache komplett zurücksetzen: löscht .cache/google vollständig.
 * Gibt die Anzahl entfernter Query-Slugs zurück.
 */
export async function clearCache(): Promise<number> {
	const slugs = await listSlugDirs();
	await fs.rm(CACHE_DIR, { recursive: true, force: true });
	return slugs.length;
}

/** Stats für den Cache: alle Slugs mit letztem Zugriff und Snapshot-Anzahl. */
export async function cacheStats(): Promise<
	{ slug: string; lastUsed: string; snapshots: number; maxAgeMs: number | null }[]
> {
	const slugs = await listSlugDirs();
	const out: {
		slug: string;
		lastUsed: string;
		snapshots: number;
		maxAgeMs: number | null;
	}[] = [];
	for (const slug of slugs) {
		const dir = path.join(CACHE_DIR, slug);
		const st = await fs.stat(dir);
		const stamps = await listStamps(dir);
		// Jüngstes Response-JSON bestimmen (Alter gegenüber jetzt).
		let maxAgeMs: number | null = null;
		for (let i = stamps.length - 1; i >= 0; i--) {
			try {
				const raw = await fs.readFile(path.join(dir, `${stamps[i]}.json`), "utf8");
				const ts = Date.parse((JSON.parse(raw) as SearchResponse).searchedAt);
				if (Number.isFinite(ts)) maxAgeMs = Date.now() - ts;
			} catch {
				/* kaputtes JSON ignorieren */
			}
			if (maxAgeMs !== null) break;
		}
		out.push({ slug, lastUsed: new Date(st.mtimeMs).toISOString(), snapshots: stamps.length, maxAgeMs });
	}
	out.sort((a, b) => (a.lastUsed < b.lastUsed ? 1 : -1));
	return out;
}