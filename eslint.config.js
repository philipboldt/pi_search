import js from "@eslint/js";
import tseslint from "typescript-eslint";
import globals from "globals";

/**
 * Flat-ESLint-Config: JS + TypeScript (tsx-Quellen, incl. des erasable
 * TS in src/parserDom.ts, das per page.evaluate() serialisiert wird –
 * dort dürfen keine TS-Helper/Node-Globals rein, deshalb eigener Block).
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

	// Alle Quelldateien: JS-Grundregeln + TS-Regeln.
	js.configs.recommended,
	...tseslint.configs.recommended,

	{
		languageOptions: {
			ecmaVersion: 2024,
			globals: { ...globals.node },
		},
		rules: {
			"@typescript-eslint/no-unused-vars": [
				"error",
				{ argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
			],
			"@typescript-eslint/no-explicit-any": "warn",
			"no-empty": ["error", { allowEmptyCatch: true }],
		},
	},

	// Tests: node:test + Playwright, looser bei any (Diagnose-Skripte).
	{
		files: ["test/**/*.ts"],
		rules: {
			"@typescript-eslint/no-explicit-any": "off",
		},
	},

	// parserDom.ts: läuft im Browser (page.evaluate) – DOM-Globals,
	// kein Node, keine externen Referenzen.
	{
		files: ["src/parserDom.ts"],
		languageOptions: {
			globals: { ...globals.browser },
		},
		rules: {
			"@typescript-eslint/no-explicit-any": "off",
		},
	},
);