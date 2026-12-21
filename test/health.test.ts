/**
 * Engine-Health-Cooldown-Tests (R8, plan-r6-r8.md Teil 1.2; offline,
 * Fake-Clock + echte Temp-Ablage wie engines.test.ts Cache-Roundtrip):
 *  - Thresholds: generisch 2 (duckduckgo/bing), google 6 (lax),
 *  - Cooldown: isAvailable false bis Ablauf; Ablauf → Reset
 *    (coolDownUntil weg, verfügbar),
 *  - recordSuccess löst Failure-Zählung + Cooldown,
 *  - Persistenz-Roundtrip: .cache-Schema über zwei Stores hinweg
 *    (Temp-Verzeichnis, danach weggeräumt); kaputtes JSON → leer,
 *  - reset(): Map + Datei weg,
 *  - engineHealthSkipNote / failureThreshold (Tuning-Konstanten).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	createEngineHealthStore, engineHealthSkipNote, failureThreshold,
	FAILURE_THRESHOLD, GOOGLE_FAILURE_THRESHOLD, COOLDOWN_MS,
} from "../src/health.js";

/** Temp-Verzeichnis mit Persistenzpfad + Aufräum-Callback. */
async function tempStore(): Promise<{ dir: string; persistPath: string; cleanup: () => Promise<void> }> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-search-health-"));
	const persistPath = path.join(dir, "engine-health.json");
	return {
		dir,
		persistPath,
		cleanup: async () => {
			// Fire-and-forget-Schreib-through abwarten, sonst kann ein
			// Write NACH dem Löschen die Datei neu anlegen lassen (und
			// Windows-ENOTEMPTY beim rmdir abfedern).
			await new Promise((resolve) => setTimeout(resolve, 30));
			await fs.rm(dir, { recursive: true, force: true, maxRetries: 5 });
		},
	};
}

/** Fire-and-forget-Schreib-through abwarten (persist() ist async). */
async function settleWrite(): Promise<void> {
	await new Promise((resolve) => setTimeout(resolve, 25));
}

// ---------------------------------------------------------------------------
// Tuning-Konstanten
// ---------------------------------------------------------------------------

test("Thresholds: generisch 2, google 6 (lax), Cooldown 10 min", () => {
	assert.equal(FAILURE_THRESHOLD, 2);
	assert.equal(GOOGLE_FAILURE_THRESHOLD, 6);
	assert.equal(COOLDOWN_MS, 10 * 60_000);
	assert.equal(failureThreshold("google"), GOOGLE_FAILURE_THRESHOLD);
	assert.equal(failureThreshold("duckduckgo"), FAILURE_THRESHOLD);
	assert.equal(failureThreshold("bing"), FAILURE_THRESHOLD);
	assert.equal(
		engineHealthSkipNote("google"),
		"engine-health: google im Cooldown übersprungen",
	);
});

// ---------------------------------------------------------------------------
// Threshold-Verhalten
// ---------------------------------------------------------------------------

test("generische Engine: 1 Failure → verfügbar, 2. Failure → Cooldown", async (t) => {
	const { persistPath, cleanup } = await tempStore();
	t.after(cleanup);
	const health = createEngineHealthStore({ persistPath });

	assert.equal(health.isAvailable("bing"), true, "unbekannt → verfügbar");
	health.recordFailure("bing", "Turnstile-Challenge");
	assert.equal(health.isAvailable("bing"), true, "1 Failure < Threshold 2");
	assert.equal(health.get("bing")?.consecutiveFailures, 1);

	health.recordFailure("bing", "Turnstile-Challenge");
	assert.equal(health.isAvailable("bing"), false, "Threshold 2 erreicht → Cooldown");
	assert.ok(health.get("bing")?.coolDownUntil !== undefined);
	assert.equal(health.get("bing")?.lastFailureReason, "Turnstile-Challenge");
});

test("google: 5 Failures → noch verfügbar, 6. Failure → Cooldown", async (t) => {
	const { persistPath, cleanup } = await tempStore();
	t.after(cleanup);
	const health = createEngineHealthStore({ persistPath });

	for (let i = 0; i < GOOGLE_FAILURE_THRESHOLD - 1; i++) {
		health.recordFailure("google", "Captcha nach menschlichen Versuchen nicht gelöst");
	}
	assert.equal(health.isAvailable("google"), true, "5 < 6 → verfügbar (lax)");
	health.recordFailure("google", "Captcha");
	assert.equal(health.isAvailable("google"), false, "Threshold 6 erreicht → Cooldown");
});

// ---------------------------------------------------------------------------
// Cooldown-Ablauf + Success-Reset (Fake-Clock)
// ---------------------------------------------------------------------------

test("Cooldown läuft ab: isAvailable true + coolDownUntil-Reset", async (t) => {
	let clock = 1_000_000;
	const { persistPath, cleanup } = await tempStore();
	t.after(cleanup);
	const health = createEngineHealthStore({ now: () => clock, persistPath });

	health.recordFailure("duckduckgo", "Anomaly-Challenge");
	health.recordFailure("duckduckgo", "Anomaly-Challenge");
	assert.equal(health.isAvailable("duckduckgo"), false);

	// Knapp vor Ablauf: noch im Cooldown.
	clock += COOLDOWN_MS - 1;
	assert.equal(health.isAvailable("duckduckgo"), false);
	// Auf/über Ablauf: verfügbar, coolDownUntil zurückgesetzt.
	clock += 1;
	assert.equal(health.isAvailable("duckduckgo"), true);
	assert.equal(health.get("duckduckgo")?.coolDownUntil, undefined, "Cooldown abgelaufen → Reset");

	// Explizites now-Argument (ohne Store-Uhr) nutzt denselben Maßstab.
	health.recordFailure("duckduckgo", "0 Treffer");
	health.recordFailure("duckduckgo", "0 Treffer");
	assert.equal(health.isAvailable("duckduckgo", clock + COOLDOWN_MS - 1), false);
	assert.equal(health.isAvailable("duckduckgo", clock + COOLDOWN_MS), true);
});

test("recordSuccess: Zähler auf 0, Cooldown gelöst, Latenz notiert", async (t) => {
	let clock = 500_000;
	const { persistPath, cleanup } = await tempStore();
	t.after(cleanup);
	const health = createEngineHealthStore({ now: () => clock, persistPath });

	health.recordFailure("bing", "Turnstile");
	health.recordSuccess("bing", 120);
	assert.equal(health.get("bing")?.consecutiveFailures, 0);
	assert.equal(health.get("bing")?.successes, 1);
	assert.equal(health.get("bing")?.lastLatencyMs, 120);

	// Im Cooldown: ein Success löst ihn.
	health.recordFailure("bing", "Turnstile");
	health.recordFailure("bing", "Turnstile");
	assert.equal(health.isAvailable("bing"), false);
	clock += 10;
	health.recordSuccess("bing", 90);
	assert.equal(health.isAvailable("bing"), true, "Success → Cooldown gelöst");
	assert.equal(health.get("bing")?.coolDownUntil, undefined);
});

// ---------------------------------------------------------------------------
// Persistenz-Roundtrip + reset()
// ---------------------------------------------------------------------------

test("Persistenz-Roundtrip: zweiter Store liest denselben Stand", async (t) => {
	const clock = 10_000;
	const { persistPath, cleanup } = await tempStore();
	t.after(cleanup);

	const store1 = createEngineHealthStore({ now: () => clock, persistPath });
	store1.recordFailure("google", "captcha");
	store1.recordSuccess("duckduckgo", 80);
	store1.recordFailure("bing", "Turnstile");
	await settleWrite();

	const store2 = createEngineHealthStore({ now: () => clock, persistPath });	const g = store2.get("google");
	assert.equal(g?.consecutiveFailures, 1);
	assert.equal(g?.lastFailureReason, "captcha");
	assert.equal(store2.get("duckduckgo")?.successes, 1);
	assert.equal(store2.get("duckduckgo")?.lastLatencyMs, 80);
	assert.equal(store2.get("bing")?.consecutiveFailures, 1);
	assert.equal(store2.isAvailable("google"), true);

	// Cooldown überlebt den Neustart ebenfalls.
	for (let i = 0; i < GOOGLE_FAILURE_THRESHOLD; i++) {
		store1.recordFailure("google", "captcha");
	}
	await settleWrite();
	const store3 = createEngineHealthStore({ now: () => clock, persistPath });
	assert.equal(store3.isAvailable("google"), false, "Cooldown überlebt Persistenz");
});

test("Persistenz: kaputte Datei ⇒ leerer Store (darf nie kippen)", async (t) => {
	const { persistPath, cleanup } = await tempStore();
	t.after(cleanup);
	await fs.writeFile(persistPath, "{not json", "utf8");

	const health = createEngineHealthStore({ persistPath });
	assert.equal(health.get("google"), undefined);
	assert.equal(health.isAvailable("google"), true);
});

test("reset(): In-Memory-Store + Persistenz-Datei weg", async (t) => {
	const { persistPath, cleanup } = await tempStore();
	t.after(cleanup);
	const health = createEngineHealthStore({ persistPath });

	health.recordFailure("duckduckgo", "Anomaly-Challenge");
	health.recordFailure("duckduckgo", "Anomaly-Challenge");
	assert.equal(health.isAvailable("duckduckgo"), false);

	// Fire-and-forget-Schreib-through abwarten, sonst könnte der
	// Persist-Write NACH dem rmSync von reset() noch die Datei neu anlegen.
	await settleWrite();
	health.reset();
	assert.equal(health.get("duckduckgo"), undefined);
	assert.equal(health.isAvailable("duckduckgo"), true);
	// Datei weg (Lesen im frischen Store → leer).
	await settleWrite();
	const reopened = createEngineHealthStore({ persistPath });
	assert.equal(reopened.get("duckduckgo"), undefined);
});