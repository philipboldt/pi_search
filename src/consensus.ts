import { canonicalUrl } from "./urls.js";
import { applyDomainDedupe, MAX_PER_DOMAIN } from "./dedupe.js";
import { PROVIDER_WEIGHTS } from "./provider.js";
import type {
	EngineId, EngineSearchSection,
} from "./types.js";

/**
 * Consensus ranking (R8, plan-r6-r8.md part 1.4): result list merged
 * ACROSS ENGINE BOUNDARIES — webaio pattern (`scoreAndRankResults`).
 *
 *  1. Buckets per canonicalUrl (src/urls.ts, shared with R6 pagination):
 *     host lowercase, „www." off, trailing slash off, path+query stay.
 *     URL-less results (url: "", resolvedVia: "title") stay SINGLE
 *     (own bucket per result — like dedupe.ts domainOf()).
 *  2. Score = weight sum of the foundIn engines (PROVIDER_WEIGHTS:
 *     google 10 / bing 3 / ddg 2) + consensus bonus (n−1)×2 — a result
 *     delivered by SEVERAL engines slides to the front.
 *  3. Stable tiebreak: score descending → engine order
 *     google > bing > duckduckgo (first occurrence) → best position
 *     in the first result (consistent with „first occurrence wins").
 *  4. Domain cap (max. MAX_PER_DOMAIN per domain) runs as a REORDER PASS
 *     AFTER the scoring (applyDomainDedupe from dedupe.ts reused —
 *     overflow slides to the back instead of being displaced).
 *  5. foundIn: engines whose section brought the (canonical) URL
 *     (order = engine priority google > bing > duckduckgo).
 *
 * Single-engine passthrough: one engine → every result stays single
 * (no consensus possible), score = engine weight, order =
 * position order; the domain cap does nothing (mapParsedResults/
 * the engine runners already dedupe per engine).
 *
 * Browser-/playwright-free — unit-testable (test/consensus.test.ts).
 */

/** Consensus bonus per FURTHER engine that brings the same result. */
export const CONSENSUS_BONUS_PER_ENGINE = 2;

/**
 * Engine priority order (tiebreak + foundIn order):
 * google > bing > duckduckgo — google is the reference/heavyweight
 * engine (PROVIDER_WEIGHTS google 10), ddg the last in FALLBACK_ORDER.
 */
export const CONSENSUS_ENGINE_ORDER: EngineId[] = ["google", "bing", "duckduckgo"];

/** A consensus result: merged across engines + score + origin. */
export interface ConsensusResult {
	/** Representative URL (first occurrence; "" for URL-less results). */
	url: string;
	title: string;
	snippet: string;
	/** Engines that brought this result (priority order). */
	foundIn: EngineId[];
	/** Score: weight sum + (foundIn.length − 1) × CONSENSUS_BONUS_PER_ENGINE. */
	score: number;
}

/** Internal bucket state before scoring (order characteristics). */
interface Bucket {
	url: string;
	title: string;
	snippet: string;
	foundIn: EngineId[];
	/** Index of the first result engine in CONSENSUS_ENGINE_ORDER. */
	firstEngineRank: number;
	/** Best position in the first result engine (stable tiebreak). */
	bestPosition: number;
}

/** Score formula (webaio): weight sum + consensus bonus. */
export function consensusScore(foundIn: EngineId[]): number {
	const weightSum = foundIn.reduce((sum, id) => sum + (PROVIDER_WEIGHTS[id] ?? 0), 0);
	return weightSum + (foundIn.length - 1) * CONSENSUS_BONUS_PER_ENGINE;
}

/**
 * Consensus ranking over the engine sections: buckets per
 * canonicalUrl, score = weightSum + (n−1)×2, stable tiebreak
 * (engine priority → first position), domain cap as reorder pass,
 * slice on `limit`. URL-less results (url: "") stand single.
 *
 * @param sections sections after orchestrateEngines()/fallback chain
 *   (Partial<Record> — only actually driven engines).
 * @param limit    result count of the search (numResults) — slice length.
 */
export function rankConsensus(
	sections: Partial<Record<EngineId, EngineSearchSection>>,
	limit: number,
): ConsensusResult[] {
	const buckets = new Map<string, Bucket>();
	let urlless = 0;
	for (const id of CONSENSUS_ENGINE_ORDER) {
		const section = sections[id];
		if (section === undefined) continue;
		const rank = CONSENSUS_ENGINE_ORDER.indexOf(id);
		for (const r of section.results) {
			const key = canonicalUrl(r.url);
			if (key === null) {
				// URL-less result: own bucket (always stays).
				const bucket: Bucket = {
					url: r.url,
					title: r.title,
					snippet: r.snippet,
					foundIn: [id],
					firstEngineRank: rank,
					bestPosition: r.position,
				};
				buckets.set(`\u0000urlless#${(urlless += 1)}`, bucket);
				continue;
			}
			const existing = buckets.get(key);
			if (existing === undefined) {
				buckets.set(key, {
					url: r.url,
					title: r.title,
					snippet: r.snippet,
					foundIn: [id],
					firstEngineRank: rank,
					bestPosition: r.position,
				});
				continue;
			}
			// Second and later occurrence: append foundIn (the engine
			// order already runs in CONSENSUS_ENGINE_ORDER → sorted).
			if (!existing.foundIn.includes(id)) existing.foundIn.push(id);
			if (rank < existing.firstEngineRank) {
				existing.firstEngineRank = rank;
				existing.bestPosition = r.position;
				// Representative URL/title/snippet: best occurrence wins.
				existing.url = r.url;
				existing.title = r.title;
				existing.snippet = r.snippet;
			}
		}
	}

	const ranked = [...buckets.values()]
		.map((bucket) => ({ url: bucket.url, bucket, score: consensusScore(bucket.foundIn) }))
		.sort((a, b) => {
			if (b.score !== a.score) return b.score - a.score;
			if (a.bucket.firstEngineRank !== b.bucket.firstEngineRank) {
				return a.bucket.firstEngineRank - b.bucket.firstEngineRank;
			}
			return a.bucket.bestPosition - b.bucket.bestPosition;
		});

	// Domain cap as reorder pass (after the scoring, before the slice):
	// max. MAX_PER_DOMAIN per domain in the primary list, overflow behind.
	const results = applyDomainDedupe(ranked, MAX_PER_DOMAIN);
	return results.slice(0, limit).map(({ bucket, score }) => ({
		url: bucket.url,
		title: bucket.title,
		snippet: bucket.snippet,
		foundIn: bucket.foundIn,
		score,
	}));
}