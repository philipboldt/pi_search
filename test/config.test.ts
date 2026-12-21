import { test } from "node:test";
import assert from "node:assert/strict";
import * as path from "node:path";
import { config, parseConfig, parseCdpPort, parseHeadless, DEFAULT_CDP_PORT } from "../src/config.js";

/**
 * Tests for the typed configuration (src/config.ts).
 *
 * Strategy: config is parsed from process.env at module load. Env
 * dependency is reachable WITHOUT a reload trick only via the exported
 * pure function parseConfig(env) – the bulk of this file feeds it
 * hermetically with env objects. Two extra tests check the module itself:
 *  - parity + freeze of the exported `config`,
 *  - env reload via dynamic import with query-string cache buster
 *    (`../src/config.js?t=…`): Node/tsx treats every query as a new
 *    module, and the import parses process.env fresh.
 */

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

// ---------------------------------------------------------------------------
// Defaults without env
// ---------------------------------------------------------------------------

test("Defaults ohne Env: Port 9333, headless true, Pfade unter Paket-Root", () => {
	const cfg = parseConfig({});
	assert.equal(cfg.cdpPort, 9333);
	assert.equal(DEFAULT_CDP_PORT, 9333);
	assert.equal(cfg.headless, true, "Headless ist Default (Opt-out-Semantik)");
	assert.equal(cfg.packageRoot, REPO_ROOT);
	assert.equal(cfg.profileDir, path.join(REPO_ROOT, ".profile"));
	assert.equal(cfg.cacheDir, path.join(REPO_ROOT, ".cache", "google"));
	assert.equal(cfg.artifactDir, path.join(REPO_ROOT, "test-artifacts"));
});

// ---------------------------------------------------------------------------
// Port validation
// ---------------------------------------------------------------------------

test("Port: gültige Werte gewinnen, Trim greift", () => {
	assert.equal(parseConfig({ GOOGLESEARCH_CDP_PORT: "1234" }).cdpPort, 1234);
	assert.equal(parseConfig({ GOOGLESEARCH_CDP_PORT: "9444" }).cdpPort, 9444);
	assert.equal(parseCdpPort(" 9444 "), 9444, "Whitespace wird getrimmt");
	// Bounds are inclusive
	assert.equal(parseCdpPort("1"), 1);
	assert.equal(parseCdpPort("65535"), 65535);
});

test("Port: 0 / 65536+ / Müll / leer → Default 9333", () => {
	for (const raw of ["0", "99999", "65536", "-1", "abc", "93.5", "", "   "]) {
		assert.equal(parseConfig({ GOOGLESEARCH_CDP_PORT: raw }).cdpPort, 9333, `Port=${JSON.stringify(raw)}`);
	}
	// Empty strings count like unset (readEnv), not like „Number('') = 0"
	assert.equal(parseCdpPort(undefined), 9333);
});

// ---------------------------------------------------------------------------
// Headless (opt-out semantics, exactly like the old stealth.ts pattern)
// ---------------------------------------------------------------------------

test("Headless: '0'/'false' (case-insensitiv) → false, sonst true", () => {
	assert.equal(parseConfig({ GOOGLESEARCH_HEADLESS: "0" }).headless, false);
	assert.equal(parseConfig({ GOOGLESEARCH_HEADLESS: "false" }).headless, false);
	assert.equal(parseConfig({ GOOGLESEARCH_HEADLESS: "FALSE" }).headless, false);
	assert.equal(parseConfig({ GOOGLESEARCH_HEADLESS: " 0 " }).headless, false, "Trim greift");
	assert.equal(parseConfig({ GOOGLESEARCH_HEADLESS: "1" }).headless, true);
	assert.equal(parseConfig({ GOOGLESEARCH_HEADLESS: "true" }).headless, true);
	assert.equal(parseConfig({ GOOGLESEARCH_HEADLESS: "müll" }).headless, true, "Müll bleibt Opt-out-Default true");
	assert.equal(parseConfig({ GOOGLESEARCH_HEADLESS: "" }).headless, true, "leer wie unset → Default true");
	assert.equal(parseHeadless(undefined), true);
});

// ---------------------------------------------------------------------------
// Home / Profile resolution
// ---------------------------------------------------------------------------

test("GOOGLESEARCH_HOME/PROFILE werden resolved; Ableitungen folgen", () => {
	const cfg = parseConfig({
		GOOGLESEARCH_HOME: "some/where/pkg",
		GOOGLESEARCH_PROFILE: "/tmp/gs-profile",
	});
	assert.equal(cfg.packageRoot, path.resolve("some/where/pkg"), "relativ → absolut resolved");
	assert.equal(cfg.profileDir, path.resolve("/tmp/gs-profile"), "absolut bleibt resolved (win-kompatibel)");
	assert.equal(cfg.cacheDir, path.join(path.resolve("some/where/pkg"), ".cache", "google"));
	assert.equal(cfg.artifactDir, path.join(path.resolve("some/where/pkg"), "test-artifacts"));

	// Profile default follows the (override) package root
	const cfg2 = parseConfig({ GOOGLESEARCH_HOME: path.join(REPO_ROOT, ".profile", "..") });
	assert.equal(cfg2.packageRoot, REPO_ROOT);
	assert.equal(cfg2.profileDir, path.join(REPO_ROOT, ".profile"));
});

// ---------------------------------------------------------------------------
// Module load: parity, freeze, cache-buster reload
// ---------------------------------------------------------------------------

test("config (Modul-Load): tief-gefroren und Parität mit parseConfig(process.env)", () => {
	assert.ok(Object.isFrozen(config), "config muss gefroren sein");
	assert.deepEqual({ ...config }, parseConfig(process.env));
	// Freeze write protection (sloppy-mode object → silent no-op, strict → throw)
	assert.throws(() => {
		(config as { cdpPort: number }).cdpPort = 1;
	}, /read only|cannot assign|readonly/i);
});

test("Env-Reload: Dynamic-Import mit Cache-Buster sieht geänderte process.env", async () => {
	const saved = process.env.GOOGLESEARCH_CDP_PORT;
	process.env.GOOGLESEARCH_CDP_PORT = "1234";
	try {
		// Query string ⇒ fresh module instance ⇒ module load re-parses the env.
		// Template specifier ⇒ TS types the import as any → narrow cast
		// onto the actually used module shape (parity with the original import).
		const mod = (await import(`../src/config.js?reload=${Date.now()}`)) as {
			config: typeof config;
		};
		assert.equal(mod.config.cdpPort, 1234);
		// The already-loaded `config` stays untouched (module-load semantics)
		// – the value is bound to the process env at the original import time.
	} finally {
		if (saved === undefined) delete process.env.GOOGLESEARCH_CDP_PORT;
		else process.env.GOOGLESEARCH_CDP_PORT = saved;
	}
});