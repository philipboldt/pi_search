/**
 * SERP quality guard / filler detection (s2, plan-bing-repair.md
 * sections B/C/F):
 *  - tokenizer (src/serp-quality.ts): lowercasing + umlaut expansion
 *    (both sides), punctuation stripping, single-character removal, stop words,
 *    dedupe, empty string.
 *  - match rule: substring/compounds („aktie" ⊂ „aktien", umlaut ↔
 *    ae expansion matches in both directions).
 *  - threshold: 0/3 AND 1/3 → filler; 2/3, 3/3 → relevant;
 *    < 3 titles or only stop words → not judgeable (NOT filler).
 *  - fixture titles from the s1 debug logs (docs/plan-bing-repair.md §1):
 *    real filler sets (Media Player/Kapverden/FAMU/BA, Temu/Cyberpunk/
 *    MyBroadband/eBay/Telefonbuch, Yahoo/Maps/Adam&Eva/Porsche/Reddit/
 *    Mbonyi) each against their query → filler; correct sets (IMDb/Wikipedia/
 *    TMDB, kicker/Bundesliga.de, tagesschau/DIE ZEIT, Wikipedia/GALA) →
 *    not filler.
 *  - wiring bingDegradeNotes() (src/search.ts): filler note wording
 *    (regex anchor „Filler-SERP" for ZERO_HIT_DRIFT_RE), drift/0-results/
 *    dropped notes keep priority, < 3 titles → no note.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
	tokenizeTerms, serpRelevance, isFillerSerp,
	FILLER_TOP_N, FILLER_MIN_TITLES, FILLER_RATIO_MAX,
} from "../src/serp-quality.js";
import { bingDegradeNotes } from "../src/search.js";
import type { BingSearchResponse } from "../src/bing.js";

// ---------------------------------------------------------------------------
// Fixture titles (verbatim the s1 evidence from docs/plan-bing-repair.md §1)
// ---------------------------------------------------------------------------

/** Q2 filler set (base, one load of the 5 filler loads). */
const Q2_FILLER_TITLES = [
	"Windows Media Player ruft keine CD Albuminfos mehr ab - Lösung",
	"Kapverden: Währung, Zahlmittel und Geldwechsel",
	"Florida A&M University",
];

/** Q2 correct set under qs=ns (S1 cell: 3/3 overlap). */
const Q2_QSNS_TITLES = [
	"Elon Musk – Wikipedia",
	"GALA: Elon Musk - Leben & Karriere",
	"SpaceX – Wikipedia",
];

/** Q3 filler set (base). */
const Q3_FILLER_TITLES = [
	"Temu: Ako funguje vrátenie peňazí? – Návod",
	"Cyberpunk 2077 General Discussions",
	"Netflix in South Africa | MyBroadband",
];

/** Q1 filler set (earlier rounds: Yahoo/Maps/Adam&Eva + portions). */
const Q1_FILLER_TITLES = [
	"Yahoo Mail – Anmelden",
	"Google Maps",
	"Adam & Eva | Mode & Schuhe",
];

/** Q1 correct references (tagesschau/DIE ZEIT). */
const Q1_OK_TITLES = [
	"Elon Musk – tagesschau.de",
	"Tesla & SpaceX: DIE ZEIT Topic",
	"Elon Musk | Nachrichten | Zeit Online",
];

/** Q4 control (IMDb/Wikipedia/TMDB, 5/5 loads correct). */
const Q4_OK_TITLES = [
	"Titanic (1997) – Full cast and crew – IMDb",
	"Titanic (1997) – Wikipedia",
	"Titanic (1997) | TMDB",
];

/** Q5 correct references (bundesliga.de/kicker). */
const Q5_OK_TITLES = [
	"Bundesliga-Tabelle – kicker",
	"Tabelle | Bundesliga.de",
	"Bundesliga – Tabelle, Tore, Stadien",
];

// ---------------------------------------------------------------------------
// Tokenizer
// ---------------------------------------------------------------------------

test("Tokenizer: Lowercase, Punctuation-Strip, Split, Dedupe", () => {
	assert.deepEqual(tokenizeTerms("Elon Musk News"), ["elon", "musk", "news"]);
	// Punctuation becomes spaces; within-word hyphen stays
	// ONE term (webaio pattern), edge hyphens drop.
	assert.deepEqual(tokenizeTerms("sub-Title: foo!"), ["sub-title", "foo"]);
	// Dedupe, order preserved.
	assert.deepEqual(tokenizeTerms("musk musk Musk"), ["musk"]);
	// Empty string / only punctuation → no terms.
	assert.deepEqual(tokenizeTerms(""), []);
	assert.deepEqual(tokenizeTerms("…!?"), []);
});

test("Tokenizer: Umlaut-Expansion auf BEIDEN Seiten (ä→ae, ö→oe, ü→ue, ß→ss)", () => {
	// The webaio template would simply STRIP umlauts — here expansion:
	assert.deepEqual(tokenizeTerms("ä ö ü ß"), ["ae", "oe", "ue", "ss"]);
	// Uppercase mapped first (toLowerCase runs before expansion).
	assert.deepEqual(tokenizeTerms("Ä Ö Ü"), ["ae", "oe", "ue"]);
	// Word context: „Schöne" → „schoene" (then also matches „Schoen" titles).
	assert.ok(tokenizeTerms("Schöne Fahrzeuge").includes("schoene"));
});

test("Tokenizer: Einzeichen-Terme raus (sonst matcht 'a' fast alles)", () => {
	assert.deepEqual(tokenizeTerms("A B C"), []);
	assert.deepEqual(tokenizeTerms("e Musk"), ["musk"]);
});

test("Tokenizer: Stoppwörter raus (DE+EN-Minimalset)", () => {
	assert.deepEqual(tokenizeTerms("der die das und oder für"), []);
	assert.deepEqual(tokenizeTerms("the a an and or of to in on for"), []);
	// Mixed form: only the signal words remain.
	assert.deepEqual(tokenizeTerms("Bundesliga der Tabelle und die kicker"), [
		"bundesliga", "tabelle", "kicker",
	]);
});

// ---------------------------------------------------------------------------
// Match rule + threshold
// ---------------------------------------------------------------------------

test("Match: Substring deckt Komposita/Suffixe ab", () => {
	// „aktie" ⊂ „aktien" (compound plural), hyphen irrelevant:
	assert.ok(
		serpRelevance("tesla aktie", ["Tesla-Aktien Kursverlauf 2024"]).hits === 1,
	);
	// Umlaut ↔ ae expansion in both directions:
	const rel = serpRelevance("schoene fahrzeuge", ["Schöne Fahrzeuge – Test"]);
	assert.equal(rel.hits, 1, "Umlaut-Expansion matcht in beiden Richtungen (schön ↔ schoen)");
});

test("Schwellwert: 0/3 und 1/3 → Filler; 2/3 und 3/3 → relevant", () => {
	assert.equal(FILLER_TOP_N, 3);
	assert.equal(FILLER_MIN_TITLES, 3);
	assert.equal(FILLER_RATIO_MAX, 1 / 3);

	// 0/3:
	let rel = serpRelevance("elon musk news", ["Yahoo Mail", "Google Maps", "Porsche"]);
	assert.deepEqual(rel, { hits: 0, checked: 3, ratio: 0, judgeable: true });
	assert.equal(isFillerSerp("elon musk news", ["Yahoo Mail", "Google Maps", "Porsche"]), true);
	// 1/3 → still filler (gray zone in favor of the guard):
	rel = serpRelevance("elon musk news", ["Elon Musk – Wikipedia", "Yahoo Mail", "Google Maps"]);
	assert.equal(rel.hits, 1);
	assert.equal(isFillerSerp("elon musk news", ["Elon Musk – Wikipedia", "Yahoo Mail", "Google Maps"]), true);
	// 2/3 → relevant:
	rel = serpRelevance("elon musk news", ["Elon Musk – Wikipedia", "tagesschau: Elon Musk", "Yahoo Mail"]);
	assert.equal(rel.hits, 2);
	assert.equal(rel.ratio, 2 / 3);
	assert.equal(isFillerSerp("elon musk news", ["Elon Musk – Wikipedia", "tagesschau: Elon Musk", "Yahoo Mail"]), false);
	// 3/3 → relevant:
	rel = serpRelevance("elon musk news", ["Elon Musk – tagesschau.de", "Elon Musk | Zeit", "DIE ZEIT: Elon Musk"]);
	assert.equal(rel.hits, 3);
	assert.equal(isFillerSerp("elon musk news", ["Elon Musk – tagesschau.de", "Elon Musk | Zeit", "DIE ZEIT: Elon Musk"]), false);
});

test("Nicht urteilbar: < 3 Titel oder nur Stoppwörter → KEIN Filler", () => {
	// 2 titles (1/2 would be > 1/3, but under FILLER_MIN_TITLES): not judgeable.
	let rel = serpRelevance("elon musk news", ["Yahoo Mail", "Google Maps"]);
	assert.equal(rel.checked, 2);
	assert.equal(rel.judgeable, false);
	assert.equal(isFillerSerp("elon musk news", ["Yahoo Mail", "Google Maps"]), false);
	// 0 titles:
	rel = serpRelevance("elon musk news", []);
	assert.equal(rel.checked, 0);
	assert.equal(rel.ratio, 0);
	assert.equal(rel.judgeable, false);
	// Only stop words as terms:
	rel = serpRelevance("und der die", ["Yahoo Mail", "Google Maps", "Porsche"]);
	assert.equal(rel.judgeable, false, "kein unterscheidbares Signal → Guard läuft nicht");
	assert.equal(isFillerSerp("und der die", ["Yahoo Mail", "Google Maps", "Porsche"]), false);
});

// ---------------------------------------------------------------------------
// Fixture titles from the s1 debug logs (plan-bing-repair.md §1)
// ---------------------------------------------------------------------------

test("Fixtures: echte Filler-Sets → Filler (0/3 gegen ihre Query)", () => {
	// Q2 „elon musk spacex fusion" (base): Media Player/Kapverden/FAMU.
	assert.equal(isFillerSerp("elon musk spacex fusion", Q2_FILLER_TITLES), true);
	// Q3 „elon musk tesla aktie" (base): Temu/Cyberpunk/MyBroadband.
	assert.equal(isFillerSerp("elon musk tesla aktie", Q3_FILLER_TITLES), true);
	// Q1 „elon musk news": Yahoo/Maps/Adam&Eva.
	assert.equal(isFillerSerp("elon musk news", Q1_FILLER_TITLES), true);
	// Further s1 evidence individually (1/3 already suffices as filler):
	assert.equal(
		isFillerSerp("elon musk spacex fusion", [
			"Startseite | Bundesagentur für Arbeit",
			"Elon Musk – Wikipedia",
			"Florida A&M University",
		]),
		true,
	);
	assert.equal(
		isFillerSerp("elon musk tesla aktie", [
			"eBay - Login",
			"Telefonbuch Hattingen",
			"Netflix in South Africa | MyBroadband",
		]),
		true,
	);
	assert.equal(
		isFillerSerp("elon musk news", [
			"SaintMeghanMarkle - Reddit",
			"Best of Israel Mbonyi Mix - YouTube",
			"Elon Musk – tagesschau.de",
		]),
		true,
	);
});

test("Fixtures: korrekte SERPs → nicht Filler (≥ 2/3)", () => {
	// Q4 „titanic cast" (control, 5/5 loads correct): IMDb/Wikipedia/TMDB.
	assert.equal(isFillerSerp("titanic cast", Q4_OK_TITLES), false);
	// Q5 „bundesliga Tabellenstand": kicker/bundesliga.de.
	assert.equal(isFillerSerp("bundesliga Tabellenstand", Q5_OK_TITLES), false);
	// Q1 correct references (tagesschau/DIE ZEIT).
	assert.equal(isFillerSerp("elon musk news", Q1_OK_TITLES), false);
	// qs=ns result from Q2 (Wikipedia/GALA — the open s1 cells):
	assert.equal(isFillerSerp("elon musk spacex fusion", Q2_QSNS_TITLES), false);
});

// ---------------------------------------------------------------------------
// Wiring: bingDegradeNotes() (src/search.ts)
// ---------------------------------------------------------------------------

/** Minimal response for bingDegradeNotes (canary/results/stats). */
function fakeRes(
	titles: string[],
	overrides: Partial<Pick<BingSearchResponse, "canary" | "stats">> = {},
): Pick<BingSearchResponse, "canary" | "results" | "stats"> {
	return {
		canary: overrides.canary ?? "ok",
		results: titles.map((title, i) => ({
			position: i + 1, title, url: `https://example.com/${i + 1}`, snippet: "",
		})),
		stats: overrides.stats ?? { entries: titles.length, dropped: 0, ads: 0, canary: overrides.canary ?? "ok" },
	};
}

test("bingDegradeNotes: Filler-SERPs → Filler-Note mit Ratio im Wortlaut", () => {
	// Q2 filler set (0/3):
	const notes = bingDegradeNotes("elon musk spacex fusion", fakeRes(Q2_FILLER_TITLES));
	assert.deepEqual(notes, ["bing: Filler-SERP erkannt (3/3 Top-Titel ohne Query-Bezug)"]);
	// 1/3 cases report 2/3 without relation (n = checked − hits):
	const partial = bingDegradeNotes("elon musk news", fakeRes([
		"Elon Musk – tagesschau.de", "Yahoo Mail", "Google Maps",
	]));
	assert.deepEqual(partial, ["bing: Filler-SERP erkannt (2/3 Top-Titel ohne Query-Bezug)"]);
	// The wording must contain the regex anchor of ZERO_HIT_DRIFT_RE:
	assert.match(notes[0] ?? "", /Filler-SERP/);
});

test("bingDegradeNotes: korrekte SERPs → keine Note", () => {
	assert.deepEqual(bingDegradeNotes("titanic cast", fakeRes(Q4_OK_TITLES)), []);
	assert.deepEqual(bingDegradeNotes("bundesliga Tabellenstand", fakeRes(Q5_OK_TITLES)), []);
	assert.deepEqual(bingDegradeNotes("elon musk spacex fusion", fakeRes(Q2_QSNS_TITLES)), []);
});

test("bingDegradeNotes: Drift/0-Treffer/dropped behalten ihren Vorrang", () => {
	// Drift despite „Filler" titles (canary wins):
	const drift = bingDegradeNotes("elon musk news", fakeRes(Q1_FILLER_TITLES, {
		canary: "drift",
		stats: { entries: 0, dropped: 0, ads: 0, canary: "drift" },
	}));
	assert.deepEqual(drift, ["bing: Selector-Drift oder Turnstile-Wall (keine li.b_algo-Blöcke)"]);
	// 0 results:
	const zero = bingDegradeNotes("elon musk news", fakeRes([], {
		stats: { entries: 0, dropped: 0, ads: 0, canary: "ok" },
	}));
	assert.deepEqual(zero, ["bing: 0 Treffer extrahiert"]);
	// < 3 titles → guard not judgeable, no filler note:
	const short = bingDegradeNotes("elon musk news", fakeRes(["Yahoo Mail", "Google Maps"], {
		stats: { entries: 2, dropped: 0, ads: 0, canary: "ok" },
	}));
	assert.deepEqual(short, []);
	// dropped note additionally (correct titles, otherwise no note):
	const dropped = bingDegradeNotes("titanic cast", fakeRes(Q4_OK_TITLES, {
		stats: { entries: 13, dropped: 3, ads: 0, canary: "ok" },
	}));
	assert.deepEqual(dropped, ["bing: 3 Treffer ohne auflösbare URL verworfen"]);
});