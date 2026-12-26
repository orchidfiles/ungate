import { ConnectFrameReader } from './connect-frame-reader';
import { ProxyLog } from './proxy-log';

interface ConnectErrorDetail {
	debug?: unknown;
}

interface EndStreamMessage {
	error?: { code?: string; message?: string; details?: ConnectErrorDetail[] };
}

const maxLoggedLength = 600;

/** Logs the error a Connect stream ended with. Only reads the stream; never throws. */
export class AgentResponseObserver {
	private readonly reader = new ConnectFrameReader();
	private isStopped = false;

	constructor(private readonly label: string) {}

	public push(chunk: Buffer): void {
		if (this.isStopped) {
			return;
		}

		try {
			for (const frame of this.reader.push(chunk)) {
				if (frame.isEndStream) {
					this.logEnd(JSON.parse(frame.getMessage().toString('utf8')) as EndStreamMessage);
				}
			}
		} catch (error) {
			this.isStopped = true;
			ProxyLog.warn(`${this.label} cannot read the response: ${String(error)}`);
		}
	}

	private logEnd(message: EndStreamMessage): void {
		const { error } = message;

		if (error === undefined) {
			return;
		}

		const details = (error.details ?? []).map((detail) => detail.debug).filter((debug) => debug !== undefined);
		const text = `${error.code ?? 'unknown'}: ${error.message ?? ''} ${JSON.stringify(details)}`;

		ProxyLog.warn(`${this.label} Cursor server error ${this.redact(text).slice(0, maxLoggedLength)}`);
	}

	/** Long unbroken strings can be keys, tokens or encoded payloads. */
	private redact(text: string): string {
		return text.replace(/[A-Za-z0-9_+/=-]{24,}/g, '[redacted]');
	}
}
