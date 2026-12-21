import * as path from "node:path";
import * as fs from "node:fs/promises";
import { classifyStatus, smoothStatus, smoothEngines, unresolvedGotoNote } from "./status.js";
import type { PhaseTracker } from "./phases.js";
import type { SearchResponse } from "./types.js";
import { CACHE_DIR } from "./paths.js";

/**
  * Persistence + cache for SERP snapshots:
  *  - after every search, raw result HTML and parsed response are stored
  *    locally (.cache/google/<query-slug>/<timestamp>.html / .json)
  *  - cache LRU: the last MAX_CACHED_QUERIES (= 100) queries are kept;
  *    identical queries run without a Google visit within the TTL.
 *
  * Snapshot schema (additive, D2): the response JSON is 1:1 the
  * SearchResponse — since step D2 (plan-ddg-parallel.md) it can contain
  * the optional `engines` section (EngineSearchSection per engine).
  * Old snapshots without engines keep loading (field missing → consumer
  * as before); upgradeSnapshot() upgrades only the TOP-LEVEL results
  * (DDG URLs are already plaintext → NO goto upgrade for the engines
  * section).
  * Purpose:
  *  - parser/DOM analysis OFFLINE against real Google pages (no second
  *    Google visit needed)
  *  - cache: identical queries within the TTL run without Google
 *
  * Layout:
  *  .cache/google/
  *    playwright-browser-automation/
  *      2026-12-13T06-08-45.html
  *      2026-12-13T06-08-45.json
 */

/** Per query slug only the last N snapshots are kept. */
const MAX_SNAPSHOTS_PER_QUERY = 5;
/** Maximum number of cached queries (LRU): oldest slugs are dropped. */
const MAX_CACHED_QUERIES = 100;
/** Default cache age: 24 hours. */
export const DEFAULT_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

/** Query → filesystem slug. */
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

/** All snapshot basenames (without extension), sorted (oldest first). */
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

/** LRU touch: set directory mtime to now (for the 100 limit). */
async function touchDir(dir: string): Promise<void> {
	try {
		const now = new Date();
		await fs.utimes(dir, now, now);
	} catch {
			/* Touch must never flip */
	}
}

/** Directory entries (slugs) only below the cache directory. */
async function listSlugDirs(): Promise<string[]> {
	try {
		const entries = await fs.readdir(CACHE_DIR, { withFileTypes: true });
		return entries.filter((e) => e.isDirectory()).map((e) => e.name);
	} catch {
		return [];
	}
}

/**
  * LRU cleanup: at most MAX_CACHED_QUERIES query slugs remain.
  * Dropped by mtime (refreshed on save and on cache hit
  * via touchDir).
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
	withTimes.sort((a, b) => a.mtime - b.mtime); // oldest first
	for (const { slug } of withTimes.slice(0, withTimes.length - MAX_CACHED_QUERIES)) {
		await fs.rm(path.join(CACHE_DIR, slug), { recursive: true, force: true });
	}
}

/**
  * Save the snapshot of a successful search: raw HTML + response JSON.
  * A write error must never flip the search — we swallow it.
  * The JSON is the SearchResponse 1:1 (incl. optional `engines` section,
  * D2 — old schema without engines stays readable).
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
			// Clean up old snapshots (keep only the last N).
		const stamps = await listStamps(dir);
		for (const old of stamps.slice(0, Math.max(0, stamps.length - MAX_SNAPSHOTS_PER_QUERY))) {
			await fs.rm(path.join(dir, `${old}.html`), { force: true });
			await fs.rm(path.join(dir, `${old}.json`), { force: true });
		}
			// LRU limit: keep at most 100 queries in the cache.
		await touchDir(dir);
		await trimCacheToLimit();
		return { htmlPath, jsonPath };
	} catch {
		return null; // Snapshot must never flip the search
	}
}

/** Path to the newest stored HTML snapshot (query-specific or global). */
export async function latestSnapshotHtml(query?: string): Promise<string | null> {
	try {
		if (query) {
			const dir = dirFor(query);
			const stamps = await listStamps(dir);
			if (stamps.length) return path.join(dir, `${stamps[stamps.length - 1]}.html`);
		}
			// Global: newest snapshot across all slugs.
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
  * Load a cached SearchResponse for a query if not older than maxAgeMs.
  * maxAgeMs = 0 or missing → no cache read (only save).
  * On a hit the slug is pushed to the front via touchDirLRU.
 */
export async function loadCachedResponse(
	query: string,
	maxAgeMs: number,
): Promise<SearchResponse | null> {
	if (maxAgeMs <= 0) return null;
	try {
			// Newest stamp first; if it is too old, nothing older is fresher.
		const jsonPath = await latestResponseJson(query);
		if (!jsonPath) return null;
		const dir = path.dirname(jsonPath);
		const raw = await fs.readFile(jsonPath, "utf8");
		const response = JSON.parse(raw) as SearchResponse;
		const age = Date.now() - Date.parse(response.searchedAt);
		if (Number.isFinite(age) && age >= 0 && age <= maxAgeMs) {
			void touchDir(dir); // LRU touch on cache hit
			return response;
		}
		return null;
	} catch {
		return null;
	}
}

/**
  * Cache-hit answer path (S2/V2, extracted from googleSearch() —
  * pure code move): the entire answer block on a cache hit
  * — slice to numResults, smoothing + tracker single-shot "cache".
  * Location rationale: the cache side owns the cache answer path;
  * persist → status is the existing import direction (no cycle;
  * status.ts imports only types, PhaseTracker only as type).
 *
  * Cache hit (L1): own wall time + single phase "cache".
  * Cache-hit honesty (Q2): the snapshot carries the status from
  * search time — a later deferred upgrade (upgradeSnapshot) can only
  * have smoothed it TOWARDS „degraded". Pure deferred notes are
  * info notes (Q2 status semantics): level "ok" stays "ok"; a
  * "degraded" without a real partial-failure note is smoothed. NO
  * reload on the hotpath. The same applies to the engines sections
  * (upgradeSnapshot smooths only the top-level status) — smooth the
  * section status along, otherwise engines.google might still show
  * "degraded" on deferred-only.
  * exactOptionalPropertyTypes: write status/engines only if the
  * snapshot carries any at all (old snapshots: field missing →
  * consumer treats it as before, no smoothing needed).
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
  * Find the newest response JSON for a query (path, not content).
  * null if no snapshot exists. loadCachedResponse uses the same
  * schema (dirFor + listStamps, newest stamp first).
 *
  * Exported (S7) so runners like tools/validate-bundesliga.ts can
  * resolve the snapshot path of a search by query slug in the cache
  * directory — without the path having to be passed through
  * SearchResponse/Response (post-deferred analysis after waitForDeferredResolutions).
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
  * Status notes that concern (un-/resolved) /goto tokens.
  * Filter for the upgradeSnapshot() note corrections (coarse subset
  * check: matches both the deferred info notes and the
  * unresolved notes — BOTH are sieved out after the upgrade and
  * possibly rewritten). Related, but deliberately LOCAL: this is a
  * different pattern than the SSOT GOTO_DEFERRED_NOTE_RE in status.ts
  * (that one matches ONLY the exact deferred note; see there).
 */
const GOTO_NOTE_RE = /\/goto|deferred/i;

// Q2 status semantics (notes → level, deferred-only stays "ok") lives
// since S1 in src/status.ts (SSOT, classifyStatus) — here only the
// call in the upgradeSnapshot() smoothing path remains.

/**
  * Retrofit the cached snapshot after the /goto resolution (deferred upgrade):
  *  - if a result has a `gotoHref` that occurs in `resolutions` (href → target URL)
  *    → set `url` to the target URL, `resolvedVia = "goto"`
  *  - correct status notes: remove /goto notes ("N /goto-URL(s) nicht
  *    auflösbar" / "deferred") or rewrite them with the remaining
  *    unresolved count; `status.level` back from "degraded"
  *    to "ok" when no notes are left
  *  - Q2 cache-hit honesty (finding): was the level "degraded" and
  *    do SURVIVING notes carry exclusively pure deferred info
  *    notes, the level is smoothed to "ok" as well (deferred-
  *    only = info, no real partial-failure note) — notes stay,
  *    only the level changes. NO reload on the hotpath.
  *  - write back with 2-space JSON (like saveSnapshot)
 *
  * Must never flip: read-parse/write errors are swallowed (null).
 *
  * @param jsonPath    path to the snapshot response JSON
  * @param resolutions href → resolved target URL (map or record)
  * @param options     `touch`: LRU touch of the slug directory (default true)
  * @returns number of upgraded results (null on read error)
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

			// 1) Upgrade results: gotoHref → target URL + resolvedVia "goto".
		let upgraded = 0;
		for (const r of response.results) {
			const target = r.gotoHref ? map.get(r.gotoHref) : undefined;
			if (target) {
				r.url = target;
				r.resolvedVia = "goto";
				upgraded++;
			}
		}

			// 2) Correct status notes.
		const status = response.status;
		if (status && Array.isArray(status.notes)) {
			const hadGotoNotes = status.notes.some((n) => GOTO_NOTE_RE.test(n));
			if (hadGotoNotes) {
							// Remaining unresolvable /goto hrefs: gotoHref set, but
							// not in the resolution map.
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
					// "degraded" back to "ok" when no notes are left;
					// Q2: additionally when only pure deferred info notes remain
					// (SSOT: status.ts classifyStatus).
			status.level = classifyStatus(status.notes);
		}

			// 3) Write back (2-space JSON like saveSnapshot).
		await fs.writeFile(jsonPath, JSON.stringify(response, null, 2), "utf8");
		if (options.touch !== false) void touchDir(path.dirname(jsonPath));
		return { upgraded };
	} catch {
		return null; // Upgrade must never flip
	}
}

/**
  * Reset the cache completely: deletes .cache/google entirely.
  * Returns the number of removed query slugs.
 */
export async function clearCache(): Promise<number> {
	const slugs = await listSlugDirs();
	await fs.rm(CACHE_DIR, { recursive: true, force: true });
	return slugs.length;
}

/** Stats for the cache: all slugs with last access and snapshot count. */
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
			// Determine the newest response JSON (age against now).
		let maxAgeMs: number | null = null;
		for (let i = stamps.length - 1; i >= 0; i--) {
			try {
				const raw = await fs.readFile(path.join(dir, `${stamps[i]}.json`), "utf8");
				const ts = Date.parse((JSON.parse(raw) as SearchResponse).searchedAt);
				if (Number.isFinite(ts)) maxAgeMs = Date.now() - ts;
			} catch {
							/* ignore broken JSON */
			}
			if (maxAgeMs !== null) break;
		}
		out.push({ slug, lastUsed: new Date(st.mtimeMs).toISOString(), snapshots: stamps.length, maxAgeMs });
	}
	out.sort((a, b) => (a.lastUsed < b.lastUsed ? 1 : -1));
	return out;
}