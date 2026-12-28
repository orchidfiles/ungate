import { setTimeout } from 'node:timers/promises';

import { logger } from 'src/utils/logger';

import { OpenStreams } from './streaming/open-streams';

import type { SocketBridgeTransport } from './proxy/cursor-bridge-transport';
import type { FastifyInstance } from 'fastify';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Socket } from 'node:net';

/** How long a stopping API lets open requests and streams finish before cutting them. */
const DRAIN_TIMEOUT_MS = 30_000;
/** After the cut, how long clients get to read their terminal event before connections close. */
const CUT_GRACE_MS = 2_000;

const SIGNALS = ['SIGTERM', 'SIGINT', 'SIGHUP'] as const;

/**
 * Stops the API without dropping work mid-answer. Create it before the server listens: it has to
 * see every request to know which connections are still busy.
 */
export class ServerShutdown {
	/** Connections with an unfinished response, on every listen address. */
	private readonly busy = new Set<Socket>();
	private draining = false;
	private hurry: () => void = () => undefined;
	private readonly hurried = new Promise<false>((resolve) => {
		this.hurry = () => resolve(false);
	});

	constructor(private readonly app: FastifyInstance) {
		// `MultiHostListener` hands requests of further addresses to this server, so they are seen here too.
		app.server.on('request', (request: IncomingMessage, response: ServerResponse) => {
			const { socket } = request;
			this.busy.add(socket);
			response.once('close', () => this.onResponseClosed(socket));
		});
	}

	/**
	 * Stops accepting connections and lets open requests and streams finish for up to `drainMs` or
	 * until a second signal. Streams still open then end with a terminal error event, so the client
	 * retries instead of hanging, and the remaining connections are closed.
	 */
	async drain(drainMs = DRAIN_TIMEOUT_MS): Promise<void> {
		this.draining = true;
		const closed = this.app.close().then(() => true);
		this.closeIdle();

		const drained = await Promise.race([closed, this.hurried, this.expire(drainMs)]);

		if (drained) {
			return;
		}

		const cut = OpenStreams.cutAll();
		logger.log(`[shutdown] drain window over; ended ${cut} open stream(s)`);

		const closedAfterCut = await Promise.race([closed, this.expire(CUT_GRACE_MS)]);

		if (closedAfterCut) {
			return;
		}

		for (const socket of this.busy) {
			socket.destroy();
		}

		this.app.server.closeAllConnections();
		// Bounded, so a close that never completes cannot keep the process alive.
		await Promise.race([closed, this.expire(CUT_GRACE_MS)]);
	}

	/**
	 * On SIGTERM/SIGINT/SIGHUP: drain the server, remove the bridge socket, then re-raise the signal
	 * so whoever stopped the API still sees it exit by that signal. A second signal ends the drain
	 * window at once. One handler owns the exit, so no cleanup step can end the process early.
	 */
	onSignal(transport: Pick<SocketBridgeTransport, 'close'> | null): void {
		const handle = (signal: NodeJS.Signals) => {
			if (this.draining) {
				this.hurry();

				return;
			}

			globalThis.console.log(`[shutdown] ${signal}: draining (open streams: ${OpenStreams.count()})`);
			void this.drain()
				.catch((error: unknown) => logger.error('[shutdown] drain failed:', error))
				.then(() => transport?.close())
				.catch((error: unknown) => logger.error('[shutdown] closing the bridge failed:', error))
				.finally(() => {
					for (const other of SIGNALS) {
						process.removeListener(other, handle);
					}

					process.kill(process.pid, signal);
				});
		};

		for (const signal of SIGNALS) {
			process.on(signal, handle);
		}
	}

	/** A kept-alive connection would otherwise hold the closing server open after its last response. */
	private onResponseClosed(socket: Socket): void {
		this.busy.delete(socket);

		if (this.draining) {
			socket.destroySoon();
			this.closeIdle();
		}
	}

	/** Node does not count a connection that never sent a request as idle, so close all once none is busy. */
	private closeIdle(): void {
		if (this.busy.size === 0) {
			this.app.server.closeAllConnections();
		}
	}

	private expire(ms: number): Promise<false> {
		return setTimeout(ms, false as const, { ref: false });
	}
}
