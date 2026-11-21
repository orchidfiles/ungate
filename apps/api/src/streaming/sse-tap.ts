import { logger } from 'src/utils/logger';

import { OpenStreams, ServerDraining } from './open-streams';

/** How a tapped stream ended. */
export type SseTapEnd = { kind: 'complete' } | { kind: 'aborted' } | { kind: 'failed'; error: unknown };

/** Reads a provider's events as they pass and turns the end of the stream into a summary. */
export interface SseTapReader<S> {
	/** Decoded text in arrival order; events may be split across calls. */
	read(text: string): void;
	finish(end: SseTapEnd): S;
}

export interface SseTapHooks<S> {
	/** Aborted when the client disconnects; tells a cancel from an upstream failure. */
	signal?: AbortSignal;
	/** Called exactly once, when the stream completes, fails or the client cancels. */
	onEnd: (summary: S) => void;
}

/**
 * Longest an upstream stream may stay silent (no bytes at all) before it is cut. Anthropic pings
 * and Codex progress events keep a working stream well inside it; a dead connection does not.
 */
export const UPSTREAM_IDLE_TIMEOUT_MS = 180_000;

/** The upstream sent nothing for `idleMs`. */
export class UpstreamIdle extends Error {
	constructor(readonly idleMs: number) {
		super(`upstream idle for ${Math.round(idleMs / 1000)}s`);
		this.name = 'UpstreamIdle';
	}
}

/**
 * The next chunk from `reader`, or a rejection with `UpstreamIdle` when none arrives within `ms`
 * (0 waits forever). On idle the read stays pending; the caller cancels the reader, which settles it.
 */
export async function readWithin<T>(reader: ReadableStreamDefaultReader<T>, ms: number): Promise<ReadableStreamReadResult<T>> {
	if (ms <= 0) {
		return reader.read();
	}

	let timer: NodeJS.Timeout | undefined;
	const idle = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new UpstreamIdle(ms)), ms);
	});

	try {
		return await Promise.race([reader.read(), idle]);
	} finally {
		clearTimeout(timer);
	}
}

/**
 * Cuts a silent upstream (or one still open when the server finishes draining) and tells the
 * client, in the provider's own terms, that the stream failed.
 */
export interface SseIdleWatchdog {
	/** Longest wait for the next upstream chunk; 0 disables the idle cut. */
	idleTimeoutMs: number;
	/** One complete SSE frame the client reads as a terminal failure; `message` says why. */
	terminalEvent: (message: string) => string;
}

/**
 * Byte-for-byte passthrough of one SSE body that lets `reader` see each chunk. A downstream cancel
 * cancels the upstream body. A reader or hook that throws is logged and never breaks the stream.
 * With a `watchdog`, an upstream silent for its timeout, or one still open when the server finishes
 * draining, is cancelled and the stream ends with the watchdog's terminal event instead of hanging.
 */
export class SseTap<S> {
	private readonly decoder = new TextDecoder();
	private ended = false;
	/** Rejects when shutdown cuts this stream; raced against every upstream read. */
	private cutter: (cut: ServerDraining) => void = () => undefined;

	constructor(
		private readonly reader: SseTapReader<S>,
		private readonly hooks: SseTapHooks<S>,
		private readonly watchdog?: SseIdleWatchdog
	) {}

	observe(body: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
		const upstream = body.getReader();
		const cutRequested = new Promise<never>((_, reject) => {
			this.cutter = reject;
		});
		cutRequested.catch(() => undefined);

		if (this.watchdog) {
			OpenStreams.add(this.cutter);
		}

		return new ReadableStream<Uint8Array>({
			pull: async (controller) => {
				try {
					const next = readWithin(upstream, this.watchdog?.idleTimeoutMs ?? 0);
					const { done, value } = await Promise.race([next, cutRequested]);

					if (done) {
						// The blank line completes a last event the upstream left unterminated.
						this.read(`${this.decoder.decode()}\n\n`);
						this.end({ kind: 'complete' });
						controller.close();

						return;
					}

					controller.enqueue(value);
					this.read(this.decoder.decode(value, { stream: true }));
				} catch (error) {
					if (this.watchdog && (error instanceof UpstreamIdle || error instanceof ServerDraining)) {
						let message = 'Ungate is restarting; retry the request';

						if (error instanceof UpstreamIdle) {
							message = `Upstream stream stalled: ${error.message}`;
						}

						logger.error(`Cutting SSE stream: ${error.message}`);
						void upstream.cancel(error).catch(() => undefined);
						// A leading blank line closes any event the upstream left half-sent.
						controller.enqueue(new TextEncoder().encode(`\n\n${this.watchdog.terminalEvent(message)}`));
						this.end({ kind: 'failed', error });
						controller.close();

						return;
					}

					this.end({ kind: 'failed', error });
					controller.error(error);
				}
			},
			cancel: (reason) => {
				this.end({ kind: 'aborted' });

				return upstream.cancel(reason).catch(() => undefined);
			}
		});
	}

	private read(text: string): void {
		try {
			this.reader.read(text);
		} catch (error) {
			logger.error(`Stream reader failed: ${String(error)}`);
		}
	}

	private end(how: SseTapEnd): void {
		if (this.ended) {
			return;
		}

		this.ended = true;
		OpenStreams.remove(this.cutter);
		let cause = how;

		if (this.hooks.signal?.aborted) {
			cause = { kind: 'aborted' };
		}

		try {
			this.hooks.onEnd(this.reader.finish(cause));
		} catch (error) {
			logger.error(`Stream end hook failed: ${String(error)}`);
		}
	}
}
