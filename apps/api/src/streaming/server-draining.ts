/**
 * The server is shutting down and cut this stream. The message goes to analytics; clients get
 * `OpenStreams.clientMessage`.
 */
export class ServerDraining extends Error {
	constructor() {
		super('Ungate shut down before the stream finished');
		this.name = 'ServerDraining';
	}
}
