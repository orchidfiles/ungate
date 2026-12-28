import { createServer, type Server } from 'node:http';

import type { FastifyInstance } from 'fastify';
import type { Socket } from 'node:net';

/** How often a further address that is not on this machine yet is tried again. */
const ABSENT_ADDRESS_RETRY_MS = 5000;

/**
 * Listens on each address in `hosts`. The first is Fastify's own server; each further address gets
 * a plain listener that hands requests to it, so routes see the real peer of every socket.
 *
 * Do not put `0.0.0.0` (or `::`) first in a multi-address `UNGATE_HOST` list: on Linux a wildcard
 * bind claims the port on all interfaces, so subsequent addresses fail with `EADDRINUSE`.
 *
 * A further address may belong to an interface that comes and goes, such as a container's veth.
 * While it is absent (`EADDRNOTAVAIL`) it is retried in the background and the other addresses
 * serve; any other failure to listen is fatal. At startup that rejects; in a background retry, or
 * when a listening further server errors, it goes to `onLateFailure`, which by default ends the
 * process so its supervisor restarts it rather than leaving an address unserved while loopback
 * looks healthy.
 */
export class MultiHostListener {
	private readonly extra: Server[] = [];
	private readonly retries = new Set<NodeJS.Timeout>();
	/** Connections of further addresses that sent no request yet; `server.close()` waits for them on Node 22 and 24. */
	private readonly silent = new Set<Socket>();
	private closed = false;

	public constructor(
		private readonly app: FastifyInstance,
		private readonly hosts: string[],
		private readonly port: number,
		private readonly retryMs: number = ABSENT_ADDRESS_RETRY_MS,
		private readonly onLateFailure: (error: unknown) => void = (error) => {
			globalThis.console.error('[ungate] a further listen address failed; exiting', error);
			process.exit(1);
		}
	) {}

	public async listen(): Promise<void> {
		const [first, ...rest] = this.hosts;

		let extraClosed: Promise<unknown> = Promise.resolve();

		// Fastify runs onClose only after its own server has closed, so further addresses stop accepting in preClose.
		// It must not wait for them: Fastify's own server stops accepting after this hook.
		this.app.addHook('preClose', (done) => {
			this.closed = true;
			for (const timer of this.retries) clearTimeout(timer);
			extraClosed = Promise.all(this.extra.map((server) => new Promise((resolve) => server.close(resolve))));
			for (const socket of this.silent) socket.destroy();
			done();
		});
		this.app.addHook('onClose', async () => {
			await extraClosed;
		});

		await this.app.listen({ port: this.port, host: first });

		for (const host of rest) {
			try {
				await this.listenExtra(host);
			} catch (error) {
				if (!this.isAbsentAddress(error)) throw error;
				globalThis.console.log(`[startup] ${host} is not on this machine yet; trying every ${this.retryMs} ms`);
				this.retryLater(host);
			}
		}
	}

	private listenExtra(host: string): Promise<void> {
		const main = this.app.server;
		const server = createServer((request, response) => {
			this.silent.delete(request.socket);
			main.emit('request', request, response);
		});
		server.on('connection', (socket) => {
			this.silent.add(socket);
			socket.once('close', () => this.silent.delete(socket));
		});
		server.keepAliveTimeout = main.keepAliveTimeout;
		server.requestTimeout = main.requestTimeout;
		server.headersTimeout = main.headersTimeout;
		server.setTimeout(main.timeout);

		return new Promise<void>((resolve, reject) => {
			server.once('error', reject);
			server.listen(this.port, host, () => {
				server.off('error', reject);
				server.on('error', (error) => this.onLateFailure(error));
				this.extra.push(server);
				resolve();
			});
		});
	}

	private retryLater(host: string): void {
		const timer = setTimeout(() => {
			this.retries.delete(timer);
			if (this.closed) return;
			this.listenExtra(host).then(
				() => globalThis.console.log(`[startup] listening on ${host}:${this.port}`),
				(error: unknown) => (this.isAbsentAddress(error) ? this.retryLater(host) : this.onLateFailure(error))
			);
		}, this.retryMs);
		this.retries.add(timer);
	}

	private isAbsentAddress(error: unknown): boolean {
		return (error as NodeJS.ErrnoException | undefined)?.code === 'EADDRNOTAVAIL';
	}
}
