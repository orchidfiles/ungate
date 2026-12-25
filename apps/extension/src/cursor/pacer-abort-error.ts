export class PacerAbortError extends Error {
	constructor() {
		super('aborted');
		this.name = 'PacerAbortError';
	}
}
