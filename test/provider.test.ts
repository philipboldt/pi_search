/**
 * SearchProvider + Fallback tests (R8, plan-r6-r8.md part 1.1/1.3;
 * offline with stub runners, fake clock, and temp persistence, like
 * engines.test.ts):
 *  - buildProviders(): weights (google 10 / bing 3 / ddg 2), runner
 *    without registration missing from the record,
 *  - planProviders(): cooldown skips + note, reference rule over the
 *    active engines, all-in-cooldown → reference forced,
 *  - classifyFallback(): CaptchaError / run / degraded-0-results /
 *    selector drift / deadline-only / deferred-only / ok,
 *  - outcomeFailureReason(): 0 results, drift note, deferred-only → null,
 *  - runProvider(): health recording on success/0-results/run,
 *  - runFallbackChain(): google throws → bing promoted; bing + section
 *    already present → promote without a second run; both fail →
 *    !accepted; budget gate; cooldown skip of the candidate; ddg as
 *    second candidate; health records for all participants.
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
// Stub building blocks (mirror of test/engines.test.ts)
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

/** Counting runner: success (default), 0 results, or run. */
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

/** Provider record with counters per engine. */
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

/** Health store with temp persistence (roundtrip like engines.test.ts). */
async function tempHealth(): Promise<{ health: ReturnType<typeof createEngineHealthStore>; cleanup: () => Promise<void> }> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-search-provider-"));
	return {
		health: createEngineHealthStore({ persistPath: path.join(dir, "engine-health.json") }),
		cleanup: async () => {
			// Wait for the fire-and-forget write-through + absorb Windows-ENOTEMPTY.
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
		// google without runner? → separate case below
	});
	assert.equal(PROVIDER_WEIGHTS.google, 10);
	assert.equal(PROVIDER_WEIGHTS.bing, 3);
	assert.equal(PROVIDER_WEIGHTS.duckduckgo, 2);
	assert.equal(providers.google?.weight, 10);
	assert.equal(providers.bing?.weight, 3);
	assert.equal(providers.duckduckgo?.weight, 2);
	assert.equal(providers.google?.id, "google");

	// Runner missing → engine missing from record.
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
	// forced reference without a skip entry; the remaining skips stay as notes.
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
 * Synchronous helper: in-memory store with temp persistence path (sync
 * mkdtempSync) — for the sync planProviders tests; cleanup callback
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

	// Non-Error rejection → String form.
	const thrown = classifyFallback({ err: "kaputt" });
	assert.deepEqual(thrown, { trigger: true, reason: "error: kaputt" });
});

test("classifyFallback: degraded mit 0-Treffer-/Drift-Note → Trigger; ok/deferred/deadline-only → kein Trigger", () => {
	// 0 results despite SERP (assembleResults note):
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

	// DDG drift note:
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

	// Only deadline-cut note → no trigger (no time left for fallback).
	const deadlineOnly = classifyFallback({
		section: {
			results: [],
			status: { level: "degraded", notes: ["Deadline erreicht: extract abgeschnitten"] },
			phaseTimings: [],
			wallTimeMs: 15_000,
		},
	});
	assert.deepEqual(deadlineOnly, { trigger: false });

	// Digit boundary: dropped note „10 Treffer ohne auflösbare URL verworfen"
	// contains the substring „0 Treffer" — must NOT trigger (Issue s6-1).
	const droppedTen = classifyFallback({
		section: {
			results: [result("T", "https://x/1")],
			status: { level: "degraded", notes: ["10 Treffer ohne auflösbare URL verworfen"] },
			phaseTimings: [],
			wallTimeMs: 100,
		},
	});
	assert.deepEqual(droppedTen, { trigger: false });

	// Deferred-only → no trigger (Q2 info note), level "ok":
	const deferredOnly = classifyFallback({
		section: {
			results: [result("T", "https://x/1")],
			status: { level: "ok", notes: ["3 /goto-Token deferred (Hintergrund-Job)"] },
			phaseTimings: [],
			wallTimeMs: 100,
		},
	});
	assert.deepEqual(deferredOnly, { trigger: false });

	// Ok section with results → no trigger; neither err nor section → no trigger.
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
// Filler-SERP note (S2, plan-bing-repair.md C): same regex source
// (ZERO_HIT_DRIFT_RE) as 0-results/selector drift — the note must flow all the way into
// classifyFallback() AND outcomeFailureReason() → health store.
// ---------------------------------------------------------------------------

test("Filler-SERP-Note: classifyFallback-Trigger + Failure-Grund + Health-Recording", async (t) => {
	// Wording as produced by bingDegradeNotes() (src/search.ts):
	const fillerNote = "bing: Filler-SERP erkannt (2/3 Top-Titel ohne Query-Bezug)";

	// classifyFallback: degraded section with filler note → trigger:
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

	// Negative: level "ok" + results → no trigger (the level comes from
	// classifyStatus() — the filler note is not-deferred, so degraded;
	// "ok" would only be conceivable with a defensively unchanged level).
	const okLevel = classifyFallback({
		section: {
			results: [result("T", "https://x/1")],
			status: { level: "ok", notes: [fillerNote] },
			phaseTimings: [],
			wallTimeMs: 100,
		},
	});
	assert.deepEqual(okLevel, { trigger: false });

	// outcomeFailureReason: filler note = failure reason (the note itself):
	assert.equal(outcomeFailureReason(outcome({ notes: [fillerNote] })), fillerNote);

	// Health store: the filler counts as a failure (runProvider recording);
	// failure threshold 2 (generic) → cooldown after the second filler:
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

	// CaptchaError → reason "captcha".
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
	// Section from the follow-up run is present + health recorded.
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

	// duckduckgo not configured → only bing as candidate.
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

	// FALLBACK_ORDER constant: bing before duckduckgo.
	assert.deepEqual(FALLBACK_ORDER, ["bing", "duckduckgo"]);
});