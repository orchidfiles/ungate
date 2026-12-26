export type ClientKeyErrorCode = 'client_not_found' | 'settings_client';

export class ClientKeyError extends Error {
	constructor(
		readonly code: ClientKeyErrorCode,
		message: string
	) {
		super(message);
		this.name = 'ClientKeyError';
	}
}
