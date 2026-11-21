import { setTimeout } from 'node:timers/promises';

import { logger } from 'src/utils/logger';

import { OpenStreams } from './streaming/open-streams';

import type { SocketBridgeTransport } from './proxy/cursor-bridge-transport';
import type { FastifyInstance } from 'fastify';

/** How long a stopping API lets open requests and streams finish before cutting them. */
const DRAIN_TIMEOUT_MS = 30_000;
/** After the cut, how long clients get to read their terminal event before connections close. */
const CUT_GRACE_MS = 2_000;
const REAP_INTERVAL_MS = 50;

const SIGNALS = ['SIGTERM', 'SIGINT', 'SIGHUP'] as const;

export class ServerShutdown {
	/**
	 * Stops the API without dropping work mid-answer: stop accepting connections, let open requests
	 * and streams finish for up to `drainMs`, then end the streams still open with their provider's
	 * terminal error event (so the client retries instead of hanging), and close what remains.
	 */
	static async drain(app: FastifyInstance, drainMs = DRAIN_TIMEOUT_MS): Promise<void> {
		const closed = app.close().then(() => true);
		const drained = await Promise.race([closed, this.expire(drainMs)]);

		if (drained) {
			return;
		}

		const cut = OpenStreams.cutAll();
		logger.log(`[shutdown] drain window over; ended ${cut} open stream(s)`);
		// Connections that went idle after close() started are not reaped by it; reap them as they finish.
		const reap = setInterval(() => app.server.closeIdleConnections(), REAP_INTERVAL_MS);
		const finished = await Promise.race([closed, this.expire(CUT_GRACE_MS)]).finally(() => clearInterval(reap));

		if (finished) {
			return;
		}

		app.server.closeAllConnections();
		// Bounded: a connection on a further `UNGATE_HOST` address is not covered by closeAllConnections.
		await Promise.race([closed, this.expire(CUT_GRACE_MS)]);
	}

	/**
	 * On SIGTERM/SIGINT/SIGHUP: drain the server, remove the bridge socket, then re-raise the signal
	 * so whoever stopped the API still sees it exit by that signal. One handler owns the exit, so no
	 * cleanup step can end the process before the drain finishes.
	 */
	static onSignal(app: FastifyInstance, transport: SocketBridgeTransport | null): void {
		const handle = (signal: NodeJS.Signals) => {
			for (const other of SIGNALS) {
				process.removeListener(other, handle);
			}

			globalThis.console.log(`[shutdown] ${signal}: draining (open streams: ${OpenStreams.count()})`);
			void this.drain(app)
				.catch((error: unknown) => logger.error('[shutdown] drain failed:', error))
				.then(() => transport?.close())
				.finally(() => process.kill(process.pid, signal));
		};

		for (const signal of SIGNALS) {
			process.once(signal, handle);
		}
	}

	private static expire(ms: number): Promise<false> {
		return setTimeout(ms, false as const, { ref: false });
	}
}
