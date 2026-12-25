export class PacerTimeoutError extends Error {
	constructor() {
		super('Timed out waiting for a Cursor request slot');
		this.name = 'PacerTimeoutError';
	}
}
