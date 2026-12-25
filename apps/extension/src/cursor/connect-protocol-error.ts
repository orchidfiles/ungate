export class ConnectProtocolError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'ConnectProtocolError';
	}
}
