import type { DeadlineController } from "./deadline.js";
import { GoogleSearchError } from "./errors.js";

/**
 * Browser-/playwright-freie Laufzeit-Helfer (S5/V5 aus plan-refactor-v2.md):
 * die dreifach existierenden Rand-Duplikate (broker.ts/resolveGoto.ts-
 * sleep(), duckduckgo.ts-raceAbort() + step/aborted-Muster in search.ts,
 * aiSearch.ts, duckduckgo.ts) laufen hier zusammen — reine Verschiebung +
 * Vereinheitlichung, keine Verhaltensänderung.
 *
 * Kein playwright, kein pi — reine Node-Primitiva (Timer, Promise,
 * AbortSignal), damit die Helpers auch unit-testbar sind (test/runtime.test.ts).
 */

/**
 * Signal-fähiger Sleep: löst nach ms auf ("done") ODER früh ab, wenn das
 * Signal abbricht ("aborted") statt der vollen Dauer zu warten.
 *
 * Semantik = die stärkste der bisherigen drei Varianten (resolveGoto.ts):
 * - resolveGoto.ts: Abbruch-Erkennung in den Deferred-Ketten (outcome ===
 *   "aborted" → Kette beenden) — unverändert.
 * - broker.ts: Poll-Schleifen rufen `sleep(ms)` ohne Signal auf und
 *   ignorieren die Rückgabe — `"done"` ohne Signal ist deckungsgleich.
 *
 * Ein bereits abgebrochenes Signal liefert sofort `"aborted"` (kein Timer).
 */
export function sleep(ms: number, signal?: AbortSignal): Promise<"done" | "aborted"> {
	if (signal?.aborted) return Promise.resolve("aborted");
	return new Promise((resolve) => {
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve("done");
		}, ms);
		function onAbort(): void {
			clearTimeout(timer);
			resolve("aborted");
		}
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

/**
 * Playwright-Promise gegen ein AbortSignal racing (goto/waitForSelector
 * haben KEIN signal-Option): Abbruch → GoogleSearchError, die Page stirbt
 * im finally. Listener wird nach Lauf Ende wieder abgehängt.
 * 1:1 aus src/duckduckgo.ts (S5/V5: nur dorthin verschoben).
 */
export function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
	if (!signal) return promise;
	if (signal.aborted) return Promise.reject(new GoogleSearchError("Abgebrochen (Signal)."));
	return new Promise<T>((resolve, reject) => {
		const onAbort = () => reject(new GoogleSearchError("Abgebrochen (Signal)."));
		signal.addEventListener("abort", onAbort, { once: true });
		promise.then(resolve, reject).finally(() => {
			signal.removeEventListener("abort", onAbort);
		});
	});
}

/**
 * User-Signal + Rest-Budget-Deadline zu EINEM Signal verkettet (D2):
 * AbortSignal.any() für raceAbort(); kein Deadline-Option → nur das
 * User-Signal (bzw. undefined). Ein bereits abgelaufenes Budget liefert
 * kein Timeout-Signal (der 1-ms-Cap in goto/waitForSelector fängt es ab).
 *
 * 1:1 aus src/duckduckgo.ts (A3 aus plan-bing-ddg-ai.md: dorthin gezogen,
 * damit duckduckgo.ts UND bing.ts dieselbe Verkettung importieren —
 * raceAbort() wohnt hier schon, sonst wäre es ein Duplikat).
 */
export function combinedSignal(
	user: AbortSignal | undefined,
	deadline: DeadlineController | undefined,
): AbortSignal | undefined {
	const parts: AbortSignal[] = [];
	if (user) parts.push(user);
	if (deadline) {
		const remaining = deadline.remainingMs();
		if (remaining > 0) parts.push(AbortSignal.timeout(remaining));
	}
	if (parts.length === 0) return undefined;
	const only = parts.length === 1 ? parts[0] : undefined;
	return only ?? AbortSignal.any(parts);
}

/**
 * Optionen-Subset der step-Factory (SearchOptions subsetten das strukturell).
 * `| undefined` explizit: exactOptionalPropertyTypes — die Aufrufer
 * (search.ts/aiSearch.ts/duckduckgo.ts) reichen ihre optionalen
 * properties direkt durch.
 */
export interface StepOptions {
	/** Fortschritts-Callback für die Tool-UI. */
	onProgress?: ((message: string) => void) | undefined;
	/** Abbruch-Signal (z. B. Pi-Tool-Abbruch via Esc). */
	signal?: AbortSignal | undefined;
}

/**
 * step-Factory: Schritt melden + Abbruch prüfen — die in search.ts,
 * aiSearch.ts und duckduckgo.ts dreifach identische Closure
 * (onProgress?.(msg) + signal.aborted → throw GoogleSearchError).
 *
 * Fehler-Typ/Message bewusst IDENTISCH ("Abgebrochen (Signal).") — Tests
 * und Diagnosen greifen daran. Kein Signal → keine Abbruchprüfung.
 */
export function makeStep(options: StepOptions): (msg: string) => void {
	return (msg: string): void => {
		options.onProgress?.(msg);
		if (options.signal?.aborted) throw new GoogleSearchError("Abgebrochen (Signal).");
	};
}