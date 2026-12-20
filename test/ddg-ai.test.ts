/**
 * DDG-AI-Kernel-Tests (Schritt B1, plan-bing-ddg-ai.md): die
 * page.evaluate-Kernel extractDdgAiAnswer + Poll-Kernel gegen
 * gespeicherte Fixtures — headless Chromium + file://-Navigation, kein
 * DDG-Besuch (Muster wie test/ddg.test.ts).
 *
 * Fixtures (aus der B0-Quelle-Probe geschnitten, test-artifacts/
 * probe-ddg-ai.md; balancierte DOM-Regionen):
 *  - ddg-assist.html: Assist-Modul einer GESUNDEN DuckAssist-SERP
 *    (Query „neil armstrong": answer-content + space-y-4-Block +
 *    3 Quellen-Links + aria-live-Wrapper mit aria-busy="false").
 *  - ddg-chat.html:  Assistant-Message eines fertigen Duck.ai-Chats
 *    (FINISH-Erfassung: data-activeresponse, Modell-Badge „GPT-6
 *    Luna", Antwort über Quantenverschränkung).
 *  - drift-Canary:   leeres/zerstörtes HTML inline (Challenge-Hüllen-
 *    Variante: kein Assist-Modul, keine Assistant-Message).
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

/** Headless-Browser + Page für Fixture-Extraktionen (file://-Navigation). */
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

	// Assist-Flanke: echte Antwort (Query „neil armstrong").
	assert.equal(assist.stats.modules, 1, "Assist-Modul muss präsent sein");
	assert.equal(assist.stats.canary, "ok", "Canary muss ok sein");
	assert.ok(assist.answer !== null, "Antwort darf nicht null sein");
	assert.match(assist.answer ?? "", /Neil Armstrong/, "Antwort muss Neil-Antwort sein");
	assert.ok(assist.stats.answerLen > 80, `Antwort zu kurz: ${assist.stats.answerLen}`);
	assert.equal(assist.busy, "false", "Fertige Antwort → aria-busy=false");

	// Quellen-Links (B0: 1–3 pro Antwort; das Fixture hat 3).
	assert.ok(assist.sources.length >= 3, `Quellen fehlen: ${assist.sources.length}`);
	for (const src of assist.sources) {
		assert.match(src, /^https?:\/\//, `Quelle muss http(s) sein: ${src}`);
	}
	assert.equal(assist.stats.sources, assist.sources.length, "stats.sources muss stimmen");

	// Chat-Flanke fehlt auf der SERP (Zero-Stats/Drift — Kombi-Vertrag).
	assert.equal(chat.answer, null, "SERP hat keine Assistant-Message");
	assert.equal(chat.stats.messages, 0, "messages muss 0 sein");
	assert.equal(chat.stats.canary, "drift", "Chat-Canary auf SERP = drift");
});

test("DDG-AI-Kernel: Chat-Fixture — Antwort, Modell-Badge, Canary", async (t) => {
	const { assist, chat } = await evalFixture(t, FIXTURE_CHAT);

	// Chat-Flanke: fertiger Chat (B0-Fixture: finished, len > 100).
	assert.equal(chat.stats.messages > 0, true, "Assistant-Message muss präsent sein");
	assert.equal(chat.stats.canary, "ok", "Chat-Canary muss ok sein");
	assert.ok(chat.answer !== null, "Chat-Antwort darf nicht null sein");
	assert.ok(chat.stats.answerLen >= 100, `Chat-Antwort zu kurz: ${chat.stats.answerLen}`);
	// Modell-Badge aus dem Antwort-Header (B0: erstes <strong>, Default
	// „GPT-6 Luna" — verschachtelte <strong>-Struktur).
	assert.equal(chat.model, "GPT-6 Luna", `Modell-Badge: ${chat.model}`);

	// Assist-Flanke fehlt im Chat (Zero-Stats/Drift — Kombi-Vertrag).
	assert.equal(assist.answer, null, "Chat hat kein Assist-Modul");
	assert.equal(assist.stats.modules, 0, "modules muss 0 sein");
	assert.equal(assist.stats.canary, "drift", "Assist-Canary im Chat = drift");
});

test("DDG-AI-Kernel: drift-Canary bei leerem/zerstörtem DOM", async (t) => {
	const browser = await chromium.launch({ headless: true });
	const page = await browser.newPage();
	t.after(() => browser.close());

	// Variante 1: komplett leeres Dokument.
	await page.setContent("<!DOCTYPE html><html><head></head><body></body></html>");
	let parsed = await page.evaluate(extractDdgAiAnswer);
	assert.equal(parsed.assist.answer, null, "Leeres Dokument → keine Assist-Antwort");
	assert.equal(parsed.assist.stats.canary, "drift", "Leeres Dokument → Assist drift");
	assert.equal(parsed.chat.answer, null, "Leeres Dokument → keine Chat-Antwort");
	assert.equal(parsed.chat.stats.canary, "drift", "Leeres Dokument → Chat drift");

	// Variante 2: Anomaly-Challenge-Hülle (kein Modul, keine Messages).
	await page.setContent(
		"<html><body><p>If this persists, please email us. " +
			"Our support email includes an anonymized error code.</p></body></html>",
	);
	parsed = await page.evaluate(extractDdgAiAnswer);
	assert.equal(parsed.assist.stats.canary, "drift", "Challenge-Seite → Assist drift");
	assert.equal(parsed.chat.stats.canary, "drift", "Challenge-Seite → Chat drift");
});

test("DDG-AI-Kernel: Poll-Kernel auf den Fixtures (len/busy + amMax/abort)", async (t) => {
	// Assist-Poll auf der Assist-SERP: len > 80, busy "false".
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
	// Assist-Poll im Chat (Modul fehlt ganz → len 0, busy null).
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
	// Chat-Poll auf der Chat-Fixture: amMax > 100, kein Abbrechen-Button.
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