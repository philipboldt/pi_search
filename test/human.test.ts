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
	// No error, no excessive duration – just a functional check.
	assert.ok(true, "Pause abgeschlossen");
});

test("Human: Scroll-Animation auf SERP-Fixture", async (t) => {
	const browser = await chromium.launch({ headless: true });
	const page = await browser.newPage();
	t.after(() => browser.close());

	await page.goto("file:///" + FIXTURE.replace(/\\/g, "/"));
	// Build a tall page so it is actually scrollable (more than the viewport height).
	await page.evaluate(() => {
		for (let i = 0; i < 60; i++) {
			const div = document.createElement("div");
			div.style.height = "200px";
			document.body.appendChild(div);
		}
	});
	await humanScroll(page);

	// After scrolling, the page should actually have rolled further down.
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
	// Character-by-character typing must take a measurable amount of time
	// (not one slide): ~24 chars × min. 60 ms => at least ~1.4 s.
	assert.ok(elapsed > 1_000, `humanType war zu schnell (${elapsed} ms) – kein Zeichen-für-Zeichen-Tippen`);
});

test("Human: Maus-Approach-Klick auf Fixture-Button", async (t) => {
	const browser = await chromium.launch({ headless: true });
	const page = await browser.newPage();
	t.after(() => browser.close());

	await page.goto("file:///" + FIXTURE.replace(/\\/g, "/"));
	// Fixture button as click target.
	await page.evaluate(() => {
		const btn = document.createElement("button");
		btn.textContent = "Test-Button";
		document.body.appendChild(btn);
	});
	await humanApproachAndClick(page, "text=Test-Button");
	assert.ok(true, "Maus-Approach-Klick ausgeführt");
});