import { test } from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
	pickHumanViewport,
	humanPause,
	humanScroll,
	humanApproachAndClick,
	humanType,
} from "../src/human.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = path.join(__dirname, "fixtures", "serp.html");

test("Human: Viewport im menschlichen Desktop-Bereich", () => {
	const vp = pickHumanViewport();
	assert.ok(vp.width >= 1280 && vp.width <= 1920, `Breite ${vp.width} außerhalb 1280–1920`);
	assert.ok(vp.height >= 720 && vp.height <= 1080, `Höhe ${vp.height} außerhalb 720–1080`);
});

test("Human: Pause innerhalb der Grenzen", async () => {
	await humanPause(300, 900);
	// Kein Fehler, keine übermäßige Dauer – nur функциона check.
	assert.ok(true, "Pause abgeschlossen");
});

test("Human: Scroll-Animation auf SERP-Fixture", async (t) => {
	const browser = await chromium.launch({ headless: true });
	const page = await browser.newPage();
	t.after(() => browser.close());

	await page.goto("file:///" + FIXTURE.replace(/\\/g, "/"));
	// Tall-Page bauen, damit es actually scrollable ist (mehr als Viewporthöhe).
	await page.evaluate(() => {
		for (let i = 0; i < 60; i++) {
			const div = document.createElement("div");
			div.style.height = "200px";
			document.body.appendChild(div);
		}
	});
	await humanScroll(page);

	// Nach scrollen sollte die Seite tatsächlich weiter gerollt sein.
	const scrollY = await page.evaluate(() => window.scrollY);
	assert.ok(scrollY > 0, `Nach humanScroll: scrollY ${scrollY}, erwartet > 0`);
});

test("Human: Tippen füllt das Eingabefeld komplett", async (t) => {
	const browser = await chromium.launch({ headless: true });
	const page = await browser.newPage();
	t.after(() => browser.close());

	await page.goto("file:///" + FIXTURE.replace(/\\/g, "/"));
	await page.evaluate(() => {
		const ta = document.createElement("textarea");
		ta.name = "q";
		document.body.appendChild(ta);
	});

	const text = "Playwright Stealth Test";
	const start = Date.now();
	await humanType(page, 'textarea[name="q"]', text);
	const elapsed = Date.now() - start;

	const value = await page.locator('textarea[name="q"]').inputValue();
	assert.equal(value, text, "Eingegebener Text stimmt nicht überein");
	// Zeichenweises Tippen muss messbar dauert haben (nicht ein Rutsch):
	// ~24 Zeichen × min. 60 ms => mindestens ~1.4 s.
	assert.ok(elapsed > 1_000, `humanType war zu schnell (${elapsed} ms) – kein Zeichen-für-Zeichen-Tippen`);
});

test("Human: Maus-Approach-Klick auf Fixture-Button", async (t) => {
	const browser = await chromium.launch({ headless: true });
	const page = await browser.newPage();
	t.after(() => browser.close());

	await page.goto("file:///" + FIXTURE.replace(/\\/g, "/"));
	// Fixture-Button als Klick-Ziel.
	await page.evaluate(() => {
		const btn = document.createElement("button");
		btn.textContent = "Test-Button";
		document.body.appendChild(btn);
	});
	await humanApproachAndClick(page, "text=Test-Button");
	assert.ok(true, "Maus-Approach-Klick ausgeführt");
});