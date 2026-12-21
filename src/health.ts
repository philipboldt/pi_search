import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { CACHE_DIR } from "./paths.js";
import type { EngineId } from "./types.js";

/**
 * Engine health cooldowns (R8, plan-r6-r8.md part 1.2; webaio pattern
 * pi-webaio src/search.ts L. 25–156).
 *
 * Two building blocks, deliberately browser-/playwright-free (testable with a
 * fake clock + real .cache layout, see test/health.test.ts):
 *
 *  1. EngineHealthRecord + EngineHealthStore: failure counting per
 *     provider. When consecutiveFailures reaches the threshold, the
 *     provider sets a cooldown (coolDownUntil). planProviders()
 *     (src/provider.ts) skips providers in cooldown; search.ts
 *     appends the status note „engine-health: <id> im Cooldown
 *     übersprungen" to the reference section.
 *
 *  2. Persistence: `.cache/engine-health.json` (Record<EngineId,
 *     EngineHealthRecord>), lazy-load on first access +
 *     write-through on mutation (fire-and-forget, errors
 *     swallowed — like saveSnapshot). Rationale: Pi sessions start/
 *     end often; an in-memory-only store would lose cooldowns on every
 *     restart.
 *
 * What counts as a failure (semantics, decided by the caller via
 * provider.ts outcomeFailureReason()): runner throws (CaptchaError/
 * GoogleSearchError) OR partial result with 0 results / selector drift.
 * Pure deferred notes do NOT count (Q2 semantics). Success (≥1 result,
 * no throw) sets consecutiveFailures = 0 + coolDownUntil = undefined.
 *
 * Thresholds (tuning constants, orchestrator decision 2026-12-21):
 *  - generic: FAILURE_THRESHOLD = 2 → COOLDOWN_MS = 10 min,
 *  - google:   GOOGLE_FAILURE_THRESHOLD = 6 („life-depends leniency",
 *    webaio runs 1 min there — our Google run is expensive; same
 *    10-min cooldown with a higher threshold).
 *
 * I/O style: lazy-load reads SYNCHRONOUSLY (readFileSync — the store API is
 * synchronous, an async load would complicate every query); the
 * write-through runs ASYNCHRONOUSLY fire-and-forget (writeFile +
 * .catch, like saveSnapshot). Neither may ever flip: missing/broken
 * file ⇒ empty store.
 */

/** Failure threshold for generic engines (duckduckgo, bing) → cooldown. */
export const FAILURE_THRESHOLD = 2;
/** Failure threshold google — more lenient (expensive run, walls from experience). */
export const GOOGLE_FAILURE_THRESHOLD = 6;
/** Cooldown duration after the threshold is reached (all engines). */
export const COOLDOWN_MS = 10 * 60_000;
/** Persistence file name (in the parent directory of CACHE_DIR: `.cache/`). */
const PERSIST_FILE = "engine-health.json";

/** Default persistence path: `.cache/engine-health.json`. */
function defaultPersistPath(): string {
	return path.join(path.dirname(CACHE_DIR), PERSIST_FILE);
}

/**
 * Status note for an engine that was skipped due to cooldown
 * (search.ts appends it to the reference section).
 */
export function engineHealthSkipNote(id: EngineId): string {
	return `engine-health: ${id} im Cooldown übersprungen`;
}

/** Health book of a single provider (persistence schema). */
export interface EngineHealthRecord {
	/** Total successes since recording began. */
	successes: number;
	/** Consecutive failures running (a success resets them). */
	consecutiveFailures: number;
	/** Epoch-ms until which in cooldown (undefined = available). */
	coolDownUntil?: number;
	/** Epoch-ms of the last failure (diagnostics). */
	lastFailureAt?: number;
	/** Reason of the last failure (diagnostics). */
	lastFailureReason?: string;
	/** Epoch-ms of the last success (diagnostics). */
	lastSuccessAt?: number;
	/** Wall-time of the last success in ms (diagnostics). */
	lastLatencyMs?: number;
}

/** Engine health store (state machine + persistence, see module TSDoc). */
export interface EngineHealthStore {
	/** Current record (undefined = engine never run so far). */
	get(id: EngineId): EngineHealthRecord | undefined;
	/**
	 * true = let it run. An expired cooldown is reset here
	 * (coolDownUntil = undefined) and counts as available.
	 */
	isAvailable(id: EngineId, now?: number): boolean;
	/** Success: counter to 0, cooldown cleared. */
	recordSuccess(id: EngineId, latencyMs: number): void;
	/** Failure: consecutiveFailures++; threshold reached → cooldown. */
	recordFailure(id: EngineId, reason: string): void;
	/** Tests only: empty the in-memory store + delete the persistence file. */
	reset(): void;
}

/** Threshold per engine (google is the exception). */
export function failureThreshold(id: EngineId): number {
	return id === "google" ? GOOGLE_FAILURE_THRESHOLD : FAILURE_THRESHOLD;
}

/** Validate the persistence record schema (broken parts are discarded). */
function isRecord(value: unknown): value is EngineHealthRecord {
	if (typeof value !== "object" || value === null) return false;
	const r = value as Record<string, unknown>;
	return (
		typeof r["successes"] === "number" &&
		typeof r["consecutiveFailures"] === "number"
	);
}

/**
 * Create an engine health store.
 *
 * @param opts.now         injectable clock (fake clock for tests);
 *                         default: Date.now.
 * @param opts.persistPath diverging persistence path (tests);
 *                         default: `.cache/engine-health.json`.
 */
export function createEngineHealthStore(
	opts: { now?: () => number; persistPath?: string } = {},
): EngineHealthStore {
	const now = opts.now ?? Date.now;
	const persistPath = opts.persistPath ?? defaultPersistPath();

	/** Lazy-load flag + content (null = not loaded yet). */
	let records: Map<EngineId, EngineHealthRecord> | null = null;

	/**
	 * Write queue (serialization): fire-and-forget writes would
	 * otherwise usually finish OUT OF ORDER — an older snapshot write
	 * could overwrite a newer one (file = intermediate state). The
	 * chain guarantees: the persist() called LAST also writes
	 * LAST.
	 */
	let writeChain: Promise<void> = Promise.resolve();

	function ensureLoaded(): Map<EngineId, EngineHealthRecord> {
		if (records !== null) return records;
		const loaded = new Map<EngineId, EngineHealthRecord>();
		try {
			const parsed: unknown = JSON.parse(fs.readFileSync(persistPath, "utf8"));
			if (typeof parsed === "object" && parsed !== null) {
				for (const [id, rec] of Object.entries(parsed as Record<string, unknown>)) {
					if (isRecord(rec)) loaded.set(id as EngineId, { ...rec });
				}
			}
		} catch {
			// missing/broken → empty store (must never flip)
		}
		records = loaded;
		return loaded;
	}

	/** Write-through (fire-and-forget, serialized; errors swallowed). */
	function persist(): void {
		const snapshot = Object.fromEntries(records ?? []);
		writeChain = writeChain
			.then(() => fsp.mkdir(path.dirname(persistPath), { recursive: true }))
			.then(() => fsp.writeFile(persistPath, JSON.stringify(snapshot, null, 2), "utf8"))
			.catch(() => {});
	}

	function recordOf(id: EngineId): EngineHealthRecord {
		const store = ensureLoaded();
		let rec = store.get(id);
		if (rec === undefined) {
			rec = { successes: 0, consecutiveFailures: 0 };
			store.set(id, rec);
		}
		return rec;
	}

	return {
		get(id) {
			const rec = ensureLoaded().get(id);
			return rec === undefined ? undefined : { ...rec };
		},

		isAvailable(id, nowArg) {
			const rec = ensureLoaded().get(id);
			if (rec === undefined) return true;  // unknown → let it run
			const until = rec.coolDownUntil;
			if (until === undefined) return true;
			const t = nowArg ?? now();
			if (t < until) return false;  // still in cooldown
			// cooldown expired → reset (available from now on).
			delete rec.coolDownUntil;
			persist();
			return true;
		},

		recordSuccess(id, latencyMs) {
			const rec = recordOf(id);
			const t = now();
			rec.successes += 1;
			rec.consecutiveFailures = 0;
			delete rec.coolDownUntil;
			rec.lastSuccessAt = t;
			rec.lastLatencyMs = latencyMs;
			persist();
		},

		recordFailure(id, reason) {
			const rec = recordOf(id);
			const t = now();
			rec.consecutiveFailures += 1;
			rec.lastFailureAt = t;
			rec.lastFailureReason = reason;
			if (rec.consecutiveFailures >= failureThreshold(id)) {
				rec.coolDownUntil = t + COOLDOWN_MS;
			}
			persist();
		},

		reset() {
			records = new Map();
			try {
				fs.rmSync(persistPath, { force: true });
			} catch {
				// deleting must never flip
			}
		},
	};
}