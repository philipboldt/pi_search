import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { upgradeSnapshot } from "../src/persist.js";
import type { SearchResponse } from "../src/types.js";

/**
 * S5: persist.upgradeSnapshot() upgrades a cached snapshot after the
 * /goto resolution — gotoHref results get the target URL +
 * resolvedVia "goto", /goto status notes are corrected and
 * "degraded" is set back to "ok" when nothing stays open.
 * Runs completely offline (temp file, no Google, no browser).
 */

/** Write snapshot JSON into a temp directory; return the path. */
async function writeTempSnapshot(response: SearchResponse): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "persist-upgrade-"));
	const jsonPath = path.join(dir, "2026-12-13T06-08-45.json");
	await fs.writeFile(jsonPath, JSON.stringify(response, null, 2), "utf8");
	return jsonPath;
}

test("upgradeSnapshot setzt Ziel-URLs + resolvedVia \"goto\"", async () => {
	const jsonPath = await writeTempSnapshot({
		query: "bundesliga tabelle",
		results: [
			{
				position: 1,
				title: "Tabelle",
				url: "https://www.google.com/url?q=goto-fallback",
				snippet: "…",
				resolvedVia: "cite",
				gotoHref: "/goto/abc",
			},
			{
				position: 2,
				title: "Direkt",
				url: "https://example.org/",
				snippet: "…",
				resolvedVia: "direct",
			},
		],
		aiSummary: null,
		searchedAt: new Date().toISOString(),
		source: "google",
	});

	const out = await upgradeSnapshot(jsonPath, { "/goto/abc": "https://kicker.de/tabelle" });

	assert.equal(out?.upgraded, 1);
	const upgraded = JSON.parse(await fs.readFile(jsonPath, "utf8")) as SearchResponse;
	// Fixtures with guaranteed order → index accesses covered.
	const r0 = upgraded.results[0]!;
	const r1 = upgraded.results[1]!;
	assert.equal(r0.url, "https://kicker.de/tabelle");
	assert.equal(r0.resolvedVia, "goto");
	// Non-goto result stays untouched.
	assert.equal(r1.url, "https://example.org/");
	assert.equal(r1.resolvedVia, "direct");
	// 2-space JSON like saveSnapshot.
	const raw = await fs.readFile(jsonPath, "utf8");
	assert.ok(raw.includes('\n  "query"'), "2-Space-Einrückung");
});

test("upgradeSnapshot korrigiert Notes + Level (alles aufgelöst → ok)", async () => {
	const jsonPath = await writeTempSnapshot({
		query: "bundesliga spieltag",
		results: [
			{
				position: 1,
				title: "A",
				url: "https://x.example/a",
				snippet: "…",
				resolvedVia: "cite",
				gotoHref: "/goto/1",
			},
			{
				position: 2,
				title: "B",
				url: "https://x.example/b",
				snippet: "…",
				resolvedVia: "cite",
				gotoHref: "/goto/2",
			},
		],
		aiSummary: null,
		searchedAt: new Date().toISOString(),
		source: "google",
		status: {
			level: "degraded",
			notes: ["2 /goto-URL(s) nicht auflösbar (cite-Fallback)", "1 Treffer ohne auflösbare URL verworfen"],
		},
	});

	const out = await upgradeSnapshot(
		jsonPath,
		new Map([
			["/goto/1", "https://ziel.example/1"],
			["/goto/2", "https://ziel.example/2"],
		]),
	);

	assert.equal(out?.upgraded, 2);
	const upgraded = JSON.parse(await fs.readFile(jsonPath, "utf8")) as SearchResponse;
	// Fixtures with guaranteed order → index accesses covered.
	assert.equal(upgraded.results[0]!.url, "https://ziel.example/1");
	assert.equal(upgraded.results[1]!.url, "https://ziel.example/2");
	// /goto note out, "Treffer ohne auflösbare URL" stays → stays degraded.
	assert.deepEqual(upgraded.status?.notes, ["1 Treffer ohne auflösbare URL verworfen"]);
	assert.equal(upgraded.status?.level, "degraded");
});

test("upgradeSnapshot setzt Level auf \"ok\", wenn nur /goto-Notes übrig waren", async () => {
	const jsonPath = await writeTempSnapshot({
		query: "bundesliga",
		results: [
			{
				position: 1,
				title: "A",
				url: "https://x.example/a",
				snippet: "…",
				resolvedVia: "cite",
				gotoHref: "/goto/1",
			},
		],
		aiSummary: null,
		searchedAt: new Date().toISOString(),
		source: "google",
		status: {
			level: "degraded",
			notes: ["1 /goto-URL(s) nicht auflösbar (cite-Fallback)"],
		},
	});

	const out = await upgradeSnapshot(jsonPath, { "/goto/1": "https://ziel.example/1" });

	assert.equal(out?.upgraded, 1);
	const upgraded = JSON.parse(await fs.readFile(jsonPath, "utf8")) as SearchResponse;
	assert.deepEqual(upgraded.status?.notes, []);
	assert.equal(upgraded.status?.level, "ok");
});

test("upgradeSnapshot behält offene /goto-Notes mit korrigierter Anzahl", async () => {
	const jsonPath = await writeTempSnapshot({
		query: "bundesliga",
		results: [
			{
				position: 1,
				title: "A",
				url: "https://x.example/a",
				snippet: "…",
				resolvedVia: "goto",
				gotoHref: "/goto/1",
			},
			{
				position: 2,
				title: "B",
				url: "https://x.example/b",
				snippet: "…",
				resolvedVia: "cite",
				gotoHref: "/goto/2",
			},
		],
		aiSummary: null,
		searchedAt: new Date().toISOString(),
		source: "google",
		status: {
			level: "degraded",
			notes: ["3 /goto-URL(s) nicht auflösbar (cite-Fallback)"],
		},
	});

	const out = await upgradeSnapshot(jsonPath, { "/goto/1": "https://ziel.example/1" });

	assert.equal(out?.upgraded, 1);
	const upgraded = JSON.parse(await fs.readFile(jsonPath, "utf8")) as SearchResponse;
	// Fixture with guaranteed order → index access covered.
	assert.equal(upgraded.results[0]!.url, "https://ziel.example/1");
	// Note rewritten with the remaining count, level stays degraded.
	assert.deepEqual(upgraded.status?.notes, ["1 /goto-URL(s) nicht auflösbar (cite-Fallback)"]);
	assert.equal(upgraded.status?.level, "degraded");
});

test("upgradeSnapshot schluckt Lesefehler (kaputter Pfad/JSON)", async () => {
	assert.equal(await upgradeSnapshot("/nonexistent/snapshot.json", new Map()), null);

	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "persist-upgrade-"));
	const badPath = path.join(dir, "kaputt.json");
	await fs.writeFile(badPath, "{ kein json", "utf8");
	assert.equal(await upgradeSnapshot(badPath, new Map()), null);
});