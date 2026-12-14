import * as path from "node:path";
import { searchLog } from "./log.js";
import { ARTIFACT_DIR } from "./paths.js";
import { saveSnapshot } from "./persist.js";
import type { Page } from "playwright";

/**
 * Such-Diagnose (aus search.ts herausgezogen): Screenshot + URL/Text +
 * rohes HTML-Snapshot bei jedem Suchfehler. Darf den Originalfehler nie
 * verdecken (alles in try/catch).
 */
export async function saveDiagnostics(
	page: Page,
	err: unknown,
	query: string,
): Promise<void> {
	try {
		const fs = await import("node:fs");
		const dir = ARTIFACT_DIR;
		fs.mkdirSync(dir, { recursive: true });
		const stamp = new Date().toISOString().replace(/[:.]/g, "-");
		const html = await page.content().catch(() => "");
		if (html) {
			fs.writeFileSync(path.join(dir, `error-${stamp}.html`), html);
			// Zusätzlich als Snapshot ablegen, damit debug-dom/offline ihn findet.
			void saveSnapshot(query, html);
		}
		await page.screenshot({ path: path.join(dir, `error-${stamp}.png`), fullPage: false });
		fs.writeFileSync(
			path.join(dir, `error-${stamp}.txt`),
			`URL: ${page.url()}\nFehler: ${err instanceof Error ? err.message : String(err)}`,
		);
		searchLog(`[diagnose] Screenshot + URL in test-artifacts/ gespeichert (error-${stamp}.png)`);
	} catch {
		// Diagnose darf den Originalfehler nie verdecken
	}
}