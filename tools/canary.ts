/**
 * Drift-Canary pro Engine (R13, Backlog C2-Quality): misst die fixe
 * Query-Batterie (3 Queries × relevante Engines) gegen die goldene
 * Baseline test-artifacts/canary-baseline.json und reportet
 * Struktur-Fingerprint-Drops + Top-URL-Change-Rate.
 *
 *   npm run canary [-- --update-baseline] [--json]
 *
 * Ablauf (Pattern tools/probe-bing-news.ts):
 *  1. Ein Page im Broker-Profil, pro Run die Ziel-URL direkt anfahren
 *    (consent.google.com-Umleitungen bekommt handleConsentPage),
 *    kurz lesen lassen (2,5 s) — wie ein Nutzer, der die Seite scannt.
 *  2. Fingerprints: Zählwerte der Engine-Selectoren
 *    (CANARY_SELECTORS in src/canary.ts) via einem eingebetteten
 *    Zähl-Kernel (scrubKernel, wie der Probe — tsx __name-Falle).
 *  3. Top-URLs: die Bestands-Extract-Kernels (src/parser.ts,
 *    src/ddgDom.ts, src/bingDom.ts, src/bingNewsDom.ts) — bereits
 *    node-side scrubte Exports, hier nur noch page.evaluate.
 *  4. Diff gegen die Baseline (diffSnapshots, rein — src/canary.ts):
 *    Alert, wenn ein Fingerprint < 50 % des Baseline-Werts fällt oder
 *    auf 0, oder der Run fehlgeschlägt. Exit-Code 1 bei Drift.
 *
 * Optionen:
 *   (keine)            Diff gegen die Baseline, Report auf stdout.
 *   --update-baseline  Nach dem Lauf die Baseline neu schreiben
 *                      (der Diff gegen die ALTEN Werte läuft trotzdem —
 *                      Drift acknowledgement mit vollem Report).
 *   --json             Der Diff-Report als JSON (Maschine/R14).
 *
 * Ohne Baseline-Datei: der Lauf wird als neue Baseline geschrieben
 * (Report-Hinweis, Exit-Code 0).
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { Page } from "playwright";
import { newPage, closeBrowser, handleConsentPage } from "../src/browser.js";
import { scrubKernel } from "../src/domKernel.js";
import { extractResultsFromDom } from "../src/parser.js";
import { extractDdgSerp } from "../src/ddgDom.js";
import { extractBingSerp } from "../src/bingDom.js";
import { extractBingNewsSerp } from "../src/bingNewsDom.js";
import {
	canaryRunPlan,
	diffSnapshots,
	isCanarySnapshot,
	renderCanaryReport,
} from "../src/canary.js";
import type { CanaryEngine, CanaryRunSpec, CanaryRunSnapshot, CanarySnapshot } from "../src/canary.js";

// ── CLI ─────────────────────────────────────────────────────────────────
let asJson = false;
let updateBaseline = false;
for (let i = 2; i < process.argv.length; i++) {
	const arg = process.argv[i];
	// noUncheckedIndexedAccess: die Schleifenbedingung deckt den Bereich nicht ab.
	if (arg === undefined) continue;
	if (arg === "--update-baseline") updateBaseline = true;
	else if (arg === "--json") asJson = true;
}

/** Pfad der Baseline-Datei (repo-verankernd, nicht cwd-abhängig). */
const BASELINE_FILE = fileURLToPath(new URL("../test-artifacts/canary-baseline.json", import.meta.url));

// ── Fingerprint-Kernel ──────────────────────────────────────────────────
// Struktur-DOM-Form für den Zähl-Kernel (Shadowing des Ambient-Bridges —
// wie tools/probe-bing-news.ts; das tsconfig hat kein lib.dom). Der
// Beleg bleibt node-side unbenuzt: der Kernel referenziert `document`
// nur als Quelltext (page.evaluate-Serialisierung in den Browser).
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- nur im Kernel-Quelltext referenziert (s. Kommentar).
declare const document: {
	querySelectorAll(selector: string): unknown[];
};

/**
 * Kernel-Quelle für die Fingerprint-Zählung: die Selectoren wandern als
 * JSON-Literal in den Quelltext (keine evaluate-Argumente, keine
 * Module-Scope-Referenzen — Kontrakt aus src/domKernel.ts).
 */
function fingerprintKernelSource(selectors: readonly string[]): string {
	return (
		`() => { const sels = ${JSON.stringify([...selectors])}; const out = {}; ` +
		`for (const s of sels) { out[s] = document.querySelectorAll(s).length; } return out; }`
	);
}

// ── Top-URL-Kernels (Bestands-Extrakte, node-side bereits scrubbed) ───
/** Ergebnis-Form, gegen die alle vier Kernel strukturell passen. */
interface KernelExtract {
	results: { url: string }[];
	stats?: { canary?: string };
}

const KERNELS: Record<CanaryEngine, () => KernelExtract | Promise<KernelExtract>> = {
	google: extractResultsFromDom,
	duckduckgo: extractDdgSerp,
	bing: extractBingSerp,
	"bing-news": extractBingNewsSerp,
};

/** Anzahl Top-URLs pro Run (wie der Stats-Top-Block: 5). */
const TOP_URL_COUNT = 5;

/** Ein Run messen: Navigation + Fingerprint-Kernel + Top-URL-Kernel.
 * Leer-Läufe (Turnstile-Wall/DDG-202/captcha): einmal 4 s warten und
 * erneut messen — der Retry fängt die transienten Wände, der zweite
 *Miss bleibt als Drift-Signal im Report stehen. */
async function measureRun(page: Page, run: CanaryRunSpec): Promise<CanaryRunSnapshot> {
	const first = await measureOnce(page, run);
	const hits = Object.values(first.fingerprints).reduce((sum, n) => sum + n, 0);
	if (first.error === undefined && first.resultCount === 0 && hits === 0) {
		console.error(`[canary] ${run.key}: leer (Wall?) — Retry in 4 s`);
		await page.waitForTimeout(4_000);
		return await measureOnce(page, run);
	}
	return first;
}

/** Ein einzelner Messversuch (ohne Retry). */
async function measureOnce(page: Page, run: CanaryRunSpec): Promise<CanaryRunSnapshot> {
	try {
		await page.goto(run.url, { waitUntil: "domcontentloaded", timeout: 30_000 });
		// Consent-Umleitung (kaltes Profil) — wie im Runner abfangen.
		if (page.url().includes("consent.google.com")) {
			await handleConsentPage(page);
		}
		await page.waitForTimeout(2_500);

		const fingerprints = await page.evaluate(
			scrubKernel<() => Record<string, number>>(fingerprintKernelSource(run.selectors)),
		);
		const extract = await page.evaluate(KERNELS[run.engine]);
		const topUrls = extract.results
			.map((r) => r.url)
			.filter((u) => /^https?:/i.test(u))
			.slice(0, TOP_URL_COUNT);

		const snapshot: CanaryRunSnapshot = {
			queryId: run.queryId,
			engine: run.engine,
			url: run.url,
			fingerprints,
			topUrls,
			resultCount: extract.results.length,
			...(extract.stats?.canary !== undefined ? { canary: extract.stats.canary } : {}),
		};
		return snapshot;
	} catch (err) {
		return {
			queryId: run.queryId,
			engine: run.engine,
			url: run.url,
			fingerprints: {},
			topUrls: [],
			resultCount: 0,
			error: err instanceof Error ? err.message : String(err),
		};
	}
}

// ── Baseline-IO ─────────────────────────────────────────────────────────

/** Baseline lesen; korrupt/fehlend → null (wie stats.ts: nie abort). */
async function readBaseline(): Promise<CanarySnapshot | null> {
	try {
		const parsed: unknown = JSON.parse(await fs.readFile(BASELINE_FILE, "utf8"));
		return isCanarySnapshot(parsed) ? parsed : null;
	} catch {
		return null;
	}
}

/** Baseline schreiben (Verzeichnis sicherheitshalber anlegen). */
async function writeBaseline(snapshot: CanarySnapshot): Promise<void> {
	await fs.mkdir(path.dirname(BASELINE_FILE), { recursive: true });
	await fs.writeFile(BASELINE_FILE, `${JSON.stringify(snapshot, null, 2)}\n`, "utf8");
}

// ── Main ────────────────────────────────────────────────────────────────
const baseline = await readBaseline();
const plan = canaryRunPlan();
const page = await newPage();
const runs: Record<string, CanaryRunSnapshot> = {};
try {
	for (const run of plan) {
		console.error(`[canary] ${run.key} …`);
		runs[run.key] = await measureRun(page, run);
		const snap = runs[run.key]!;
		console.error(
			snap.error !== undefined
				? `[canary] ${run.key}: FEHLER (${snap.error})`
				: `[canary] ${run.key}: ${JSON.stringify(snap.fingerprints)} · ${String(snap.resultCount)} Treffer`,
		);
	}
} finally {
	await page.close().catch(() => {});
	await closeBrowser();
}

const current: CanarySnapshot = { generatedAt: new Date().toISOString(), runs };

if (baseline === null || updateBaseline) {
	await writeBaseline(current);
}

if (baseline === null) {
	// Erster Lauf: die Messung WIRD die Baseline (Exit 0).
	console.log(
		`[canary] keine Baseline vorhanden — ${BASELINE_FILE} neu geschrieben ` +
			`(${String(plan.length)} Runs). Nächster Lauf diffed dagegen.`,
	);
} else {
	const report = diffSnapshots(baseline, current);
	console.log(asJson ? JSON.stringify(report, null, 2) : renderCanaryReport(report));
	if (updateBaseline) {
		console.log(`[canary] Baseline aktualisiert: ${BASELINE_FILE}`);
	}
	process.exitCode = report.drift ? 1 : 0;
}