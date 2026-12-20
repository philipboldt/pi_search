import js from "@eslint/js";
import tseslint from "typescript-eslint";
import globals from "globals";

/**
 * Flat-ESLint-Config (R5): type-aware recommendedTypeChecked via
 * projectService.
 *
 * Blöcke:
 *  - Parser-Optionen für ALLE Projekt-TS-Dateien (src/tools/test).
 *  - src + tools: recommendedTypeChecked, no-explicit-any = error.
 *    Bewusst NICHT strictTypeChecked (Probelauf R5): 80 Errors, davon 55×
 *    restrict-template-expressions (Log-/Assert-Nachrichten interpolieren
 *    bewusst numbers/booleans) + 10× no-non-null-assertion — Fallout
 *    unverhältnismäßig groß; strict-boolean-expressions kommt mit dazu.
 *    Re-evaluierung erst nach R7 (Polish-Pass).
 *  - test-Dateien mit Endung .test.ts: recommendedTypeChecked (Tests sind
 *    typisiert), any bleibt locker (Fixture-Casts, Diagnose).
 *  - test-Rest (Diagnose-Skripte live/offline/debug-dom): nur syntaktisches
 *    recommended (bleiben locker).
 *  - .pi/extensions: Pi-Extension-Quellen (S4/V4 typgeprüft via
 *    tsconfig.extension.json, in `npm run typecheck` verdrahtet), liegen
 *    aber NICHT im Haupt-Programm (tsconfig.json excluded .pi) — der
 *    projectService sucht pro Datei nur das nächstliegende tsconfig.json
 *    und findet tsconfig.extension.json nicht (kein Per-File-Mapping;
 *    defaultProject gilt NUR für Dateien ohne Projekt). Kompromiss:
 *    explizites `project: ["./tsconfig.extension.json"]` +
 *    recommendedTypeChecked (programm-basiertes Type-Aware-Parsing).
 *    Fällt diese Variante je weg, auf syntaktisches recommended
 *    zurückfallen (V4-Entscheidung, dokumentiert).
 *  - src/parserDom.ts: läuft im Browser via page.evaluate → Browser-Globals,
 *    any locker. no-unnecessary-condition bleibt bewusst AN: tote Conditions
 *    sind dort genauso Bugs wie in Node-Code; DOM-Typen sind korrekt
 *    typisiert, daher keine systematische Falsch-Positiv-Klasse.
 */
export default tseslint.config(
	{
		ignores: [
			"node_modules/**",
			".profile/**",
			".cache/**",
			"test-artifacts/**",
			"eslint.config.js",
		],
	},

	js.configs.recommended,

	// Type-Aware-Parser-Optionen für alle tsconfig-Gebildeten Quellen.
	{
		files: ["src/**/*.ts", "tools/**/*.ts", "test/**/*.ts"],
		languageOptions: {
			ecmaVersion: 2024,
			parserOptions: {
				projectService: true,
				tsconfigRootDir: import.meta.dirname,
			},
		},
	},

	// src/** + tools/**: volles type-aware Programm.
	{
		files: ["src/**/*.ts", "tools/**/*.ts"],
		extends: [tseslint.configs.recommendedTypeChecked],
		rules: {
			"@typescript-eslint/no-unused-vars": [
				"error",
				{ argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
			],
			"@typescript-eslint/no-explicit-any": "error",
			"no-empty": ["error", { allowEmptyCatch: true }],
		},
	},

	// Tooling-Skripte (.mjs, außerhalb des tsconfig-Programms): reines Node-
	// JS (z. B. tools/watch-agent.mjs) → Node-Globals, any/unused locker mit
	// _-Konvention wie in den TS-Blöcken.
	{
		files: ["tools/**/*.mjs"],
		languageOptions: {
			ecmaVersion: 2024,
			globals: { ...globals.node },
		},
		rules: {
			"no-unused-vars": [
				"error",
				{ argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
			],
		},
	},

	// Diagnose-Skripte (test/live.ts, test/offline.ts, test/debug-dom.ts):
	// syntaktisches recommended, any locker.
	{
		files: ["test/**/*.ts"],
		extends: [tseslint.configs.recommended],
		rules: {
			"@typescript-eslint/no-unused-vars": [
				"error",
				{ argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
			],
			"@typescript-eslint/no-explicit-any": "off",
			"no-empty": ["error", { allowEmptyCatch: true }],
		},
	},

	// Echte Tests: typisiert → auch type-aware, any locker.
	{
		files: ["test/**/*.test.ts"],
		extends: [tseslint.configs.recommendedTypeChecked],
		rules: {
			"@typescript-eslint/no-unused-vars": [
				"error",
				{ argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
			],
			"@typescript-eslint/no-explicit-any": "off",
			"no-empty": ["error", { allowEmptyCatch: true }],
			// node:test: top-level test()-Aufrufe geben eine Promise zurück,
			// die der RUNNER abarbeitet (Registrierung ist fire-and-forget per
			// Design). Alle Floats in *.test.ts sind genau diese Aufrufe —
			// sonst wären 36 `void`-Präfixe reines Rauschen.
			"@typescript-eslint/no-floating-promises": "off",
		},
	},

	// Pi-Extension: typgeprüft via tsconfig.extension.json (S4/V4), aber
	// außerhalb des Haupt-Programms → projectService findet die Datei nicht
	// (es sucht nur tsconfig.json). daher explizites `project` auf
	// tsconfig.extension.json (programm-basiert) + type-aware Regeln —
	// siehe Kompromiss-Kommentar im Config-Kopf.
	{
		files: [".pi/**/*.ts"],
		extends: [tseslint.configs.recommendedTypeChecked],
		languageOptions: {
			 ecmaVersion: 2024,
			parserOptions: {
				project: ["./tsconfig.extension.json"],
				tsconfigRootDir: import.meta.dirname,
			},
		},
		rules: {
			"@typescript-eslint/no-unused-vars": [
				"error",
				{ argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
			],
			"@typescript-eslint/no-explicit-any": "error",
			"no-empty": ["error", { allowEmptyCatch: true }],
		},
	},

	// parserDom.ts: läuft im Browser (page.evaluate) – DOM-Globals, kein
	// Node, keine externen Referenzen.
	{
		files: ["src/parserDom.ts"],
		languageOptions: {
			globals: { ...globals.browser },
		},
		rules: {
			"@typescript-eslint/no-explicit-any": "off",
		},
	},

	// ddgDom.ts: DDG-Gegenstück zu parserDom.ts – ebenfalls page.evaluate-
	// Kernel (Browser-Globals, any locker).
	{
		files: ["src/ddgDom.ts"],
		languageOptions: {
			globals: { ...globals.browser },
		},
		rules: {
			"@typescript-eslint/no-explicit-any": "off",
		},
	},

	// ddgAiDom.ts: DDG-AI-Kernel (DuckAssist + Duck.ai) – ebenfalls
	// page.evaluate-Kernel (Browser-Globals, any locker).
	{
		files: ["src/ddgAiDom.ts"],
		languageOptions: {
			globals: { ...globals.browser },
		},
		rules: {
			"@typescript-eslint/no-explicit-any": "off",
		},
	},
);