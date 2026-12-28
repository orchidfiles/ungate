type Cutter = () => void;

interface ChatCutError {
	error: { message: string; type: string; code: string };
}

const cutters = new Set<Cutter>();

/**
 * Client streams now open, so a stopping server can end them with a terminal error event instead of
 * dropping the connection. Every handler that streams to a client adds a cutter when the stream
 * starts and removes it when the stream ends for any reason.
 */
export class OpenStreams {
	static readonly clientMessage = 'Ungate is restarting; retry the request';

	/** The last event of a cut `/v1/chat/completions` stream; no finish reason or `[DONE]` follows it. */
	static chatError(): ChatCutError {
		const cut: ChatCutError = { error: { message: this.clientMessage, type: 'api_error', code: 'server_restarting' } };

		return cut;
	}

	static add(cutter: Cutter): void {
		cutters.add(cutter);
	}

	static remove(cutter: Cutter): void {
		cutters.delete(cutter);
	}

	static count(): number {
		return cutters.size;
	}

	/** Ends every open stream; returns how many there were. */
	static cutAll(): number {
		const open = [...cutters];

		for (const cutter of open) {
			cutter();
		}

		return open.length;
	}
}
