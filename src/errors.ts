/** Google triggered a captcha/bot check. The caller should abort, not bypass. */
export class CaptchaError extends Error {
	constructor(message = "Google hat eine Captcha-Prüfung ausgelöst. Abbruch – kein Bypass.") {
		super(message);
		this.name = "CaptchaError";
	}
}

/** General errors during the Google search. */
export class GoogleSearchError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "GoogleSearchError";
	}
}
