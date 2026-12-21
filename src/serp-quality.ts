/**
 * SERP-Qualitäts-Guard: Filler-Erkennung (plan-bing-repair.md Abschnitt B,
 * Step s2).
 *
 * Problem (s1-Diagnose): Bing füllt bei intent-ambiguen Queries die
 * `li.b_algo`-Slots PRO LADUNG mit fremden Popular-Seiten (Adam&Eva, Yahoo
 * Mail, Google Maps, Porsche, Telefonbuch, …) — Status ok, korrekter
 * doc.title, aber 0 Relevanz. Der Fill ist zustand-behaftet an
 * (Query-Klasse × Load) und client-seitig nicht reparierbar; der Guard
 * erkennt den Zustand, damit bingEngineRun() (src/search.ts) eine
 * Filler-Note anhängen kann, die über ZERO_HIT_DRIFT_RE (src/provider.ts)
 * in classifyFallback()/outcomeFailureReason() → Health-Store als Failure
 * zählt.
 *
 * Signal: Query-Term-Overlap der geparsten Top-Titel (S1-Belege: korrekte
 * SERPs ≥ 2/3 der Top-3-Titel — 15/15 Loads; alle 12+ beobachteten
 * Filler-Loads 0/3). Die 1/3-Grauzone (genau 1 Treffer) werten wir als
 * FILLER: False-Positive-Kosten = 1 Retry/Fallback-Navigation,
 * False-Negative-Kosten = Müll geht als Resultat raus — asymmetrisch
 * zugunsten des Guards.
 *
 * Tokenizer (Vorlage: webaio src/bm25.ts tokenize(), mit zwei
 * Verbesserungen — Umlaut-EXPANSION statt Strip und Substring-Matching):
 *  - Lowercase + Umlaut-Expansion (ä→ae, ö→oe, ü→ue, ß→ss) auf BEIDEN
 *    Seiten („Schön" ↔ „Schoen" matcht dann; webaio wirft Umlaute einfach
 *    raus — die Query-Terme würden spurlos verschwinden).
 *  - Punctuation-Strip (nur [a-z0-9\s-] bleiben — Innerhalb-Wort-
 *    Bindestriche bleiben EIN Term, wie webaio; nur Rand-Bindestriche
 *    fallen), Split an Whitespace.
 *  - Einzeichen-Terme raus (length < 2 — sonst matcht „a" fast alles).
 *  - Stoppwörter raus (MINIMALSET DE+EN, ~28 Terms, hier pflegbar):
 *    Funktionswörter tragen kein Suchsignal, dafür matchen 2-Buchstaben-
 *    Terme wie „at"/"in" sonst in jedem zweiten Titel (Substringspan).
 *    Die Liste ist in EXPANDIERTER Form gepflegt (nach Umlaut-Expansion:
 *    „fuer" statt „für" — der Vergleich läuft auf den expandierten Termen).
 *    BLEIBEN NUR Stoppwörter übrig → ≥ 1 Term-Regel verletzt → der Guard
 *    läuft NICHT (False-Negative-Präferenz: ohne unterscheidbares Signal
 *    ist „nicht urteilbar" ehrlicher als „filler").
 *
 * Match-Regel: SUBSTRING (titleNorm.includes(term)) statt exaktem Token —
 * deckt Komposita/Suffixe ab („aktie" ⊂ „aktien", „musk" ⊂ „muskokarte",
 * deutsche Compounds ohne Wortgrenze).
 *
 * Browser-/playwright-frei — unit-testbar wie urls.ts/consensus.ts
 * (test/serp-quality.test.ts).
 */

/** Top-N-Titel, die der Guard untersucht (S1-Belege: Schwellwert auf Top-3). */
export const FILLER_TOP_N = 3;

/**
 * Untere Grenze urteilbarer SERPs: unter 3 geparsten Titeln ist der
 * Schwellwert nicht aussagekräftig (1 Treffer ohne Overlap wäre sonst
 * automatisch Filler) → nicht urteilbar, KEIN Filler.
 */
export const FILLER_MIN_TITLES = 3;

/**
 * Filler-Schwelle: hits/checked ≤ 1/3 (ganzzahlig: hits × 3 ≤ checked).
 * Bei Top-3 heißt das: 0/3 UND 1/3 → Filler; 2/3 oder 3/3 → relevant.
 */
export const FILLER_RATIO_MAX = 1 / 3;

/**
 * Stoppwörter-Minimalset (DE+EN). Bewusst KLEIN gehalten: jedes Stoppwort
 * entfernt auch Substring-Treffer-Möglichkeiten in Titeln — zu große
 * Listen machen den Guard blind, zu kleine lassen Funktionswort-Terme wie
 * „the"/„und" als Schein-Treffer zählen.
 */
const STOPWORDS: ReadonlySet<string> = new Set([
	// DE: Artikel, Konjunktionen, Präpositionen, Hilfsverben + Fragewörter.
	"der", "die", "das", "dem", "den", "des",
	"ein", "eine", "einen",
	"und", "oder",
	"fuer", "mit", "von", "auf", "im", "am", "zu",
	"wie", "was", "ist",
	// EN: Spiegelbild (Artikel/Konjunktionen/Präpositionen/Fragewörter).
	"the", "a", "an",
	"and", "or",
	"of", "to", "in", "on", "for", "with", "at",
	"how", "what", "is", "are",
]);

/** Ergebnis der Overlap-Prüfung (Diagnostik + Note-Bau in search.ts). */
export interface SerpRelevance {
	/** Top-Titel mit ≥ 1 Query-Term-Treffer (von `checked`). */
	hits: number;
	/** Geprüfte Titel: min(FILLER_TOP_N, titles.length). */
	checked: number;
	/** hits/checked (0, wenn checked = 0 — Defensive). */
	ratio: number;
	/**
	 * Urteilsfähigkeit: ≥ 1 Query-Term NACH Stoppwort-Filter UND
	 * checked ≥ FILLER_MIN_TITLES. false → isFillerSerp() = false.
	 */
	judgeable: boolean;
}

/**
 * Normalisierung für BEIDE Seiten (Query wie Titel): Lowercase, dann
 * Umlaut-Expansion, dann alles außer [a-z0-9\s-] zu Leerzeichen. Das
 * Leerzeichen (statt Löschung) hält Wortgrenzen erhalten — sonst
 * entstünden Quasi-Treffer über Wortübergänge („…Karte|aktion" →
 * „karteaktion").
 */
function normalize(text: string): string {
	return text
		.toLowerCase()
		.replace(/ä/g, "ae")
		.replace(/ö/g, "oe")
		.replace(/ü/g, "ue")
		.replace(/ß/g, "ss")
		.replace(/[^a-z0-9\s-]/g, " ");
}

/**
 * Query-Terme: normalisiert, Split, Einzeichen-Raus, Stoppwörter-Raus,
 * Dedupe (Reihenfolge erhalten). Leere Strings / nur Stoppwörter → [].
 */
export function tokenizeTerms(text: string): string[] {
	const terms: string[] = [];
	for (const raw of normalize(text).split(/\s+/)) {
		// Rand-Bindestriche ab (z. B. „sub-Title" → „title"-Anteil schon
		// per Split; „-foo-" → „foo").
		const term = raw.replace(/^-+|-+$/g, "");
		if (term.length < 2) continue;
		if (STOPWORDS.has(term)) continue;
		if (!terms.includes(term)) terms.push(term);
	}
	return terms;
}

/**
 * Overlap-Prüfung: wie viele der Top-FILLER_TOP_N Titel enthielten min-
 * destens einen Query-Term (Substring, nach gemeinsamer Normalisierung)?
 * `judgeable: false` = nur Stoppwörter als Terme oder < FILLER_MIN_TITLES
 * Titel → nicht urteilbar.
 */
export function serpRelevance(query: string, titles: string[]): SerpRelevance {
	const terms = tokenizeTerms(query);
	const checked = Math.min(FILLER_TOP_N, titles.length);
	let hits = 0;
	for (let i = 0; i < checked; i++) {
		// noUncheckedIndexedAccess: checked ist per Math.min garantiert
		// durch titles.length gedeckelt — die ?? ist reine Typnarierung.
		const norm = normalize(titles[i] ?? "");
		if (terms.some((term) => norm.includes(term))) hits += 1;
	}
	return {
		hits,
		checked,
		ratio: checked > 0 ? hits / checked : 0,
		judgeable: terms.length > 0 && checked >= FILLER_MIN_TITLES,
	};
}

/**
 * Filler-Entscheidung: urteilbar UND hits × 3 ≤ checked (≤ 1/3 der Top-3-
 * Titel trifft einen Query-Term). Ganzzahlige Form statt Float-Vergleich
 * gegen FILLER_RATIO_MAX (1/3 ist in IEEE-754 exakt der gleiche Double an
 * beiden Stellen — aber ganzzahlig ist es absicherungsloser).
 */
export function isFillerSerp(query: string, titles: string[]): boolean {
	const rel = serpRelevance(query, titles);
	return rel.judgeable && rel.hits * 3 <= rel.checked;
}