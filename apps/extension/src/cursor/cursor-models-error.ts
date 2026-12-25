export class CursorModelsError extends Error {
	constructor(
		readonly kind: 'auth' | 'upstream',
		message: string
	) {
		super(message);
		this.name = 'CursorModelsError';
	}
}
