/** Input Cursor's `RunInference` cannot represent; surfaced to the client as a 400. */
export class CursorRequestError extends Error {
	readonly status = 400;

	constructor(message: string) {
		super(message);
		this.name = 'CursorRequestError';
	}
}
