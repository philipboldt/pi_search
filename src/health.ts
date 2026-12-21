import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { CACHE_DIR } from "./paths.js";
import type { EngineId } from "./types.js";

/**
 * Engine-Health-Cooldowns (R8, plan-r6-r8.md Teil 1.2; webaio-Muster
 * pi-webaio src/search.ts Z. 25–156).
 *
 * Zwei Bausteine, bewusst browser-/playwright-frei (testbar mit Fake-
 * Clock + echter .cache-Ablage, siehe test/health.test.ts):
 *
 *  1. EngineHealthRecord + EngineHealthStore: Failure-Zählung pro
 *     Provider. Erreicht consecutiveFailures den Threshold, setzt der
 *     Provider einen Cooldown (coolDownUntil). planProviders()
 *     (src/provider.ts) überspringt Provider im Cooldown; search.ts
 *     hängt die Status-Note „engine-health: <id> im Cooldown
 *     übersprungen" an die Referenz-Sektion.
 *
 *  2. Persistenz: `.cache/engine-health.json` (Record<EngineId,
 *     EngineHealthRecord>), Lazy-Load beim ersten Zugriff +
 *     Schreib-through bei Mutation (fire-and-forget, Fehler
 *     geschluckt — wie saveSnapshot). Begründung: Pi-Sessions starten/
 *     enden häufig; ein In-Memory-only-Store würde Cooldowns bei jedem
 *     Neustart verlieren.
 *
 * Was zählt als Failure (Semantik, entscheidet der Aufrufer via
 * provider.ts outcomeFailureReason()): Runner wirft (CaptchaError/
 * GoogleSearchError) ODER Teilergebnis mit 0 Treffern / Selector-Drift.
 * Reine Deferred-Notes zählen NICHT (Q2-Semantik). Success (≥1 Treffer,
 * kein Wurf) setzt consecutiveFailures = 0 + coolDownUntil = undefined.
 *
 * Thresholds (Tuning-Konstanten, Orchestrator-Entscheidung 2026-12-21):
 *  - generisch: FAILURE_THRESHOLD = 2 → COOLDOWN_MS = 10 min,
 *  - google:   GOOGLE_FAILURE_THRESHOLD = 6 („life-depends leniency",
 *    webaio fährt dort 1 min — unser Google-Lauf ist teuer; gleicher
 *    10-min-Cooldown bei höherer Threshold).
 *
 * I/O-Stil: Lazy-Load liest SYNCHRON (readFileSync — die Store-API ist
 * synchron, ein Async-Load würde jede Abfrage komplizieren); der
 * Schreib-through läuft ASYNCHRON fire-and-forget (writeFile +
 * .catch, wie saveSnapshot). Beide dürfen nie kippen: fehlende/kaputte
 * Datei ⇒ leerer Store.
 */

/** Failure-Threshold generischer Engines (duckduckgo, bing) → Cooldown. */
export const FAILURE_THRESHOLD = 2;
/** Failure-Threshold google — laxer (teurer Lauf, erfahrungsmäßige Walls). */
export const GOOGLE_FAILURE_THRESHOLD = 6;
/** Cooldown-Dauer nach Threshold-Erreichung (alle Engines). */
export const COOLDOWN_MS = 10 * 60_000;
/** Persistenz-Dateiname (im Elternverzeichnis von CACHE_DIR: `.cache/`). */
const PERSIST_FILE = "engine-health.json";

/** Standard-Persistenzpfad: `.cache/engine-health.json`. */
function defaultPersistPath(): string {
	return path.join(path.dirname(CACHE_DIR), PERSIST_FILE);
}

/**
 * Status-Note für eine Engine, die im Cooldown übersprungen wurde
 * (search.ts hängt sie an die Referenz-Sektion).
 */
export function engineHealthSkipNote(id: EngineId): string {
	return `engine-health: ${id} im Cooldown übersprungen`;
}

/** Health-Buch eines einzelnen Providers (Persistenz-Schema). */
export interface EngineHealthRecord {
	/** Gesamterfolge seit Beginn der Aufzeichnung. */
	successes: number;
	/** Laufend ununterbrochene Failures (Success setzt sie zurück). */
	consecutiveFailures: number;
	/** Epoch-ms bis dahin im Cooldown (feHLT = verfügbar). */
	coolDownUntil?: number;
	/** Epoch-ms des letzten Failure (Diagnostik). */
	lastFailureAt?: number;
	/** Grund des letzten Failure (Diagnostik). */
	lastFailureReason?: string;
	/** Epoch-ms des letzten Success (Diagnostik). */
	lastSuccessAt?: number;
	/** Wall-Time des letzten Success in ms (Diagnostik). */
	lastLatencyMs?: number;
}

/** Engine-Health-Store (State-Machine + Persistenz, see Modul-TSDoc). */
export interface EngineHealthStore {
	/** Aktuellen Record (undefined = Engine bisher nie gelaufen). */
	get(id: EngineId): EngineHealthRecord | undefined;
	/**
	 * true = laufen lassen. Ein abgelaufener Cooldown wird hier zuruck-
	 * gesetzt (coolDownUntil = undefined) und zählt als verfügbar.
	 */
	isAvailable(id: EngineId, now?: number): boolean;
	/** Success: Zähler auf 0, Cooldown gelöst. */
	recordSuccess(id: EngineId, latencyMs: number): void;
	/** Failure: consecutiveFailures++; Threshold erreicht → Cooldown. */
	recordFailure(id: EngineId, reason: string): void;
	/** Nur Tests: In-Memory-Store leeren + Persistenz-Datei löschen. */
	reset(): void;
}

/** Threshold je Engine (google ist die Ausnahme). */
export function failureThreshold(id: EngineId): number {
	return id === "google" ? GOOGLE_FAILURE_THRESHOLD : FAILURE_THRESHOLD;
}

/** Persistenz-Record-Schema validieren (Kaputt-Teile werden verworfen). */
function isRecord(value: unknown): value is EngineHealthRecord {
	if (typeof value !== "object" || value === null) return false;
	const r = value as Record<string, unknown>;
	return (
		typeof r["successes"] === "number" &&
		typeof r["consecutiveFailures"] === "number"
	);
}

/**
 * Engine-Health-Store erstellen.
 *
 * @param opts.now         injizierbare Uhr (Fake-Clock für Tests);
 *                         Default: Date.now.
 * @param opts.persistPath Abweichender Persistenzpfad (Tests);
 *                         Default: `.cache/engine-health.json`.
 */
export function createEngineHealthStore(
	opts: { now?: () => number; persistPath?: string } = {},
): EngineHealthStore {
	const now = opts.now ?? Date.now;
	const persistPath = opts.persistPath ?? defaultPersistPath();

	/** Lazy-Load-Flag + Inhalt (null = noch nicht geladen). */
	let records: Map<EngineId, EngineHealthRecord> | null = null;

	/**
	 * Schreib-Queue (Serialisierung): fire-and-forget-Writes würden
	 * sonst i.d.R. OUT OF ORDER fertig — ein älteres Snapshot-Write
	 * könnte ein neueres überschreiben (Datei = Zwischenstand). Die
	 * Kette garantiert: das ZULETZT gerufene persist() schreibt auch
	 * ZULETZT.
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
			// fehlend/kaputt → leerer Store (darf nie kippen)
		}
		records = loaded;
		return loaded;
	}

	/** Schreib-through (fire-and-forget, serialisiert; Fehler geschluckt). */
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
			if (rec === undefined) return true; // unbekannt → laufen lassen
			const until = rec.coolDownUntil;
			if (until === undefined) return true;
			const t = nowArg ?? now();
			if (t < until) return false; // noch im Cooldown
			// Cooldown abgelaufen → Reset (verfügbar ab jetzt).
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
				// Löschen darf nie kippen
			}
		},
	};
}