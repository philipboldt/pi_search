/**
 * SERP-Qualitäts-Guard / Filler-Erkennung (s2, plan-bing-repair.md
 * Abschnitt B/C/F):
 *  - Tokenizer (src/serp-quality.ts): Lowercase + Umlaut-Expansion
 *    (beide Seiten), Punctuation-Strip, Einzeichen-Raus, Stoppwörter,
 *    Dedupe, Leerstring.
 *  - Match-Regel: Substring/Komposita („aktie" ⊂ „aktien", Umlaut ↔
 *    ae-Expansion matcht in beiden Richtungen).
 *  - Schwellwert: 0/3 UND 1/3 → Filler; 2/3, 3/3 → relevant;
 *    < 3 Titel oder nur Stoppwörter → nicht urteilbar (KEIN Filler).
 *  - Fixture-Titel aus den s1-Debug-Logs (docs/plan-bing-repair.md §1):
 *    echte Filler-Sets (Media Player/Kapverden/FAMU/BA, Temu/Cyberpunk/
 *    MyBroadband/eBay/Telefonbuch, Yahoo/Maps/Adam&Eva/Porsche/Reddit/
 *    Mbonyi) je gegen ihre Query → Filler; Korrekt-Sets (IMDb/Wikipedia/
 *    TMDB, kicker/Bundesliga.de, tagesschau/DIE ZEIT, Wikipedia/GALA) →
 *    nicht Filler.
 *  - Verdrahtung bingDegradeNotes() (src/search.ts): Filler-Note-Wortlaut
 *    (Regex-Anker „Filler-SERP" für ZERO_HIT_DRIFT_RE), Drift/0-Treffer/
 *    dropped-Notes bleiben Vorrang, < 3 Titel → keine Note.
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
// Fixture-Titel (wortwörtlich die s1-Belege aus docs/plan-bing-repair.md §1)
// ---------------------------------------------------------------------------

/** Q2-Filler-Set (base, ein Load der 5 Filler-Ladungen). */
const Q2_FILLER_TITLES = [
	"Windows Media Player ruft keine CD Albuminfos mehr ab - Lösung",
	"Kapverden: Währung, Zahlmittel und Geldwechsel",
	"Florida A&M University",
];

/** Q2-Korrekt-Set unter qs=ns (S1-Zelle: 3/3 Overlap). */
const Q2_QSNS_TITLES = [
	"Elon Musk – Wikipedia",
	"GALA: Elon Musk - Leben & Karriere",
	"SpaceX – Wikipedia",
];

/** Q3-Filler-Set (base). */
const Q3_FILLER_TITLES = [
	"Temu: Ako funguje vrátenie peňazí? – Návod",
	"Cyberpunk 2077 General Discussions",
	"Netflix in South Africa | MyBroadband",
];

/** Q1-Filler-Set (frühere Runden: Yahoo/Maps/Adam&Eva + Portionen). */
const Q1_FILLER_TITLES = [
	"Yahoo Mail – Anmelden",
	"Google Maps",
	"Adam & Eva | Mode & Schuhe",
];

/** Q1-Korrekt-Referenzen (tagesschau/DIE ZEIT). */
const Q1_OK_TITLES = [
	"Elon Musk – tagesschau.de",
	"Tesla & SpaceX: DIE ZEIT Topic",
	"Elon Musk | Nachrichten | Zeit Online",
];

/** Q4-Kontrolle (IMDb/Wikipedia/TMDB, 5/5 Loads korrekt). */
const Q4_OK_TITLES = [
	"Titanic (1997) – Full cast and crew – IMDb",
	"Titanic (1997) – Wikipedia",
	"Titanic (1997) | TMDB",
];

/** Q5-Korrekt-Referenzen (bundesliga.de/kicker). */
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
	// Punctuation wird zu Leerzeichen; Innerhalb-Wort-Bindestrich bleibt
	// EIN Term (webaio-Muster), Rand-Bindestriche fallen.
	assert.deepEqual(tokenizeTerms("sub-Title: foo!"), ["sub-title", "foo"]);
	// Dedupe, Reihenfolge erhalten.
	assert.deepEqual(tokenizeTerms("musk musk Musk"), ["musk"]);
	// Leerstring / nur Punctuation → keine Terme.
	assert.deepEqual(tokenizeTerms(""), []);
	assert.deepEqual(tokenizeTerms("…!?"), []);
});

test("Tokenizer: Umlaut-Expansion auf BEIDEN Seiten (ä→ae, ö→oe, ü→ue, ß→ss)", () => {
	// webaio-Vorlage würde Umlaute einfach STRIPPEN — hier Expansion:
	assert.deepEqual(tokenizeTerms("ä ö ü ß"), ["ae", "oe", "ue", "ss"]);
	// Großschreibung zuerst gemappt (toLowerCase läuft vor Expansion).
	assert.deepEqual(tokenizeTerms("Ä Ö Ü"), ["ae", "oe", "ue"]);
	// Wortkontext: „Schöne" → „schoene" (matcht dann auch „Schoen"-Titel).
	assert.ok(tokenizeTerms("Schöne Fahrzeuge").includes("schoene"));
});

test("Tokenizer: Einzeichen-Terme raus (sonst matcht 'a' fast alles)", () => {
	assert.deepEqual(tokenizeTerms("A B C"), []);
	assert.deepEqual(tokenizeTerms("e Musk"), ["musk"]);
});

test("Tokenizer: Stoppwörter raus (DE+EN-Minimalset)", () => {
	assert.deepEqual(tokenizeTerms("der die das und oder für"), []);
	assert.deepEqual(tokenizeTerms("the a an and or of to in on for"), []);
	// Mischform: nur die Signalwörter bleiben.
	assert.deepEqual(tokenizeTerms("Bundesliga der Tabelle und die kicker"), [
		"bundesliga", "tabelle", "kicker",
	]);
});

// ---------------------------------------------------------------------------
// Match-Regel + Schwellwert
// ---------------------------------------------------------------------------

test("Match: Substring deckt Komposita/Suffixe ab", () => {
	// „aktie" ⊂ „aktien" (Komposita-Plural), Bindestrich egal:
	assert.ok(
		serpRelevance("tesla aktie", ["Tesla-Aktien Kursverlauf 2024"]).hits === 1,
	);
	// Umlaut ↔ ae-Expansion in beiden Richtungen:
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
	// 1/3 → noch Filler (Grauzone zugunsten des Guards):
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
	// 2 Titel (1/2 wäre > 1/3, aber unter FILLER_MIN_TITLES): nicht urteilbar.
	let rel = serpRelevance("elon musk news", ["Yahoo Mail", "Google Maps"]);
	assert.equal(rel.checked, 2);
	assert.equal(rel.judgeable, false);
	assert.equal(isFillerSerp("elon musk news", ["Yahoo Mail", "Google Maps"]), false);
	// 0 Titel:
	rel = serpRelevance("elon musk news", []);
	assert.equal(rel.checked, 0);
	assert.equal(rel.ratio, 0);
	assert.equal(rel.judgeable, false);
	// Nur Stoppwörter als Terme:
	rel = serpRelevance("und der die", ["Yahoo Mail", "Google Maps", "Porsche"]);
	assert.equal(rel.judgeable, false, "kein unterscheidbares Signal → Guard läuft nicht");
	assert.equal(isFillerSerp("und der die", ["Yahoo Mail", "Google Maps", "Porsche"]), false);
});

// ---------------------------------------------------------------------------
// Fixture-Titel aus den s1-Debug-Logs (plan-bing-repair.md §1)
// ---------------------------------------------------------------------------

test("Fixtures: echte Filler-Sets → Filler (0/3 gegen ihre Query)", () => {
	// Q2 „elon musk spacex fusion" (base): Media Player/Kapverden/FAMU.
	assert.equal(isFillerSerp("elon musk spacex fusion", Q2_FILLER_TITLES), true);
	// Q3 „elon musk tesla aktie" (base): Temu/Cyberpunk/MyBroadband.
	assert.equal(isFillerSerp("elon musk tesla aktie", Q3_FILLER_TITLES), true);
	// Q1 „elon musk news": Yahoo/Maps/Adam&Eva.
	assert.equal(isFillerSerp("elon musk news", Q1_FILLER_TITLES), true);
	// Weitere s1-Belege einzeln (1/3 reicht schon als Filler):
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
	// Q4 „titanic cast" (Kontrolle, 5/5 Loads korrekt): IMDb/Wikipedia/TMDB.
	assert.equal(isFillerSerp("titanic cast", Q4_OK_TITLES), false);
	// Q5 „bundesliga Tabellenstand": kicker/bundesliga.de.
	assert.equal(isFillerSerp("bundesliga Tabellenstand", Q5_OK_TITLES), false);
	// Q1-Korrekt-Referenzen (tagesschau/DIE ZEIT).
	assert.equal(isFillerSerp("elon musk news", Q1_OK_TITLES), false);
	// qs=ns-Ergebnis von Q2 (Wikipedia/GALA — die offenen s1-Zellen):
	assert.equal(isFillerSerp("elon musk spacex fusion", Q2_QSNS_TITLES), false);
});

// ---------------------------------------------------------------------------
// Verdrahtung: bingDegradeNotes() (src/search.ts)
// ---------------------------------------------------------------------------

/** Minimal-Response für bingDegradeNotes (canary/results/stats). */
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
	// Q2-Filler-Set (0/3):
	const notes = bingDegradeNotes("elon musk spacex fusion", fakeRes(Q2_FILLER_TITLES));
	assert.deepEqual(notes, ["bing: Filler-SERP erkannt (3/3 Top-Titel ohne Query-Bezug)"]);
	// 1/3-Fälle melden 2/3 ohne Bezug (n = checked − hits):
	const partial = bingDegradeNotes("elon musk news", fakeRes([
		"Elon Musk – tagesschau.de", "Yahoo Mail", "Google Maps",
	]));
	assert.deepEqual(partial, ["bing: Filler-SERP erkannt (2/3 Top-Titel ohne Query-Bezug)"]);
	// Der Wortlaut muss den Regex-Anker von ZERO_HIT_DRIFT_RE enthalten:
	assert.match(notes[0] ?? "", /Filler-SERP/);
});

test("bingDegradeNotes: korrekte SERPs → keine Note", () => {
	assert.deepEqual(bingDegradeNotes("titanic cast", fakeRes(Q4_OK_TITLES)), []);
	assert.deepEqual(bingDegradeNotes("bundesliga Tabellenstand", fakeRes(Q5_OK_TITLES)), []);
	assert.deepEqual(bingDegradeNotes("elon musk spacex fusion", fakeRes(Q2_QSNS_TITLES)), []);
});

test("bingDegradeNotes: Drift/0-Treffer/dropped behalten ihren Vorrang", () => {
	// Drift trotz „Filler"-Titeln (canary schlägt):
	const drift = bingDegradeNotes("elon musk news", fakeRes(Q1_FILLER_TITLES, {
		canary: "drift",
		stats: { entries: 0, dropped: 0, ads: 0, canary: "drift" },
	}));
	assert.deepEqual(drift, ["bing: Selector-Drift oder Turnstile-Wall (keine li.b_algo-Blöcke)"]);
	// 0 Treffer:
	const zero = bingDegradeNotes("elon musk news", fakeRes([], {
		stats: { entries: 0, dropped: 0, ads: 0, canary: "ok" },
	}));
	assert.deepEqual(zero, ["bing: 0 Treffer extrahiert"]);
	// < 3 Titel → Guard nicht urteilbar, keine Filler-Note:
	const short = bingDegradeNotes("elon musk news", fakeRes(["Yahoo Mail", "Google Maps"], {
		stats: { entries: 2, dropped: 0, ads: 0, canary: "ok" },
	}));
	assert.deepEqual(short, []);
	// dropped-Note zusätzlich (korrekte Titel, sonst keine Note):
	const dropped = bingDegradeNotes("titanic cast", fakeRes(Q4_OK_TITLES, {
		stats: { entries: 13, dropped: 3, ads: 0, canary: "ok" },
	}));
	assert.deepEqual(dropped, ["bing: 3 Treffer ohne auflösbare URL verworfen"]);
});