/**
 * Drift-Canary pro Engine (R13, Backlog C2-Quality): feste Query-Batterie +
 * Struktur-Fingerprints pro Engine + Top-URL-Diff gegen eine goldene
 * Baseline. Extendet den Google-only-Selector-Canary (R3, parserDom.ts)
 * auf alle Engines — ein Fingerprint-Drop ist das Früh-Signal, BEVOR
 * Nutzer leere SERPs bemerken.
 *
 * Aufbau:
 *  - CANARY_QUERIES / canaryRunPlan(): die fixe Batterie (3 Queries ×
 *    die Relevanten Engines). Google läuft für alle Queries, DDG ebenso,
 *    Bing als Web-Vertical für EN-Docs/DE-Lokal und als News-Vertical
 *    für DE-News — so kommen li.b_algo UND div.news-card als
 *    Fingerprints über die Bühne.
 *  - Fingerprints sind reine Zählwerte (document.querySelectorAll …
 *    .length) je Engine-Selector; der Browser-Teil (tools/canary.ts)
 *    misst sie und liefert pro Run die Top-URLs der bestehenden
 *    Extract-Kernels (parser.ts / ddgDom.ts / bingDom.ts / bingNewsDom.ts).
 *  - Die Baseline liegt als JSON unter test-artifacts/canary-baseline.json
 *    (committed; --update-baseline schreibt sie neu).
 *  - diffSnapshots() + renderCanaryReport() sind REINE Funktionen
 *    (test/canary.test.ts): Alert, wenn ein Fingerprint < 50 % des
 *    Baseline-Werts fällt oder auf 0; Exit-Code != 0 bei Drift-Alert.
 *
 * Browser/Kernel-Konventionen (warum tools/canary.ts die Kernels nur
 * fertige Exports bekommt): src/domKernel.ts.
 */
import { buildSearchUrl } from "./navigate.js";

// ---------------------------------------------------------------------------
// Batterie
// ---------------------------------------------------------------------------

/** Canary-Engine-ID: EngineId (types.ts) plus das Bing-News-Vertical. */
export type CanaryEngine = "google" | "duckduckgo" | "bing" | "bing-news";

/** Eine Query der fixesen Batterie. */
export interface CanaryQuery {
	/** Stabiler Identifier (Baseline-Key-Teil). */
	id: string;
	/** Die Suchanfrage selbst. */
	query: string;
	/** Sprach-/Markt-Hinweis (hl für Google, mkt/setlang für Bing). */
	hl: "de" | "en";
}

/**
 * Die fixe Query-Batterie: DE-News, EN-Docs, DE-Lokal — bewusst drei
 * unterschiedliche SERP-Formen (Nachrichten-Mix, technische Doku-Treffer,
 * Local-Intent mit Knowledge-Panel-Anteil), damit ein Layout-Drift nicht
 * an einer einzigen Query-Singularität hängen bleibt.
 */
export const CANARY_QUERIES: readonly CanaryQuery[] = [
	{ id: "de-news", query: "Volkswagen Nachrichten", hl: "de" },
	{ id: "en-docs", query: "playwright browser automation", hl: "en" },
	{ id: "de-lokal", query: "Wetter Hamburg", hl: "de" },
];

/** Fingerprint-Selectoren je Engine (Zählwerte im DOM). */
export const CANARY_SELECTORS: Record<CanaryEngine, readonly string[]> = {
	google: ["div.g", "div.yuRUbf", "#rso"],
	duckduckgo: [".result", ".result__body", "a.result__a"],
	bing: ["li.b_algo"],
	"bing-news": ["div.news-card"],
};

/** Ein geplanter Engine-Run (Query × Engine) mit Ziel-URL + Selectoren. */
export interface CanaryRunSpec {
	/** Stabiler Report-Key: `${queryId}|${engine}`. */
	key: string;
	queryId: string;
	engine: CanaryEngine;
	query: string;
	hl: string;
	url: string;
	selectors: readonly string[];
}

/** Bing mkt/setlang aus hl (Ableitung wie bing.ts marketOf, nur de/en). */
function bingMkt(hl: "de" | "en"): { mkt: string; setlang: string } {
	return hl === "en" ? { mkt: "en-US", setlang: "en" } : { mkt: "de-DE", setlang: "de" };
}

/** Google-Ziel-URL (buildSearchUrl, SSOT navigate.ts). */
function googleUrl(q: CanaryQuery): string {
	return buildSearchUrl(q.query, q.hl);
}

/** DDG-Ziel-URL (html-Endpoint, SSOT duckduckgo.ts). */
function ddgUrl(q: CanaryQuery): string {
	return `https://html.duckduckgo.com/html/?q=${encodeURIComponent(q.query)}`;
}

/** Bing-Web-SERP-URL (SSOT bing.ts: count=30 als Turnstile-Bypass). */
function bingWebUrl(q: CanaryQuery): string {
	const { mkt, setlang } = bingMkt(q.hl);
	return `https://www.bing.com/search?q=${encodeURIComponent(q.query)}&count=30&mkt=${mkt}&setlang=${setlang}`;
}

/** Bing-News-Vertical-URL (SSOT bingNewsDom.ts). */
function bingNewsUrl(q: CanaryQuery): string {
	const { mkt, setlang } = bingMkt(q.hl);
	return `https://www.bing.com/news/search?q=${encodeURIComponent(q.query)}&count=30&mkt=${mkt}&setlang=${setlang}`;
}

/**
 * Der fixe Run-Plan: pro Query google + duckduckgo; Bing als News-
 * Vertical für DE-News, sonst als Web-Vertical. 9 Runs total.
 */
export function canaryRunPlan(): CanaryRunSpec[] {
	const plan: CanaryRunSpec[] = [];
	for (const q of CANARY_QUERIES) {
		const engines: CanaryEngine[] = ["google", "duckduckgo", q.id === "de-news" ? "bing-news" : "bing"];
		for (const engine of engines) {
			const url =
				engine === "google" ? googleUrl(q)
				: engine === "duckduckgo" ? ddgUrl(q)
				: engine === "bing-news" ? bingNewsUrl(q)
				: bingWebUrl(q);
			plan.push({
				key: `${q.id}|${engine}`,
				queryId: q.id,
				engine,
				query: q.query,
				hl: q.hl,
				url,
				selectors: CANARY_SELECTORS[engine],
			});
		}
	}
	return plan;
}

// ---------------------------------------------------------------------------
// Snapshot-Form (Baseline-Datei + Live-Run)
// ---------------------------------------------------------------------------

/**
 * Ein gemessener Engine-Run. topUrls: die Top-5-Ziel-URLs des
 * Extract-Kernels (Dedupe/Reihenfolge wie im Runner); error: gesetzt,
 * wenn Navigation/Kernel der Run umgekippt ist (dann Alert im Diff).
 */
export interface CanaryRunSnapshot {
	queryId: string;
	engine: CanaryEngine;
	url: string;
	/** Selector → Count (document.querySelectorAll(...).length). */
	fingerprints: Record<string, number>;
	/** Top-URLs (max. 5, nur http(s)-Treffer). */
	topUrls: string[];
	/** Anzahl Results aus dem Kernel (vor Top-URL-Kappung). */
	resultCount: number;
	/** Kernel-Stats-Canary ("ok"/"drift"), falls der Kernel-reportet. */
	canary?: string | undefined;
	/** Fehlermeldung des Runs (fehlgeschlagen ⇒ Drift-Alert im Diff). */
	error?: string | undefined;
}

/** Der ganze Canary-Stand: Snapshot-Zeitstempel + Runs nach Key. */
export interface CanarySnapshot {
	generatedAt: string;
	runs: Record<string, CanaryRunSnapshot>;
}

/** Shape-Guard für die Baseline-Datei (handkorrupt → „keine Baseline"). */
export function isCanarySnapshot(value: unknown): value is CanarySnapshot {
	if (typeof value !== "object" || value === null) return false;
	const v = value as Record<string, unknown>;
	return typeof v["generatedAt"] === "string" && typeof v["runs"] === "object" && v["runs"] !== null;
}

// ---------------------------------------------------------------------------
// Diff (rein — test/canary.test.ts)
// ---------------------------------------------------------------------------

/**
 * Alert-Schwelle: fällt ein Fingerprint unter 50 % des Baseline-Werts
 * (oder auf 0), gilt der Run als Drift. Baseline 0 bleibt ohne
 * Raten-Signal (neue Struktur → nur Notiz).
 */
export const FINGERPRINT_ALERT_RATIO = 0.5;

/** Ein Fingerprint-Vergleich (Baseline vs. aktuell). */
export interface FingerprintDiff {
	selector: string;
	baseline: number;
	current: number;
	/** current/baseline (null, wenn Baseline 0 → kein Raten-Signal). */
	ratio: number | null;
	/** true bei Drift (current < FINGERPRINT_ALERT_RATIO × baseline). */
	alert: boolean;
}

/** Der Diff eines Engine-Runs. */
export interface RunDiff {
	key: string;
	queryId: string;
	engine: CanaryEngine;
	fingerprints: FingerprintDiff[];
	/** Menschlich lesbare Alert-Texte (leer = kein Drift im Run). */
	alerts: string[];
	/** Notizen ohne Alert-Gewicht (fehlende Baseline, neue Selectoren,…). */
	notes: string[];
	/**
	 * Top-URL-Change-Rate: Jaccard-Distanz der Top-URL-Mengen
	 * (0 = identisch, 1 = vollständig getauscht); null, wenn auf
	 * keiner Seite URLs vorlagen bzw. der Run fehlgeschlagen ist.
	 */
	urlChangeRate: number | null;
}

/** Der ganze Diff-Report (auch das --json-Format von tools/canary.ts). */
export interface CanaryDiffReport {
	generatedAt: string;
	baselineGeneratedAt: string | undefined;
	/** Runs in Plan-Reihenfolge (plus Zusatz-Keys hinten dran). */
	runs: RunDiff[];
	alertCount: number;
	/** alertCount > 0 — treibt den Exit-Code von tools/canary.ts. */
	drift: boolean;
}

/**
 * Top-URL-Change-Rate als Jaccard-Distanz zweier URL-Mengen.
 * Beide leer → null (kein Signal).
 */
export function urlChangeRate(a: readonly string[], b: readonly string[]): number | null {
	const setA = new Set(a);
	const setB = new Set(b);
	const union = new Set([...setA, ...setB]);
	if (union.size === 0) return null;
	let intersection = 0;
	for (const url of setA) {
		if (setB.has(url)) intersection++;
	}
	return (union.size - intersection) / union.size;
}

/** Ein Fingerprint-Paar → FingerprintDiff (Alert-Schwelle inklusive). */
function diffFingerprint(selector: string, baseline: number, current: number): FingerprintDiff {
	const ratio = baseline > 0 ? current / baseline : null;
	return {
		selector,
		baseline,
		current,
		ratio,
		alert: baseline > 0 && current < FINGERPRINT_ALERT_RATIO * baseline,
	};
}

/** Prozent-Format für Alert-Texte („40 %", Ganzzahl). */
function pctOfRatio(ratio: number): string {
	return `${Math.round(ratio * 100)} %`;
}

/**
 * Diff.current gegen Baseline: pro Run die Fingerprint-Vergleiche,
 * Alert-Texte, Notizen und die Top-URL-Change-Rate. Runs ohne
 * Baseline-Pendant → Notiz (kein Alert — die Baseline darf kleiner
 * sein); Baseline-Runs ohne aktuelles Pendant → ebenfalls Notiz.
 */
export function diffSnapshots(baseline: CanarySnapshot, current: CanarySnapshot): CanaryDiffReport {
	const planKeys = canaryRunPlan().map((run) => run.key);
	const keys = [
		...planKeys.filter((key) => current.runs[key] !== undefined),
		...Object.keys(current.runs).filter((key) => !planKeys.includes(key)),
	];

	const runs: RunDiff[] = [];
	for (const key of keys) {
		const cur = current.runs[key]!; // key came from Object.keys/plan.
		const base = baseline.runs[key];
		const run: RunDiff = {
			key,
			queryId: cur.queryId,
			engine: cur.engine,
			fingerprints: [],
			alerts: [],
			notes: [],
			urlChangeRate: null,
		};

		if (base === undefined) {
			run.notes.push("kein Baseline-Lauf – nur dokumentiert");
			runs.push(run);
			continue;
		}

		if (cur.error !== undefined) {
			// Fehlgeschlagener Run ist per se Drift-Signal (Wall/Captcha/Navigation).
			run.alerts.push(`Engine-Run fehlgeschlagen: ${cur.error}`);
			runs.push(run);
			continue;
		}

		for (const [selector, baselineValue] of Object.entries(base.fingerprints)) {
			const currentValue = cur.fingerprints[selector] ?? 0;
			const diff = diffFingerprint(selector, baselineValue, currentValue);
			run.fingerprints.push(diff);
			if (diff.alert) {
				run.alerts.push(
					`${selector}: ${baselineValue} → ${currentValue} ` +
						`(${diff.ratio !== null ? pctOfRatio(diff.ratio) : "?"} der Baseline)`,
				);
			} else if (baselineValue === 0 && currentValue > 0) {
				run.notes.push(`${selector}: 0 → ${currentValue} (strukturell neu)`);
			}
		}
		// Defensive: Selectoren nur im aktuellen Run (Baseline älter).
		for (const [selector, currentValue] of Object.entries(cur.fingerprints)) {
			if (base.fingerprints[selector] === undefined && currentValue > 0) {
				run.notes.push(`${selector}: 0 → ${currentValue} (neu im Fingerprint-Set)`);
			}
		}

		run.urlChangeRate = urlChangeRate(base.topUrls, cur.topUrls);
		runs.push(run);
	}

	// Baseline-Runs, die im aktuellen Stand fehlen (Query geworden/
	// entfallen) — Notiz, damit der Report nicht still schweigt.
	for (const key of Object.keys(baseline.runs)) {
		if (current.runs[key] === undefined) {
			const base = baseline.runs[key]!;
			runs.push({
				key,
				queryId: base.queryId,
				engine: base.engine,
				fingerprints: [],
				alerts: [],
				notes: ["nur in der Baseline – im Live-Run nicht gemessen"],
				urlChangeRate: null,
			});
		}
	}

	const alertCount = runs.reduce((sum, run) => sum + run.alerts.length, 0);
	return {
		generatedAt: current.generatedAt,
		baselineGeneratedAt: baseline.generatedAt,
		runs,
		alertCount,
		drift: alertCount > 0,
	};
}

// ---------------------------------------------------------------------------
// Report-Rendering (rein)
// ---------------------------------------------------------------------------

/** Den Diff-Report für die Konsole rendern (deutsch, Stil tools/stats.ts). */
export function renderCanaryReport(report: CanaryDiffReport): string {
	const out: string[] = [];
	out.push("pi_search – Drift-Canary (R13)");
	out.push(
		`  Baseline: ${report.baselineGeneratedAt ?? "unbekannt"}  ·  ` +
			`Lauf: ${report.generatedAt}`,
	);
	out.push("", `${report.runs.length} Engine-Runs:`);
	for (const run of report.runs) {
		const fps = run.fingerprints
			.map((f) => `${f.selector} ${f.current}/${f.baseline}${f.alert ? " ⚠" : ""}`)
			.join("  ");
		const rate = run.urlChangeRate === null ? "–" : pctOfRatio(run.urlChangeRate);
		out.push(`  ${run.key.padEnd(24)} ${fps}`);
		out.push(`  ${"".padEnd(24)} Top-URL-Change-Rate: ${rate}`);
		for (const alert of run.alerts) out.push(`  ${"".padEnd(24)} ⚠ ${alert}`);
		for (const note of run.notes) out.push(`  ${"".padEnd(24)} · ${note}`);
	}
	out.push(
		"",
		report.drift
			? `DRIFT — ${String(report.alertCount)} Alert(s) (Exit-Code 1)`
			: "kein Drift — alle Fingerprints im Korridor",
	);
	return out.join("\n");
}