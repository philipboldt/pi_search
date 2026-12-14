import { test } from "node:test";
import assert from "node:assert/strict";
import * as path from "node:path";
import { config, parseConfig, parseCdpPort, parseHeadless, DEFAULT_CDP_PORT } from "../src/config.js";

/**
 * Tests für die typisierte Konfiguration (src/config.ts).
 *
 * Strategie: config wird beim Modul-Load aus process.env geparst. Env-
 * Abhängigkeit bekommt man OHNE Reload-Trick nur über die exportierte
 * reine Funktion parseConfig(env) – der Hauptteil hier füttert sie
 * hermetisch mit Env-Objekten. Zwei Zusatztests prüfen das Modul selbst:
 *  - Parität + Freeze des exportierten `config`,
 *  - Env-Reload via Dynamic-Import mit Query-String-Cache-Buster
 *    (`../src/config.js?t=…`): Node/tsx behandelt jede Query als neues
 *    Modul, der Import parst process.env frisch.
 */

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

// ---------------------------------------------------------------------------
// Defaults ohne Env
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
// Port-Validierung
// ---------------------------------------------------------------------------

test("Port: gültige Werte gewinnen, Trim greift", () => {
	assert.equal(parseConfig({ GOOGLESEARCH_CDP_PORT: "1234" }).cdpPort, 1234);
	assert.equal(parseConfig({ GOOGLESEARCH_CDP_PORT: "9444" }).cdpPort, 9444);
	assert.equal(parseCdpPort(" 9444 "), 9444, "Whitespace wird getrimmt");
	// Grenzen sind inklusiv
	assert.equal(parseCdpPort("1"), 1);
	assert.equal(parseCdpPort("65535"), 65535);
});

test("Port: 0 / 65536+ / Müll / leer → Default 9333", () => {
	for (const raw of ["0", "99999", "65536", "-1", "abc", "93.5", "", "   "]) {
		assert.equal(parseConfig({ GOOGLESEARCH_CDP_PORT: raw }).cdpPort, 9333, `Port=${JSON.stringify(raw)}`);
	}
	// Leere Strings zählen wie unset (readEnv), nicht wie „Number('') = 0“
	assert.equal(parseCdpPort(undefined), 9333);
});

// ---------------------------------------------------------------------------
// Headless (Opt-out-Semantik, exakt wie das alte stealth.ts-Muster)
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
// Home / Profile Resolution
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

	// Profil-Default folgt dem (Override-)Paket-Root
	const cfg2 = parseConfig({ GOOGLESEARCH_HOME: path.join(REPO_ROOT, ".profile", "..") });
	assert.equal(cfg2.packageRoot, REPO_ROOT);
	assert.equal(cfg2.profileDir, path.join(REPO_ROOT, ".profile"));
});

// ---------------------------------------------------------------------------
// Modul-Load: Parität, Freeze, Cache-Buster-Reload
// ---------------------------------------------------------------------------

test("config (Modul-Load): tief-gefroren und Parität mit parseConfig(process.env)", () => {
	assert.ok(Object.isFrozen(config), "config muss gefroren sein");
	assert.deepEqual({ ...config }, parseConfig(process.env));
	// Freeze-Schreibschutz (sloppy-mode-Objekt → stiller No-op, strict → Throw)
	assert.throws(() => {
		(config as { cdpPort: number }).cdpPort = 1;
	}, /read only|cannot assign|readonly/i);
});

test("Env-Reload: Dynamic-Import mit Cache-Buster sieht geänderte process.env", async () => {
	const saved = process.env.GOOGLESEARCH_CDP_PORT;
	process.env.GOOGLESEARCH_CDP_PORT = "1234";
	try {
		// Query-String ⇒ fruge Modul-Instanz ⇒ Modul-Load parst die Env neu.
		// Template-Specifier ⇒ TS typisiert den Import als any → schmaler Cast
		// auf die tatsächlich genutzte Modul-Form (parity zum Original-Import).
		const mod = (await import(`../src/config.js?reload=${Date.now()}`)) as {
			config: typeof config;
		};
		assert.equal(mod.config.cdpPort, 1234);
		// Das schon geladene `config` bleibt unangetastet (Modul-Load-Semantik)
		// – der Wert hängt an der Prozess-Env zum Original-Importzeitpunkt.
	} finally {
		if (saved === undefined) delete process.env.GOOGLESEARCH_CDP_PORT;
		else process.env.GOOGLESEARCH_CDP_PORT = saved;
	}
});