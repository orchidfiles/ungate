import { logger } from 'src/utils/logger';

type DispatcherClass = new (options: DispatcherOptions) => object;

interface DispatcherOptions {
	allowH2: boolean;
	keepAliveTimeout: number;
}

/** Node's fetch accepts a dispatcher, but the DOM type of its options does not list it. */
interface DispatchedRequestInit extends RequestInit {
	dispatcher?: object;
}

/** Node 26 keeps its own dispatcher under the second key and a compatibility wrapper under the first. */
const dispatcherKeys = [Symbol.for('undici.globalDispatcher.2'), Symbol.for('undici.globalDispatcher.1')];

/** Counted from the last request on a connection, so every request extends it. Node's default is a few seconds. */
const idleConnectionTimeoutMs = 300_000;

/**
 * Keeps Claude requests on HTTP/1.1, where parallel requests use separate connections. Over HTTP/2, the default
 * in Node 26, all chats share one connection, so packet loss or a disconnect on it affects every chat.
 */
export class ClaudeConnections {
	/** Null when this Node version gives no usable dispatcher; requests then use the default connections. */
	private dispatcher: object | null | undefined;

	public async fetch(url: string, init: RequestInit): Promise<Response> {
		if (this.dispatcher === undefined) {
			this.dispatcher = this.createDispatcher();
		}

		const options: DispatchedRequestInit = { ...init };

		if (this.dispatcher) {
			options.dispatcher = this.dispatcher;
		}

		return await fetch(url, options);
	}

	/** Reuses the class of Node's own dispatcher, so proxy settings from the environment still apply. */
	private createDispatcher(): object | null {
		// Node loads fetch, and registers its dispatcher, on the first access to one of the fetch globals.
		Reflect.get(globalThis, 'Response');

		for (const key of dispatcherKeys) {
			const current = Reflect.get(globalThis, key) as object | undefined;

			if (current) {
				const BuiltInDispatcher = current.constructor as DispatcherClass;

				try {
					return new BuiltInDispatcher({ allowH2: false, keepAliveTimeout: idleConnectionTimeoutMs });
				} catch (error) {
					logger.error(`Separate Claude connections are unavailable, using the default ones: ${String(error)}`);

					return null;
				}
			}
		}

		return null;
	}
}
