import { once } from 'node:events';
import { Agent, request } from 'node:http';
import { connect, type AddressInfo } from 'node:net';

import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { MultiHostListener } from 'src/multi-host-listener';
import { ServerShutdown } from 'src/server-shutdown';
import { AnthropicSseTap } from 'src/streaming/anthropic-sse-tap';

const PING = 'event: ping\ndata: {"type":"ping"}\n\n';
const STOP = 'event: message_stop\ndata: {"type":"message_stop"}\n\n';

interface StreamingApp {
	app: FastifyInstance;
	shutdown: ServerShutdown;
	/** Ends the upstream normally. */
	finish: () => void;
}

/** An app whose `/stream` sends a ping and then stays open until `finish`. */
function streamingApp(): StreamingApp {
	const encoder = new TextEncoder();
	const app = Fastify({ logger: false });
	const shutdown = new ServerShutdown(app);
	let finish: () => void = () => undefined;

	app.get('/stream', (_request, reply) => {
		const upstream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(encoder.encode(PING));
				finish = () => {
					controller.enqueue(encoder.encode(STOP));
					controller.close();
				};
			}
		});

		return reply
			.header('content-type', 'text/event-stream')
			.send(new AnthropicSseTap({ onEnd: () => undefined }).observe(upstream));
	});

	return { app, shutdown, finish: () => finish() };
}

/** Opens `/stream` on a keep-alive connection; resolves once the first bytes arrived. */
function open(host: string, port: number, agent: Agent): Promise<{ text: Promise<string> }> {
	return new Promise((resolve, reject) => {
		const req = request({ host, port, path: '/stream', agent }, (res) => {
			let body = '';
			res.setEncoding('utf8');
			const text = new Promise<string>((done) => res.on('close', () => done(body)));
			res.on('data', (chunk: string) => {
				body += chunk;
				resolve({ text });
			});
		});
		req.on('error', reject);
		req.end();
	});
}

function portOf(app: FastifyInstance): number {
	return (app.server.address() as AddressInfo).port;
}

async function freePort(): Promise<number> {
	const probe = Fastify();
	await probe.listen({ port: 0, host: '127.0.0.1' });
	const port = portOf(probe);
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

describe('ServerShutdown', () => {
	const agents: Agent[] = [];

	function keepAliveAgent(): Agent {
		const agent = new Agent({ keepAlive: true });
		agents.push(agent);

		return agent;
	}

	afterEach(() => {
		for (const agent of agents.splice(0)) agent.destroy();
		vi.restoreAllMocks();
	});

	it('keeps connections alive between requests until the server is told to stop', async () => {
		const { app } = streamingApp();
		app.get('/ok', (_request, reply) => reply.send({ ok: true }));
		await app.listen({ port: 0, host: '127.0.0.1' });
		const agent = new Agent({ keepAlive: true, maxSockets: 1 });
		agents.push(agent);
		const get = () =>
			new Promise<boolean>((resolve, reject) => {
				const req = request({ host: '127.0.0.1', port: portOf(app), path: '/ok', agent }, (res) => {
					res.resume();
					res.on('end', () => resolve(req.reusedSocket));
				});
				req.on('error', reject);
				req.end();
			});

		const firstReused = await get();
		expect(firstReused).toBe(false);
		// Lets the socket return to the agent, or close if the server ended it.
		await new Promise((resolve) => setTimeout(resolve, 20));
		const secondReused = await get();
		expect(secondReused).toBe(true);

		agent.destroy();
		await app.close();
	});

	it('ends a stream still open after the drain window with its terminal error event', async () => {
		const { app, shutdown } = streamingApp();
		await app.listen({ port: 0, host: '127.0.0.1' });
		const { text } = await open('127.0.0.1', portOf(app), keepAliveAgent());

		await shutdown.drain(20);

		const body = await text;
		expect(body).toContain('event: ping');
		expect(body).toContain('event: error');
		expect(body).toContain('Ungate is restarting');
	});

	it('finishes as soon as the last stream does, without waiting for the drain window', async () => {
		const { app, shutdown, finish } = streamingApp();
		await app.listen({ port: 0, host: '127.0.0.1' });
		const { text } = await open('127.0.0.1', portOf(app), keepAliveAgent());

		const startedAt = Date.now();
		const drained = shutdown.drain(10_000);
		setTimeout(finish, 20);
		await drained;

		expect(Date.now() - startedAt).toBeLessThan(2_000);
		const body = await text;
		expect(body).toContain('message_stop');
		expect(body).not.toContain('event: error');
	});

	it.skipIf(!ipv6)('stops accepting on further addresses at once and drains their streams', async () => {
		const { app, shutdown, finish } = streamingApp();
		const port = await freePort();
		await new MultiHostListener(app, ['127.0.0.1', '::1'], port).listen();
		const { text } = await open('::1', port, keepAliveAgent());
		const main = await open('127.0.0.1', port, keepAliveAgent());

		const startedAt = Date.now();
		const drained = shutdown.drain(300);
		await new Promise((resolve) => setTimeout(resolve, 50));
		await expect(open('::1', port, new Agent())).rejects.toMatchObject({ code: 'ECONNREFUSED' });
		finish();
		await drained;

		// `finish` ends the stream opened last (127.0.0.1); the one on ::1 is cut after the window.
		const finished = await main.text;
		const cut = await text;
		expect(finished).toContain('message_stop');
		expect(cut).toContain('event: error');
		expect(Date.now() - startedAt).toBeLessThan(2_000);
	});

	it('does not wait for a connection that never sent a request', async () => {
		const { app, shutdown } = streamingApp();
		await app.listen({ port: 0, host: '127.0.0.1' });
		const silent = connect(portOf(app), '127.0.0.1');
		await once(silent, 'connect');
		// Lets the server accept the connection before it stops.
		await new Promise((resolve) => setTimeout(resolve, 20));

		const startedAt = Date.now();
		await shutdown.drain(3_000);

		expect(Date.now() - startedAt).toBeLessThan(1_000);
		silent.destroy();
	});

	it.skipIf(!ipv6)('does not wait for a connection on a further address that never sent a request', async () => {
		const { app, shutdown } = streamingApp();
		const port = await freePort();
		await new MultiHostListener(app, ['127.0.0.1', '::1'], port).listen();
		const silent = connect(port, '::1');
		await once(silent, 'connect');
		await new Promise((resolve) => setTimeout(resolve, 20));

		const startedAt = Date.now();
		await shutdown.drain(3_000);

		expect(Date.now() - startedAt).toBeLessThan(1_000);
		silent.destroy();
	});

	it.skipIf(!ipv6)('closes a request on a further address that never gets an answer', async () => {
		const app = Fastify({ logger: false });
		const shutdown = new ServerShutdown(app);
		const received = new Promise<void>((resolve) => {
			app.get('/hang', () => {
				resolve();

				return new Promise(() => undefined);
			});
		});
		const port = await freePort();
		await new MultiHostListener(app, ['127.0.0.1', '::1'], port).listen();
		const req = request({ host: '::1', port, path: '/hang', agent: keepAliveAgent() });
		const failed = new Promise<NodeJS.ErrnoException>((resolve) => req.on('error', resolve));
		req.end();
		await received;

		await shutdown.drain(20);

		const outcome = await Promise.race([failed, new Promise((resolve) => setTimeout(() => resolve('still open'), 200))]);
		expect(outcome).toMatchObject({ code: 'ECONNRESET' });
	});

	it('drains on the first signal, cuts at once on the second and re-raises the first', async () => {
		const { app, shutdown } = streamingApp();
		await app.listen({ port: 0, host: '127.0.0.1' });
		const { text } = await open('127.0.0.1', portOf(app), keepAliveAgent());
		const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
		const before = process.listenerCount('SIGHUP');
		const transport = { close: vi.fn(() => Promise.resolve()) };
		shutdown.onSignal(transport);

		process.emit('SIGHUP', 'SIGHUP');
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(kill).not.toHaveBeenCalled();

		process.emit('SIGHUP', 'SIGHUP');
		const body = await text;
		expect(body).toContain('event: error');
		await vi.waitFor(() => expect(kill).toHaveBeenCalledWith(process.pid, 'SIGHUP'));

		expect(kill).toHaveBeenCalledTimes(1);
		expect(transport.close).toHaveBeenCalledTimes(1);
		expect(process.listenerCount('SIGHUP')).toBe(before);
	});
});
