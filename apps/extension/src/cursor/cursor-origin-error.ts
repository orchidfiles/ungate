export class CursorOriginError extends Error {
	constructor() {
		super('Refusing to connect to a non-Cursor origin');
		this.name = 'CursorOriginError';
	}
}
