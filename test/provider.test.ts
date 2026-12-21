/**
 * SearchProvider + Fallback-Tests (R8, plan-r6-r8.md Teil 1.1/1.3;
 * offline mit Stub-Runnern, Fake-Clock und Temp-Persistenz wie
 * engines.test.ts):
 *  - buildProviders(): Gewichte (google 10 / bing 3 / ddg 2), Runner
 *    ohne Registrierung fehlen im Record,
 *  - planProviders(): Cooldown-Skips + Note, Referenz-Regel auf den
 *    aktiven Engines, alle-im-Cooldown → Referenz erzwungen,
 *  - classifyFallback(): CaptchaError / Wurf / degraded-0-Treffer /
 *    Selector-Drift / deadline-only / deferred-only / ok,
 *  - outcomeFailureReason(): 0 Treffer, Drift-Note, deferred-only → null,
 *  - runProvider(): Health-Recording bei Success/0-Treffer/Wurf,
 *  - runFallbackChain(): google wirft → bing promoted; bing+Sektion
 *    schon da → promote ohne zweiten Lauf; beide fallen aus →
 *    !accepted; Budget-Gate; Cooldown-Skip des Kandidaten; ddg als
 *    zweiter Kandidat; Health-Records für alle Beteiligten.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	buildProviders, planProviders, classifyFallback, runProvider,
	runFallbackChain, fallbackNote, PROVIDER_WEIGHTS, FALLBACK_ORDER,
	outcomeFailureReason,
	type SearchProvider,
} from "../src/provider.js";
import { createEngineHealthStore } from "../src/health.js";
import {
	sectionFromOutcome, type EngineRunOutcome, type EngineRunner,
} from "../src/engines.js";
import { CaptchaError } from "../src/errors.js";
import type { EngineId, SearchResult } from "../src/types.js";

// ---------------------------------------------------------------------------
// Stub-Bausteine (Spiegel test/engines.test.ts)
// ---------------------------------------------------------------------------

function result(title: string, url: string): SearchResult {
	return { position: 1, title, url, snippet: `${title}-Snippet` };
}

function outcome(overrides: Partial<EngineRunOutcome> = {}): EngineRunOutcome {
	return {
		results: [result("Treffer", "https://example/1")],
		notes: [],
		phaseTimings: [{ name: "navigate", ms: 10 }],
		wallTimeMs: 100,
		...overrides,
	};
}

/** Zähler-Runner: success (Default), 0 Treffer, oder Wurf. */
function stubRunner(
	behavior: "ok" | "empty" | "error" | (() => EngineRunOutcome | Promise<EngineRunOutcome>),
	calls: { n: number },
): EngineRunner {
	return async () => {
		calls.n += 1;
		if (behavior === "ok") return outcome();
		if (behavior === "empty") return outcome({ results: [] });
		if (behavior === "error") throw new Error("Turnstile-Challenge (count=30 hilft nicht).");
		return behavior();
	};
}

/** Provider-Record mit Zählern je Engine. */
function stubProviders(
	behaviors: Partial<Record<EngineId, Parameters<typeof stubRunner>[0]>>,
): { providers: Partial<Record<EngineId, SearchProvider>>; calls: Record<string, { n: number }> } {
	const calls: Record<string, { n: number }> = {};
	const runners: Partial<Record<EngineId, EngineRunner>> = {};
	for (const id of Object.keys(behaviors) as EngineId[]) {
		const call = { n: 0 };
		calls[id] = call;
		const behavior = behaviors[id];
		if (behavior !== undefined) runners[id] = stubRunner(behavior, call);
	}
	return { providers: buildProviders(Object.keys(behaviors) as EngineId[], runners), calls };
}

/** Health-Store mit Temp-Persistenz (Roundtrip wie engines.test.ts). */
async function tempHealth(): Promise<{ health: ReturnType<typeof createEngineHealthStore>; cleanup: () => Promise<void> }> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-search-provider-"));
	return {
		health: createEngineHealthStore({ persistPath: path.join(dir, "engine-health.json") }),
		cleanup: async () => {
			// Fire-and-forget-Schreib-through abwarten + Windows-ENOTEMPTY abfedern.
			await new Promise((resolve) => setTimeout(resolve, 30));
			await fs.rm(dir, { recursive: true, force: true, maxRetries: 5 });
		},
	};
}

// ---------------------------------------------------------------------------
// buildProviders / planProviders
// ---------------------------------------------------------------------------

test("buildProviders: Gewichte google 10 / bing 3 / ddg 2, fehlende Runner fehlen im Record", () => {
	const { providers } = stubProviders({
		google: "ok",
		bing: "ok",
		duckduckgo: "ok",
		// google ohne Runner? → separater Fall unten
	});
	assert.equal(PROVIDER_WEIGHTS.google, 10);
	assert.equal(PROVIDER_WEIGHTS.bing, 3);
	assert.equal(PROVIDER_WEIGHTS.duckduckgo, 2);
	assert.equal(providers.google?.weight, 10);
	assert.equal(providers.bing?.weight, 3);
	assert.equal(providers.duckduckgo?.weight, 2);
	assert.equal(providers.google?.id, "google");

	// Runner fehlt → Engine fehlt im Record.
	const partial = buildProviders(["google", "bing"], {
		google: stubRunner("ok", { n: 0 }),
	});
	assert.ok(partial.google, "registrierter Runner → Provider");
	assert.equal(partial.bing, undefined, "Runner fehlt → kein Provider");
});

test("planProviders: alle verfügbar → aktiv, keine Skips, Referenz google", (t) => {
	const { health, cleanup } = createSyncStore();
	t.after(cleanup);
	const { providers } = stubProviders({ google: "ok", bing: "ok", duckduckgo: "ok" });
	const plan = planProviders(["google", "bing", "duckduckgo"], providers, health);
	assert.deepEqual(plan.active, ["google", "bing", "duckduckgo"]);
	assert.deepEqual(plan.skipped, []);
	assert.equal(plan.reference, "google");
});

test("planProviders: google im Cooldown → Skip + Note, Referenz wandert zu bing", () => {
	const { health } = createSyncStore();
	const { providers } = stubProviders({ google: "ok", bing: "ok", duckduckgo: "ok" });
	for (let i = 0; i < 6; i++) health.recordFailure("google", "captcha");

	const plan = planProviders(["google", "bing", "duckduckgo"], providers, health);
	assert.deepEqual(plan.active, ["bing", "duckduckgo"], "google übersprungen");
	assert.equal(plan.reference, "bing", "Referenz-Regel auf aktiven Engines");
	assert.equal(plan.skipped.length, 1);
	assert.equal(plan.skipped[0]?.id, "google");
	assert.equal(plan.skipped[0]?.note, "engine-health: google im Cooldown übersprungen");
	assert.equal(plan.providers.google, undefined, "Skipped ≠ aktive Provider");
});

test("planProviders: alle im Cooldown → Referenz erzwungen (ihr Skip entfällt)", () => {
	const { health } = createSyncStore();
	const { providers } = stubProviders({ google: "ok", duckduckgo: "ok" });
	for (let i = 0; i < 6; i++) health.recordFailure("google", "captcha");
	health.recordFailure("duckduckgo", "Anomaly-Challenge");
	health.recordFailure("duckduckgo", "Anomaly-Challenge");

	const plan = planProviders(["google", "duckduckgo"], providers, health);
	assert.deepEqual(plan.active, ["google"], "Referenz erzwungen");
	assert.equal(plan.reference, "google");
	// erzwungene Referenz ohne Skip-Eintrag; übrige Skips bleiben als Notes.
	assert.deepEqual(plan.skipped, [
		{ id: "duckduckgo", note: "engine-health: duckduckgo im Cooldown übersprungen" },
	]);
});

test("planProviders: Fake-Clock — Cooldown läuft ab → wieder aktiv", () => {
	let clock = 1_000_000;
	const health = createEngineHealthStore({ now: () => clock });
	const { providers } = stubProviders({ google: "ok", bing: "ok" });
	for (let i = 0; i < 6; i++) health.recordFailure("google", "captcha");
	assert.equal(planProviders(["google", "bing"], providers, health, () => clock).skipped.length, 1);
	clock += 10 * 60_000;
	const plan = planProviders(["google", "bing"], providers, health, () => clock);
	assert.deepEqual(plan.active, ["google", "bing"]);
	assert.deepEqual(plan.skipped, []);
});

/**
 * Synchroner Helper: In-Memory-Store mit Temp-Persistenzpfad (sync
 * mkdtempSync) — für die sync planProviders-Tests; Aufräum-Callback
 * t.after(cleanup).
 */
function createSyncStore(): { health: ReturnType<typeof createEngineHealthStore>; cleanup: () => void } {
	const dir = fsSync.mkdtempSync(path.join(os.tmpdir(), "pi-search-plan-"));
	return {
		health: createEngineHealthStore({ persistPath: path.join(dir, "engine-health.json") }),
		cleanup: () => {
			fsSync.rmSync(dir, { recursive: true, force: true });
		},
	};
}

// ---------------------------------------------------------------------------
// classifyFallback
// ---------------------------------------------------------------------------

test("classifyFallback: CaptchaError → captcha, sonstiger Wurf → error: <msg>", () => {
	const captcha = classifyFallback({ err: new CaptchaError() });
	assert.deepEqual(captcha, { trigger: true, reason: "captcha" });

	const generic = classifyFallback({ err: new Error("Keine Suchtreffer gefunden (DOM-Struktur geändert?).") });
	assert.deepEqual(generic, { trigger: true, reason: "error: Keine Suchtreffer gefunden (DOM-Struktur geändert?)." });

	// Nicht-Error-Reject → String-Form.
	const thrown = classifyFallback({ err: "kaputt" });
	assert.deepEqual(thrown, { trigger: true, reason: "error: kaputt" });
});

test("classifyFallback: degraded mit 0-Treffer-/Drift-Note → Trigger; ok/deferred/deadline-only → kein Trigger", () => {
	// 0 Treffer trotz SERP (assembleResults-Note):
	const zeroHit = classifyFallback({
		section: {
			results: [],
			status: { level: "degraded", notes: ["0 Treffer extrahiert trotz vorhandenem SERP (DOM-Struktur geändert?)"] },
			phaseTimings: [],
			wallTimeMs: 100,
		},
	});
	assert.deepEqual(zeroHit, {
		trigger: true,
		reason: "degraded: 0 Treffer extrahiert trotz vorhandenem SERP (DOM-Struktur geändert?)",
	});

	// DDG-Drift-Note:
	const drift = classifyFallback({
		section: {
			results: [result("T", "https://x/1")],
			status: { level: "degraded", notes: ["duckduckgo: Selector-Drift oder Anomaly-Challenge (keine .result-Blöcke)"] },
			phaseTimings: [],
			wallTimeMs: 80,
		},
	});
	assert.equal(drift.trigger, true);
	assert.match(String((drift as { reason: string }).reason), /degraded: .*Selector-Drift/);

	// Nur Deadline-Cut-Note → kein Trigger (keine Zeit für Fallback).
	const deadlineOnly = classifyFallback({
		section: {
			results: [],
			status: { level: "degraded", notes: ["Deadline erreicht: extract abgeschnitten"] },
			phaseTimings: [],
			wallTimeMs: 15_000,
		},
	});
	assert.deepEqual(deadlineOnly, { trigger: false });

	// Zifferngrenze: dropped-Note „10 Treffer ohne auflösbare URL verworfen"
	// enthält den Teilstring „0 Treffer" — darf NICHT triggeren (Issue s6-1).
	const droppedTen = classifyFallback({
		section: {
			results: [result("T", "https://x/1")],
			status: { level: "degraded", notes: ["10 Treffer ohne auflösbare URL verworfen"] },
			phaseTimings: [],
			wallTimeMs: 100,
		},
	});
	assert.deepEqual(droppedTen, { trigger: false });

	// Deferred-only → kein Trigger (Q2-Info-Note), Level "ok":
	const deferredOnly = classifyFallback({
		section: {
			results: [result("T", "https://x/1")],
			status: { level: "ok", notes: ["3 /goto-Token deferred (Hintergrund-Job)"] },
			phaseTimings: [],
			wallTimeMs: 100,
		},
	});
	assert.deepEqual(deferredOnly, { trigger: false });

	// Ok-Sektion mit Treffern → kein Trigger; weder err noch section → kein Trigger.
	const ok = classifyFallback({
		section: {
			results: [result("T", "https://x/1")],
			status: { level: "ok", notes: [] },
			phaseTimings: [],
			wallTimeMs: 100,
		},
	});
	assert.deepEqual(ok, { trigger: false });
	assert.deepEqual(classifyFallback({}), { trigger: false });
});

// ---------------------------------------------------------------------------
// outcomeFailureReason + runProvider
// ---------------------------------------------------------------------------

test("outcomeFailureReason: 0 Treffer / Drift-Note → Grund; deferred-only → null", () => {
	assert.equal(outcomeFailureReason(outcome({ results: [] })), "0 Treffer");
	assert.equal(
		outcomeFailureReason(outcome({ notes: ["bing: Selector-Drift oder Turnstile-Wall (keine li.b_algo-Blöcke)"] })),
		"bing: Selector-Drift oder Turnstile-Wall (keine li.b_algo-Blöcke)",
	);
	assert.equal(outcomeFailureReason(outcome({ notes: ["2 /goto-Token deferred (Hintergrund-Job)"] })), null);
	assert.equal(outcomeFailureReason(outcome()), null);
});

// ---------------------------------------------------------------------------
// Filler-SERP-Note (S2, plan-bing-repair.md C): dieselbe Regex-Quelle
// (ZERO_HIT_DRIFT_RE) wie 0-Treffer/Selector-Drift — die Note muss bis in
// classifyFallback() UND outcomeFailureReason() → Health-Store fließen.
// ---------------------------------------------------------------------------

test("Filler-SERP-Note: classifyFallback-Trigger + Failure-Grund + Health-Recording", async (t) => {
	// Wortlaut wie von bingDegradeNotes() (src/search.ts) erzeugt:
	const fillerNote = "bing: Filler-SERP erkannt (2/3 Top-Titel ohne Query-Bezug)";

	// classifyFallback: degraded-Sektion mit Filler-Note → Trigger:
	const trigger = classifyFallback({
		section: {
			results: [
				result("Elon Musk – tagesschau.de", "https://x/1"),
				result("Yahoo Mail", "https://x/2"),
				result("Google Maps", "https://x/3"),
			],
			status: { level: "degraded", notes: [fillerNote] },
			phaseTimings: [],
			wallTimeMs: 100,
		},
	});
	assert.deepEqual(trigger, { trigger: true, reason: `degraded: ${fillerNote}` });

	// Negativ: level "ok" + Treffer → kein Trigger (der Level kommt aus
	// classifyStatus() — die Filler-Note ist nicht-deferred, also degraded;
	// "ok" wäre nur bei defensiv unverändertem Level denkbar).
	const okLevel = classifyFallback({
		section: {
			results: [result("T", "https://x/1")],
			status: { level: "ok", notes: [fillerNote] },
			phaseTimings: [],
			wallTimeMs: 100,
		},
	});
	assert.deepEqual(okLevel, { trigger: false });

	// outcomeFailureReason: Filler-Note = Failure-Grund (die Note selbst):
	assert.equal(outcomeFailureReason(outcome({ notes: [fillerNote] })), fillerNote);

	// Health-Store: der Filler zählt als Failure (runProvider-Recording);
	// Failure-Threshold 2 (generisch) → Cooldown nach dem zweiten Filler:
	const { health, cleanup } = await tempHealth();
	t.after(cleanup);
	const { providers } = stubProviders({ bing: () => outcome({ notes: [fillerNote] }) });
	const bingP = providers.bing;
	assert.ok(bingP);

	await runProvider(bingP, health);
	assert.equal(health.get("bing")?.consecutiveFailures, 1);
	assert.equal(health.get("bing")?.lastFailureReason, fillerNote);
	assert.equal(health.get("bing")?.coolDownUntil, undefined, "1 Failure → noch verfügbar");

	await runProvider(bingP, health);
	assert.equal(health.get("bing")?.consecutiveFailures, 2);
	assert.notEqual(health.get("bing")?.coolDownUntil, undefined, "Threshold 2 → Cooldown");
});

test("runProvider: Success/0-Treffer/Wurf/Captcha werden recorded", async (t) => {
	const { health, cleanup } = await tempHealth();
	t.after(cleanup);
	const { providers } = stubProviders({ google: "ok", bing: "empty", duckduckgo: "error" });

	const googleP = providers.google;
	const bingP = providers.bing;
	const ddgP = providers.duckduckgo;
	assert.ok(googleP && bingP && ddgP);

	await runProvider(googleP, health);
	assert.equal(health.get("google")?.successes, 1);
	assert.equal(health.get("google")?.consecutiveFailures, 0);

	await runProvider(bingP, health);
	assert.equal(health.get("bing")?.consecutiveFailures, 1);
	assert.equal(health.get("bing")?.lastFailureReason, "0 Treffer");

	await assert.rejects(runProvider(ddgP, health), /Turnstile/);
	assert.equal(health.get("duckduckgo")?.consecutiveFailures, 1);
	assert.equal(health.get("duckduckgo")?.lastFailureReason, "Turnstile-Challenge (count=30 hilft nicht).");

	// CaptchaError → Reason "captcha".
	const calls = { n: 0 };
	const captchaProvider: SearchProvider = {
		id: "google",
		weight: PROVIDER_WEIGHTS.google,
		run: () => {
			calls.n += 1;
			return Promise.reject(new CaptchaError());
		},
	};
	await assert.rejects(runProvider(captchaProvider, health));
	assert.equal(health.get("google")?.lastFailureReason, "captcha");
});

// ---------------------------------------------------------------------------
// runFallbackChain
// ---------------------------------------------------------------------------

test("Fallback-Kette: google wirft (captcha) → bing promoted, Health-Records", async (t) => {
	const { health, cleanup } = await tempHealth();
	t.after(cleanup);
	const { providers, calls } = stubProviders({ google: "error", bing: "ok", duckduckgo: "ok" });

	const chain = await runFallbackChain({
		engines: ["google", "bing", "duckduckgo"],
		sections: {},
		reference: "google",
		reason: "captcha",
		providers,
		health,
		remainingMs: () => 8_000,
	});

	assert.equal(chain.accepted, true);
	assert.equal(chain.reference, "bing");
	assert.deepEqual(chain.attempts, [{ id: "bing", outcome: "delivered" }], "ddg nicht gebraucht");
	assert.deepEqual(chain.notes, [fallbackNote("google", "bing", "captcha")]);
	assert.equal(chain.notes[0], "fallback: google → bing (captcha)");
	assert.equal(calls.bing?.n, 1);
	assert.equal(calls.duckduckgo?.n, 0);
	// Sektion aus dem Nachlauf steht + Health recorded.
	const bingSection = chain.sections.bing;
	assert.ok(bingSection);
	assert.equal(bingSection.status.level, "ok");
	assert.equal(health.get("bing")?.successes, 1);
	assert.equal(health.get("google"), undefined, "google wurde in der Kette nicht selbst gefahren");
});

test("Fallback-Kette: bing-Sektion schon erfolgreich da → promote OHNE zweiten Lauf", async (t) => {
	const { health, cleanup } = await tempHealth();
	t.after(cleanup);
	const { providers, calls } = stubProviders({ google: "error", bing: "ok" });

	const chain = await runFallbackChain({
		engines: ["google", "bing"],
		sections: { bing: sectionFromOutcome(outcome({ wallTimeMs: 90 })) },
		reference: "google",
		reason: "error: Wall",
		providers,
		health,
		remainingMs: () => 8_000,
	});

	assert.equal(chain.accepted, true);
	assert.equal(chain.reference, "bing");
	assert.deepEqual(chain.attempts, [{ id: "bing", outcome: "promoted" }]);
	assert.equal(calls.bing?.n, 0, "promote-if-successful: kein zweiter Lauf");
	assert.equal(chain.notes[0], "fallback: google → bing (error: Wall)");
});

test("Fallback-Kette: bing leer → ddg als zweiter Kandidat liefert", async (t) => {
	const { health, cleanup } = await tempHealth();
	t.after(cleanup);
	const { providers, calls } = stubProviders({ google: "error", bing: "empty", duckduckgo: "ok" });

	const chain = await runFallbackChain({
		engines: ["google", "bing", "duckduckgo"],
		sections: {},
		reference: "google",
		reason: "degraded: 0 Treffer extrahiert",
		providers,
		health,
		remainingMs: () => 8_000,
	});

	assert.equal(chain.accepted, true);
	assert.equal(chain.reference, "duckduckgo");
	assert.deepEqual(chain.attempts, [
		{ id: "bing", outcome: "empty" },
		{ id: "duckduckgo", outcome: "delivered" },
	]);
	assert.equal(calls.bing?.n, 1);
	assert.equal(health.get("bing")?.consecutiveFailures, 1, "leerer Nachlauf = Failure");
	assert.equal(health.get("duckduckgo")?.successes, 1);
});

test("Fallback-Kette: alle Kandidaten fallen aus → !accepted, Notes leer", async (t) => {
	const { health, cleanup } = await tempHealth();
	t.after(cleanup);
	const { providers } = stubProviders({ google: "error", bing: "error", duckduckgo: "error" });

	const chain = await runFallbackChain({
		engines: ["google", "bing", "duckduckgo"],
		sections: {},
		reference: "google",
		reason: "captcha",
		providers,
		health,
		remainingMs: () => 8_000,
	});

	assert.equal(chain.accepted, false);
	assert.equal(chain.reference, "google");
	assert.deepEqual(chain.notes, []);
	assert.deepEqual(chain.attempts, [
		{ id: "bing", outcome: "failed" },
		{ id: "duckduckgo", outcome: "failed" },
	]);
	assert.equal(health.get("bing")?.consecutiveFailures, 1);
	assert.equal(health.get("duckduckgo")?.consecutiveFailures, 1);
});

test("Fallback-Kette: Budget-Gate — remainingMs ≤ 0 → kein Nachlauf", async (t) => {
	const { health, cleanup } = await tempHealth();
	t.after(cleanup);
	const { providers, calls } = stubProviders({ google: "error", bing: "ok" });

	const chain = await runFallbackChain({
		engines: ["google", "bing"],
		sections: {},
		reference: "google",
		reason: "captcha",
		providers,
		health,
		remainingMs: () => 0,
	});

	assert.equal(chain.accepted, false);
	assert.deepEqual(chain.attempts, [{ id: "bing", outcome: "budget" }]);
	assert.equal(calls.bing?.n, 0, "Budget-Gate vor dem Lauf");
});

test("Fallback-Kette: bing im Cooldown → Skip, ddg läuft", async (t) => {
	const { health, cleanup } = await tempHealth();
	t.after(cleanup);
	const { providers, calls } = stubProviders({ google: "error", bing: "ok", duckduckgo: "ok" });
	health.recordFailure("bing", "Turnstile");
	health.recordFailure("bing", "Turnstile");

	const chain = await runFallbackChain({
		engines: ["google", "bing", "duckduckgo"],
		sections: {},
		reference: "google",
		reason: "captcha",
		providers,
		health,
		remainingMs: () => 8_000,
	});

	assert.equal(chain.accepted, true);
	assert.equal(chain.reference, "duckduckgo");
	assert.deepEqual(chain.attempts, [
		{ id: "bing", outcome: "cooldown" },
		{ id: "duckduckgo", outcome: "delivered" },
	]);
	assert.equal(calls.bing?.n, 0, "Cooldown-Skip: kein Lauf");
});

test("Fallback-Kette: Reihenfolge bing → ddg (FALLBACK_ORDER) + Nicht-Referenz nur aus aktiven Engines", async (t) => {
	const { health, cleanup } = await tempHealth();
	t.after(cleanup);
	const { providers, calls } = stubProviders({ google: "error", bing: "error", duckduckgo: "error" });

	// duckduckgo nicht konfiguriert → nur bing als Kandidat.
	const chain = await runFallbackChain({
		engines: ["google", "bing"],
		sections: {},
		reference: "google",
		reason: "captcha",
		providers,
		health,
		remainingMs: () => 8_000,
	});
	assert.deepEqual(chain.attempts, [{ id: "bing", outcome: "failed" }]);
	assert.equal(calls.duckduckgo?.n, 0);

	// FALLBACK_ORDER-Konstante: bing vor duckduckgo.
	assert.deepEqual(FALLBACK_ORDER, ["bing", "duckduckgo"]);
});