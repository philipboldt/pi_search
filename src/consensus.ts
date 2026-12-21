import { canonicalUrl } from "./urls.js";
import { applyDomainDedupe, MAX_PER_DOMAIN } from "./dedupe.js";
import { PROVIDER_WEIGHTS } from "./provider.js";
import type {
	EngineId, EngineSearchSection,
} from "./types.js";

/**
 * Consensus-Ranking (R8, plan-r6-r8.md Teil 1.4): über ENGINE-GRENZEN
 * hinweg gemergte Ergebnisliste — webaio-Muster (`scoreAndRankResults`).
 *
 *  1. Buckets per canonicalUrl (src/urls.ts, geteilt mit R6-Pagination):
 *     Host klein, „www." weg, Trailing-Slash weg, Pfad+Query bleiben.
 *     URL-lose Treffer (url: "", resolvedVia: "title") bleiben EINZELN
 *     stehen (eigener Bucket je Treffer — wie dedupe.ts domainOf()).
 *  2. Score = Gewichtssumme der foundIn-Engines (PROVIDER_WEIGHTS:
 *     google 10 / bing 3 / ddg 2) + Consensus-Bonus (n−1)×2 — ein von
 *     MEHREREN Engines gelieferter Treffer rutscht nach vorn.
 *  3. Stabiler Tiebreak: Score absteigend → Engine-Reihenfolge
 *     google > bing > duckduckgo (erstes Vorkommen) → beste Position
 *     im ersten Treffer (konsistent zu „erstes Vorkommen gewinnt").
 *  4. Domain-Cap (max. MAX_PER_DOMAIN je Domain) läuft als REORDER-PASS
 *     NACH dem Scoring (applyDomainDedupe aus dedupe.ts wiederverwen­det —
 *     Overflow rutscht nach hinten statt verdrängt zu werden).
 *  5. foundIn: Engines, deren Sektion die (kanonische) URL gebracht hat
 *     (Reihenfolge = Engine-Priorität google > bing > duckduckgo).
 *
 * Single-Engine-Passthrough: eine Engine → jeder Treffer bleibt einzeln
 * stehen (kein Konsensus möglich), Score = Engine-Gewicht, Reihenfolge =
 * Positionsreihenfolge; der Domain-Cap greift nichts (mapParsedResults/
 * die Engine-Runner dedupen pro Engine schon).
 *
 * Browser-/playwright-frei — unit-testbar (test/consensus.test.ts).
 */

/** Consensus-Bonus je WEITERER Engine, die denselben Treffer bringt. */
export const CONSENSUS_BONUS_PER_ENGINE = 2;

/**
 * Engine-Prioritätsreihenfolge (Tiebreak + foundIn-Reihenfolge):
 * google > bing > duckduckgo — google ist Referenz-/Schwergewichts-
 * Engine (PROVIDER_WEIGHTS google 10), ddg das letzte in FALLBACK_ORDER.
 */
export const CONSENSUS_ENGINE_ORDER: EngineId[] = ["google", "bing", "duckduckgo"];

/** Ein Konsensus-Treffer: über Engines gemergt + Score + Herkunft. */
export interface ConsensusResult {
	/** Repräsentative URL (erstes Vorkommen; "" bei URL-losen Treffern). */
	url: string;
	title: string;
	snippet: string;
	/** Engines, die diesen Treffer gebracht haben (Prioritätsreihenfolge). */
	foundIn: EngineId[];
	/** Score: Gewichtssumme + (foundIn.length − 1) × CONSENSUS_BONUS_PER_ENGINE. */
	score: number;
}

/** Interner Bucket-Zustand vor dem Scoren (Reihenfolge-Merkmale). */
interface Bucket {
	url: string;
	title: string;
	snippet: string;
	foundIn: EngineId[];
	/** Index des ersten Treffer-Engines in CONSENSUS_ENGINE_ORDER. */
	firstEngineRank: number;
	/** Beste Position im ersten Treffer-Engine (stabiler Tiebreak). */
	bestPosition: number;
}

/** Score-Formel (webaio): Gewichtssumme + Consensus-Bonus. */
export function consensusScore(foundIn: EngineId[]): number {
	const weightSum = foundIn.reduce((sum, id) => sum + (PROVIDER_WEIGHTS[id] ?? 0), 0);
	return weightSum + (foundIn.length - 1) * CONSENSUS_BONUS_PER_ENGINE;
}

/**
 * Consensus-Ranking über die Engine-Sektionen: Buckets per
 * canonicalUrl, Score = weightSum + (n−1)×2, stabiler Tiebreak
 * (Engine-Priorität → erste Position), Domain-Cap als Reorder-Pass,
 * Slice auf `limit`. URL-lose Treffer (url: "") stehen einzeln da.
 *
 * @param sections Sektionen nach orchestrateEngines()/Fallback-Kette
 *   (Partial<Record> — nur tatsächlich gefahrene Engines).
 * @param limit    AnzahlTreffer der Suche (numResults) — Slice-Länge.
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
				// URL-loser Treffer: eigener Bucket (bleibt immer erhalten).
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
			// Zweites und Folge-Vorkommen: foundIn anhängen (die Engine-
			// Reihenfolge läuft schon in CONSENSUS_ENGINE_ORDER → sortiert).
			if (!existing.foundIn.includes(id)) existing.foundIn.push(id);
			if (rank < existing.firstEngineRank) {
				existing.firstEngineRank = rank;
				existing.bestPosition = r.position;
				// Repräsentative URL/Titel/Snippet: bestes Vorkommen gewinnt.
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

	// Domain-Cap als Reorder-Pass (Nach dem Scoring, vor dem Slice):
	// max. MAX_PER_DOMAIN je Domain in der Primärliste, Overflow dahinter.
	const results = applyDomainDedupe(ranked, MAX_PER_DOMAIN);
	return results.slice(0, limit).map(({ bucket, score }) => ({
		url: bucket.url,
		title: bucket.title,
		snippet: bucket.snippet,
		foundIn: bucket.foundIn,
		score,
	}));
}