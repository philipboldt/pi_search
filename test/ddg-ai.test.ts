/**
 * DDG-AI kernel tests (step B1, plan-bing-ddg-ai.md): the
 * page.evaluate kernels extractDdgAiAnswer + poll kernels against
 * stored fixtures — headless Chromium + file:// navigation, no
 * DDG visit (pattern like test/ddg.test.ts).
 *
 * Fixtures (cut out of the B0 source probe, test-artifacts/
 * probe-ddg-ai.md; balanced DOM regions):
 *  - ddg-assist.html: Assist module of a HEALTHY DuckAssist SERP
 *    (query „neil armstrong": answer-content + space-y-4 block +
 *    3 source links + aria-live wrapper with aria-busy="false").
 *  - ddg-chat.html:  Assistant message of a finished Duck.ai chat
 *    (FINISH capture: data-activeresponse, model badge „GPT-6
 *    Luna", answer about quantum entanglement).
 *  - drift-Canary:   empty/destroyed HTML inline (challenge-shell
 *    variant: no Assist module, no Assistant message).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
	extractDdgAiAnswer,
	pollDdgAssistAnswer,
	pollDdgChatAnswer,
} from "../src/ddgAiDom.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_ASSIST = path.join(__dirname, "fixtures", "ddg-assist.html");
const FIXTURE_CHAT = path.join(__dirname, "fixtures", "ddg-chat.html");

/** Headless browser + page for fixture extractions (file:// navigation). */
async function evalFixture(
	t: { after(cb: () => void | Promise<void>): void },
	fixture: string,
): Promise<Awaited<ReturnType<typeof extractDdgAiAnswer>>> {
	const browser = await chromium.launch({ headless: true });
	const page = await browser.newPage();
	t.after(() => browser.close());
	await page.goto("file:///" + fixture.replace(/\\/g, "/"), {
		waitUntil: "domcontentloaded",
	});
	return page.evaluate(extractDdgAiAnswer);
}

test("DDG-AI-Kernel: Assist-Fixture — Antwort, Quellen, busy, Canary", async (t) => {
	const { assist, chat } = await evalFixture(t, FIXTURE_ASSIST);

	// Assist flank: real answer (query „neil armstrong").
	assert.equal(assist.stats.modules, 1, "Assist-Modul muss präsent sein");
	assert.equal(assist.stats.canary, "ok", "Canary muss ok sein");
	assert.ok(assist.answer !== null, "Antwort darf nicht null sein");
	assert.match(assist.answer ?? "", /Neil Armstrong/, "Antwort muss Neil-Antwort sein");
	assert.ok(assist.stats.answerLen > 80, `Antwort zu kurz: ${assist.stats.answerLen}`);
	assert.equal(assist.busy, "false", "Fertige Antwort → aria-busy=false");

	// Source links (B0: 1–3 per answer; the fixture has 3).
	assert.ok(assist.sources.length >= 3, `Quellen fehlen: ${assist.sources.length}`);
	for (const src of assist.sources) {
		assert.match(src, /^https?:\/\//, `Quelle muss http(s) sein: ${src}`);
	}
	assert.equal(assist.stats.sources, assist.sources.length, "stats.sources muss stimmen");

	// Chat flank missing on the SERP (zero-stats/drift — combination contract).
	assert.equal(chat.answer, null, "SERP hat keine Assistant-Message");
	assert.equal(chat.stats.messages, 0, "messages muss 0 sein");
	assert.equal(chat.stats.canary, "drift", "Chat-Canary auf SERP = drift");
});

test("DDG-AI-Kernel: Chat-Fixture — Antwort, Modell-Badge, Canary", async (t) => {
	const { assist, chat } = await evalFixture(t, FIXTURE_CHAT);

	// Chat flank: finished chat (B0 fixture: finished, len > 100).
	assert.equal(chat.stats.messages > 0, true, "Assistant-Message muss präsent sein");
	assert.equal(chat.stats.canary, "ok", "Chat-Canary muss ok sein");
	assert.ok(chat.answer !== null, "Chat-Antwort darf nicht null sein");
	assert.ok(chat.stats.answerLen >= 100, `Chat-Antwort zu kurz: ${chat.stats.answerLen}`);
	// Model badge from the answer header (B0: first <strong>, default
	// „GPT-6 Luna" — nested <strong> structure).
	assert.equal(chat.model, "GPT-6 Luna", `Modell-Badge: ${chat.model}`);

	// Assist flank missing in the chat (zero-stats/drift — combination contract).
	assert.equal(assist.answer, null, "Chat hat kein Assist-Modul");
	assert.equal(assist.stats.modules, 0, "modules muss 0 sein");
	assert.equal(assist.stats.canary, "drift", "Assist-Canary im Chat = drift");
});

test("DDG-AI-Kernel: drift-Canary bei leerem/zerstörtem DOM", async (t) => {
	const browser = await chromium.launch({ headless: true });
	const page = await browser.newPage();
	t.after(() => browser.close());

	// Variant 1: completely empty document.
	await page.setContent("<!DOCTYPE html><html><head></head><body></body></html>");
	let parsed = await page.evaluate(extractDdgAiAnswer);
	assert.equal(parsed.assist.answer, null, "Leeres Dokument → keine Assist-Antwort");
	assert.equal(parsed.assist.stats.canary, "drift", "Leeres Dokument → Assist drift");
	assert.equal(parsed.chat.answer, null, "Leeres Dokument → keine Chat-Antwort");
	assert.equal(parsed.chat.stats.canary, "drift", "Leeres Dokument → Chat drift");

	// Variant 2: anomaly-challenge shell (no module, no messages).
	await page.setContent(
		"<html><body><p>If this persists, please email us. " +
			"Our support email includes an anonymized error code.</p></body></html>",
	);
	parsed = await page.evaluate(extractDdgAiAnswer);
	assert.equal(parsed.assist.stats.canary, "drift", "Challenge-Seite → Assist drift");
	assert.equal(parsed.chat.stats.canary, "drift", "Challenge-Seite → Chat drift");
});

test("DDG-AI-Kernel: Poll-Kernel auf den Fixtures (len/busy + amMax/abort)", async (t) => {
	// Assist poll on the Assist SERP: len > 80, busy "false".
	{
		const browser = await chromium.launch({ headless: true });
		const page = await browser.newPage();
		t.after(() => browser.close());
		await page.goto("file:///" + FIXTURE_ASSIST.replace(/\\/g, "/"), {
			waitUntil: "domcontentloaded",
		});
		const snap = await page.evaluate(pollDdgAssistAnswer);
		assert.ok(snap.len > 80, `Assist-Poll len zu kurz: ${snap.len}`);
		assert.equal(snap.busy, "false", "Fertige Antwort → busy false");
	}
	// Assist poll in the chat (module missing entirely → len 0, busy null).
	{
		const browser = await chromium.launch({ headless: true });
		const page = await browser.newPage();
		t.after(() => browser.close());
		await page.goto("file:///" + FIXTURE_CHAT.replace(/\\/g, "/"), {
			waitUntil: "domcontentloaded",
		});
		const snap = await page.evaluate(pollDdgAssistAnswer);
		assert.equal(snap.len, 0, "Kein Assist-Modul → len 0");
		assert.equal(snap.busy, null, "Kein Modul → busy null");
	}
	// Chat poll on the chat fixture: amMax > 100, no abort button.
	{
		const browser = await chromium.launch({ headless: true });
		const page = await browser.newPage();
		t.after(() => browser.close());
		await page.goto("file:///" + FIXTURE_CHAT.replace(/\\/g, "/"), {
			waitUntil: "domcontentloaded",
		});
		const snap = await page.evaluate(pollDdgChatAnswer);
		assert.ok(snap.amMax > 100, `Chat-Poll amMax zu kurz: ${snap.amMax}`);
		assert.equal(snap.abort, false, "Fertiger Chat → kein Abbrechen-Button");
	}
});