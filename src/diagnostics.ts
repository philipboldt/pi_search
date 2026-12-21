import * as path from "node:path";
import { searchLog } from "./log.js";
import { ARTIFACT_DIR } from "./paths.js";
import { saveSnapshot } from "./persist.js";
import type { Page } from "playwright";

/**
 * Search diagnostics (extracted from search.ts): screenshot + URL/text +
 * raw HTML snapshot on every search failure. Must never mask the
 * original error (everything in try/catch).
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
			// Also save as a snapshot so debug-dom/offline can find it.
			void saveSnapshot(query, html);
		}
		await page.screenshot({ path: path.join(dir, `error-${stamp}.png`), fullPage: false });
		fs.writeFileSync(
			path.join(dir, `error-${stamp}.txt`),
			`URL: ${page.url()}\nFehler: ${err instanceof Error ? err.message : String(err)}`,
		);
		searchLog(`[diagnose] Screenshot + URL in test-artifacts/ gespeichert (error-${stamp}.png)`);
	} catch {
		// Diagnostics must never mask the original error
	}
}