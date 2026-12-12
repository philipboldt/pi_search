/** Google hat eine Captcha-/Bot-Prüfung ausgelöst. Der Aufrufer soll abbrechen, nicht umgehen. */
export class CaptchaError extends Error {
	constructor(message = "Google hat eine Captcha-Prüfung ausgelöst. Abbruch – kein Bypass.") {
		super(message);
		this.name = "CaptchaError";
	}
}

/** Allgemeine Fehler bei der Google-Suche. */
export class GoogleSearchError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "GoogleSearchError";
	}
}
