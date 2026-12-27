import { request, type Server as HttpServer } from 'node:http';
import { Server, type AddressInfo } from 'node:net';

import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { MultiHostListener } from 'src/multi-host-listener';

function get(host: string, port: number, path: string): Promise<{ status: number; body: string }> {
	return new Promise((resolve, reject) => {
		const req = request({ host, port, path, method: 'GET' }, (res) => {
			let body = '';
			res.setEncoding('utf8');
			res.on('data', (chunk: string) => (body += chunk));
			res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
		});
		req.on('error', reject);
		req.end();
	});
}

async function freePort(): Promise<number> {
	const probe = Fastify();
	await probe.listen({ port: 0, host: '127.0.0.1' });
	const port = (probe.server.address() as AddressInfo).port;
	await probe.close();

	return port;
}

async function hasIpv6Loopback(): Promise<boolean> {
	const probe = Fastify();
	try {
		await probe.listen({ port: 0, host: '::1' });

		return true;
	} catch {
		return false;
	} finally {
		await probe.close();
	}
}

const ipv6 = await hasIpv6Loopback();

describe('MultiHostListener', () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it.skipIf(!ipv6)('serves the same routes on every address, each request seeing its own peer', async () => {
		const app = Fastify({ logger: false });
		app.get('/peer', async (req) => ({ peer: req.socket.remoteAddress }));
		const port = await freePort();

		await new MultiHostListener(app, ['127.0.0.1', '::1'], port).listen();

		expect(await get('127.0.0.1', port, '/peer')).toEqual({ status: 200, body: JSON.stringify({ peer: '127.0.0.1' }) });
		expect(await get('::1', port, '/peer')).toEqual({ status: 200, body: JSON.stringify({ peer: '::1' }) });

		await app.close();
		await expect(get('::1', port, '/peer')).rejects.toThrow();
	});

	it.skipIf(!ipv6)('applies Fastify server timeouts to further listeners', async () => {
		const app = Fastify({ logger: false, requestTimeout: 1234, keepAliveTimeout: 4321, connectionTimeout: 5678 });
		const port = await freePort();
		const created: Server[] = [];
		const listen = Server.prototype.listen;
		const spy = vi.spyOn(Server.prototype, 'listen').mockImplementation(function (this: Server, ...args: unknown[]) {
			if (args[1] === '::1') created.push(this);

			return listen.apply(this, args as Parameters<Server['listen']>);
		});

		await new MultiHostListener(app, ['127.0.0.1', '::1'], port).listen();
		spy.mockRestore();

		const extra = created[0] as HttpServer;
		expect(extra.requestTimeout).toBe(1234);
		expect(extra.keepAliveTimeout).toBe(4321);
		expect(extra.timeout).toBe(5678);

		await app.close();
	});

	it.skipIf(!ipv6)('hands an error from a listening further server to onLateFailure', async () => {
		const app = Fastify({ logger: false });
		const port = await freePort();
		const created: Server[] = [];
		const listen = Server.prototype.listen;
		const spy = vi.spyOn(Server.prototype, 'listen').mockImplementation(function (this: Server, ...args: unknown[]) {
			if (args[1] === '::1') created.push(this);

			return listen.apply(this, args as Parameters<Server['listen']>);
		});
		const failures: unknown[] = [];

		await new MultiHostListener(app, ['127.0.0.1', '::1'], port, 10, (error) => failures.push(error)).listen();
		spy.mockRestore();

		const broken = new Error('socket broke');
		created[0]?.emit('error', broken);
		expect(failures).toEqual([broken]);

		await app.close();
	});

	it('serves the other addresses while one is not on this machine, and stops retrying on close', async () => {
		const app = Fastify({ logger: false });
		app.get('/health', async () => ({ ok: true }));
		const port = await freePort();

		const listen = Server.prototype.listen;
		let tries = 0;
		const spy = vi.spyOn(Server.prototype, 'listen').mockImplementation(function (this: Server, ...args: unknown[]) {
			if (args[1] === '192.0.2.1') tries++;

			return listen.apply(this, args as Parameters<Server['listen']>);
		});
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

		// TEST-NET-1: never assigned here, so listening on it fails with EADDRNOTAVAIL.
		await new MultiHostListener(app, ['127.0.0.1', '192.0.2.1'], port, 10).listen();
		expect(await get('127.0.0.1', port, '/health')).toMatchObject({ status: 200 });

		// Each poll of waitFor also advances the fake clock past the retry interval.
		await vi.waitFor(() => expect(tries).toBeGreaterThanOrEqual(3));
		await app.close();
		const triesAtClose = tries;
		await vi.advanceTimersByTimeAsync(100);
		expect(tries).toBe(triesAtClose);
		await expect(get('127.0.0.1', port, '/health')).rejects.toThrow();
		spy.mockRestore();
	});

	it('hands a fatal failure in a background retry to onLateFailure', async () => {
		const app = Fastify({ logger: false });
		app.get('/health', async () => ({ ok: true }));
		const port = await freePort();

		// The first try at TEST-NET-1 is really absent; the retry finds the address taken.
		const listen = Server.prototype.listen;
		let tries = 0;
		const spy = vi.spyOn(Server.prototype, 'listen').mockImplementation(function (this: Server, ...args: unknown[]) {
			if (args[1] === '192.0.2.1' && ++tries > 1) {
				const taken = Object.assign(new Error('listen EADDRINUSE'), { code: 'EADDRINUSE' });
				process.nextTick(() => this.emit('error', taken));

				return this;
			}

			return listen.apply(this, args as Parameters<Server['listen']>);
		});
		const failures: unknown[] = [];
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

		await new MultiHostListener(app, ['127.0.0.1', '192.0.2.1'], port, 10, (error) => failures.push(error)).listen();
		await vi.waitFor(() => expect(failures).toEqual([expect.objectContaining({ code: 'EADDRINUSE' })]));

		spy.mockRestore();
		await app.close();
	});

	it.skipIf(!ipv6)('fails when a further address is taken', async () => {
		const app = Fastify({ logger: false });
		app.get('/health', async () => ({ ok: true }));

		const holder = Fastify();
		await holder.listen({ port: 0, host: '::1' });
		const port = (holder.server.address() as AddressInfo).port;

		await expect(new MultiHostListener(app, ['127.0.0.1', '::1'], port).listen()).rejects.toMatchObject({ code: 'EADDRINUSE' });

		await app.close();
		await holder.close();
	});
});
