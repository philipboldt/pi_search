/**
 * SERP quality guard: filler detection (plan-bing-repair.md section B,
 * step s2).
 *
 * Problem (s1 diagnosis): Bing fills the `li.b_algo` slots PER LOAD with
 * foreign popular pages for intent-ambiguous queries (Adam&Eva, Yahoo
 * Mail, Google Maps, Porsche, phone book, …) — status ok, correct
 * doc.title, but 0 relevance. The fill is state-bound to
 * (query class × load) and not repairable client-side; the guard
 * recognizes the state, so bingEngineRun() (src/search.ts) can
 * append a filler note, which via ZERO_HIT_DRIFT_RE (src/provider.ts)
 * counts as a failure in classifyFallback()/outcomeFailureReason() → health store.
 *
 * Signal: query-term overlap of the parsed top titles (S1 evidence: correct
 * SERPs ≥ 2/3 of the top-3 titles — 15/15 loads; all 12+ observed
 * filler loads 0/3). The 1/3 grey zone (exactly 1 hit) we rate as
 * FILLER: false-positive cost = 1 retry/fallback navigation,
 * false-negative cost = junk goes out as a result — asymmetric
 * in favor of the guard.
 *
 * Tokenizer (template: webaio src/bm25.ts tokenize(), with two
 * improvements — umlaut EXPANSION instead of strip and substring matching):
 *  - Lowercase + umlaut expansion (ä→ae, ö→oe, ü→ue, ß→ss) on BOTH
 *    sides („Schön" ↔ „Schoen" then matches; webaio simply throws
 *    umlauts out — the query terms would vanish without a trace).
 *  - Punctuation strip (only [a-z0-9\s-] remain — intra-word
 *    hyphens stay ONE term, like webaio; only edge hyphens
 *    fall away), split on whitespace.
 *  - Single-character terms out (length < 2 — otherwise „a" matches almost everything).
 *  - Stopwords out (MINIMAL SET DE+EN, ~28 terms, maintainable here):
 *    function words carry no search signal, and otherwise 2-letter
 *    terms like „at"/„in" match in every second title via substring (substring span).
 *    The list is maintained in EXPANDED form (after umlaut expansion:
 *    „fuer" instead of „für" — the comparison runs on the expanded terms).
 *    ONLY stopwords remain → ≥ 1 term rule violated → the guard
 *    does NOT run (false-negative preference: without a distinguishable signal
 *    „not judgeable" is more honest than „filler").
 *
 * Match rule: SUBSTRING (titleNorm.includes(term)) instead of exact token —
 * covers compounds/suffixes („aktie" ⊂ „aktien", „musk" ⊂ „muskokarte",
 * German compounds without word boundary).
 *
 * Browser-/playwright-free — unit-testable like urls.ts/consensus.ts
 * (test/serp-quality.test.ts).
 */

/** Top-N titles the guard examines (S1 evidence: threshold on top-3). */
export const FILLER_TOP_N = 3;

/**
 * Lower bound for judgeable SERPs: below 3 parsed titles the
 * threshold is not meaningful (1 hit without overlap would otherwise
 * be automatically filler) → not judgeable, NOT filler.
 */
export const FILLER_MIN_TITLES = 3;

/**
 * Filler threshold: hits/checked ≤ 1/3 (integer form: hits × 3 ≤ checked).
 * For top-3 that means: 0/3 AND 1/3 → filler; 2/3 or 3/3 → relevant.
 */
export const FILLER_RATIO_MAX = 1 / 3;

/**
 * Stopword minimal set (DE+EN). Deliberately kept SMALL: every stopword
 * also removes substring-hit possibilities in titles — lists that are
 * too big make the guard blind, too small ones let function-word terms like
 * „the"/„und" count as apparent hits.
 */
const STOPWORDS: ReadonlySet<string> = new Set([
	// DE: articles, conjunctions, prepositions, auxiliary verbs + question words.
	"der", "die", "das", "dem", "den", "des",
	"ein", "eine", "einen",
	"und", "oder",
	"fuer", "mit", "von", "auf", "im", "am", "zu",
	"wie", "was", "ist",
	// EN: mirror image (articles/conjunctions/prepositions/question words).
	"the", "a", "an",
	"and", "or",
	"of", "to", "in", "on", "for", "with", "at",
	"how", "what", "is", "are",
]);

/** Result of the overlap check (diagnostics + note building in search.ts). */
export interface SerpRelevance {
	/** Top titles with ≥ 1 query-term hit (of `checked`). */
	hits: number;
	/** Checked titles: min(FILLER_TOP_N, titles.length). */
	checked: number;
	/** hits/checked (0 if checked = 0 — defensive). */
	ratio: number;
	/**
	 * Judgeability: ≥ 1 query term AFTER stopword filter AND
	 * checked ≥ FILLER_MIN_TITLES. false → isFillerSerp() = false.
	 */
	judgeable: boolean;
}

/**
 * Normalization for BOTH sides (query as well as title): lowercase, then
 * umlaut expansion, then everything outside [a-z0-9\s-] to whitespace. The
 * whitespace (instead of deletion) keeps word boundaries — otherwise
 * quasi-hits would arise across word transitions („…Karte|aktion" →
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
 * Query terms: normalized, split, single-character out, stopwords out,
 * dedupe (order preserved). Empty strings / only stopwords → [].
 */
export function tokenizeTerms(text: string): string[] {
	const terms: string[] = [];
	for (const raw of normalize(text).split(/\s+/)) {
		// Edge hyphens off (e. g. „sub-Title" → „title"-part already
		// handled by the split; „-foo-" → „foo").
		const term = raw.replace(/^-+|-+$/g, "");
		if (term.length < 2) continue;
		if (STOPWORDS.has(term)) continue;
		if (!terms.includes(term)) terms.push(term);
	}
	return terms;
}

/**
 * Overlap check: how many of the top FILLER_TOP_N titles contained at
 * least one query term (substring, after shared normalization)?
 * `judgeable: false` = only stopwords as terms or < FILLER_MIN_TITLES
 * titles → not judgeable.
 */
export function serpRelevance(query: string, titles: string[]): SerpRelevance {
	const terms = tokenizeTerms(query);
	const checked = Math.min(FILLER_TOP_N, titles.length);
	let hits = 0;
	for (let i = 0; i < checked; i++) {
		// noUncheckedIndexedAccess: checked is guaranteed by Math.min to be
		// capped by titles.length — the ?? is pure type appeasement.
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
 * Filler decision: judgeable AND hits × 3 ≤ checked (≤ 1/3 of the top-3
 * titles hits a query term). Integer form instead of float comparison
 * against FILLER_RATIO_MAX (1/3 is in IEEE-754 exactly the same double on
 * both sides — but integer form is the more safeguarded one).
 */
export function isFillerSerp(query: string, titles: string[]): boolean {
	const rel = serpRelevance(query, titles);
	return rel.judgeable && rel.hits * 3 <= rel.checked;
}