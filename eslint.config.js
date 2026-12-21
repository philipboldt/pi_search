import js from "@eslint/js";
import tseslint from "typescript-eslint";
import globals from "globals";

/**
 * Flat ESLint config (R5): type-aware recommendedTypeChecked via
 * projectService.
 *
 * Blocks:
 *  - Parser options for ALL project TS files (src/tools/test).
 *  - src + tools: recommendedTypeChecked, no-explicit-any = error.
 *    Deliberately NOT strictTypeChecked (trial run R5): 80 errors, of which 55×
 *    restrict-template-expressions (log/assert messages deliberately interpolate
 *    numbers/booleans) + 10× no-non-null-assertion — fallout
 *    disproportionately large; strict-boolean-expressions comes along too.
 *    Re-evaluation only after R7 (polish pass).
 *  - test files ending in .test.ts: recommendedTypeChecked (tests are
 *    typed), any stays loose (fixture casts, diagnostics).
 *  - test remainder (diagnostic scripts live/offline/debug-dom): only syntactic
 *    recommended (stay loose).
 *  - .pi/extensions: Pi extension sources (S4/V4 typechecked via
 *    tsconfig.extension.json, wired into `npm run typecheck`), but they
 *    do NOT live in the main program (tsconfig.json excludes .pi) — the
 *    projectService looks per file only for the nearest tsconfig.json
 *    and doesn't find tsconfig.extension.json (no per-file mapping;
 *    defaultProject applies ONLY to files without a project). Compromise:
 *    explicit `project: ["./tsconfig.extension.json"]` +
 *    recommendedTypeChecked (program-based type-aware parsing).
 *    If this variant ever falls away, fall back to syntactic
 *    recommended (V4 decision, documented).
 *  - src/parserDom.ts: runs in the browser via page.evaluate → browser globals,
 *    any loose. no-unnecessary-condition deliberately stays ON: dead conditions
 *    are bugs there just as in Node code; DOM types are correctly
 *    typed, hence no systematic false-positive class.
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

	// Type-aware parser options for all tsconfig-covered sources.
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

	// src/** + tools/**: full type-aware program.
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

	// Tooling scripts (.mjs, outside the tsconfig program): plain Node
	// JS (e.g. tools/watch-agent.mjs) → Node globals, any/unused loose with
	// the _ convention as in the TS blocks.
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

	// Diagnostic scripts (test/live.ts, test/offline.ts, test/debug-dom.ts):
	// syntactic recommended, any loose.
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

	// Real tests: typed → also type-aware, any loose.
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
			// node:test: top-level test() calls return a promise
			// that the RUNNER processes (registration is fire-and-forget per
			// design). All floats in *.test.ts are exactly those calls —
			// otherwise 36 `void` prefixes would be pure noise.
			"@typescript-eslint/no-floating-promises": "off",
		},
	},

	// Pi extension: typechecked via tsconfig.extension.json (S4/V4), but
	// outside the main program → projectService doesn't find the file
	// (it looks only for tsconfig.json). hence explicit `project` on
	// tsconfig.extension.json (program-based) + type-aware rules —
	// see the compromise comment in the config header.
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

	// parserDom.ts: runs in the browser (page.evaluate) – DOM globals, no
	// Node, no external references.
	{
		files: ["src/parserDom.ts"],
		languageOptions: {
			globals: { ...globals.browser },
		},
		rules: {
			"@typescript-eslint/no-explicit-any": "off",
		},
	},

	// ddgDom.ts: DDG counterpart to parserDom.ts – also a page.evaluate
	// kernel (browser globals, any loose).
	{
		files: ["src/ddgDom.ts"],
		languageOptions: {
			globals: { ...globals.browser },
		},
		rules: {
			"@typescript-eslint/no-explicit-any": "off",
		},
	},

	// ddgAiDom.ts: DDG AI kernel (DuckAssist + Duck.ai) – also a
	// page.evaluate kernel (browser globals, any loose).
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