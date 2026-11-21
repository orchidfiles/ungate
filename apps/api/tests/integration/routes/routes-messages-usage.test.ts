import { request } from 'node:http';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Analytics } from 'src/database/analytics';
import { ClientKeys } from 'src/database/client-keys';
import { OAuthAccounts } from 'src/database/oauth-accounts';
import { Requests } from 'src/database/requests';
import { UPSTREAM_RETRY } from 'src/proxy/account-fallback';
import anthropicPlugin from 'src/routes/anthropic';

import { withPlugin } from '../test-harness';

import type { AddressInfo } from 'node:net';

/** `/v1/messages` with a stubbed upstream: every request leaves one analytics row for its client. */
const sse = (events: { type: string }[]) =>
	events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('');

const START = {
	type: 'message_start',
	message: { usage: { input_tokens: 5, output_tokens: 1, cache_read_input_tokens: 40, cache_creation_input_tokens: 10 } }
};
const TEXT = { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hi' } };
const STOP = [
	{ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 7 } },
	{ type: 'message_stop' }
];

async function send(upstream: Response, stream: boolean) {
	vi.stubGlobal(
		'fetch',
		vi.fn(() => Promise.resolve(upstream))
	);
	const { client, key } = ClientKeys.create('script');
	const app = await withPlugin(anthropicPlugin, { apiKey: 'secret' });
	const response = await app.inject({
		method: 'POST',
		url: '/v1/messages',
		headers: { 'x-api-key': key },
		payload: { model: 'claude-sonnet-4-6', max_tokens: 10, stream, messages: [{ role: 'user', content: 'hi' }] }
	});
	await app.close();

	return { client, response, rows: Analytics.getRecent(10) };
}

const eventStreamOf = (body: BodyInit) => new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });

describe('/v1/messages usage recording', () => {
	const savedRetry = { ...UPSTREAM_RETRY };

	beforeEach(() => {
		// Failures are recorded as answered; retries have their own suite (proxy-upstream-retry.test.ts).
		UPSTREAM_RETRY.maxRetries = 0;
		OAuthAccounts.saveLogin(
			'claude',
			{ accessToken: 'token', refreshToken: 'refresh', expiresAt: Date.now() + 3_600_000 },
			{ providerUserId: 'user', providerAccountId: null, email: 'user@example.com' },
			[]
		);
	});

	afterEach(() => {
		Object.assign(UPSTREAM_RETRY, savedRetry);
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it('records a buffered response for the calling client', async () => {
		const body = {
			content: [{ type: 'text', text: 'hi' }],
			stop_reason: 'end_turn',
			usage: { input_tokens: 5, output_tokens: 7, cache_read_input_tokens: 40 }
		};
		const { client, response, rows } = await send(Response.json(body), false);

		expect(response.json()).toEqual(body);
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({
			clientId: client.id,
			source: 'claude',
			model: 'claude-sonnet-4-6',
			inputTokens: 45,
			outputTokens: 7,
			stream: false,
			error: null
		});
	});

	it('records a stream once and forwards its bytes unchanged', async () => {
		const body = sse([START, TEXT, ...STOP]);
		const { client, response, rows } = await send(eventStreamOf(body), true);

		expect(response.body).toBe(body);
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({
			clientId: client.id,
			source: 'claude',
			inputTokens: 55,
			outputTokens: 7,
			cacheReadTokens: 40,
			cacheCreationTokens: 10,
			stream: true,
			error: null
		});
	});

	it('records an error event inside a stream as a failure', async () => {
		const body = sse([START, { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } } as { type: string }]);
		const { client, response, rows } = await send(eventStreamOf(body), true);

		expect(response.body).toBe(body);
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({ clientId: client.id, source: 'error', error: 'Overloaded' });
	});

	it('records a stream as cancelled when the client disconnects', async () => {
		const upstream = (signal: AbortSignal) =>
			eventStreamOf(
				new ReadableStream<Uint8Array>({
					start(controller) {
						controller.enqueue(new TextEncoder().encode(sse([START, TEXT])));
						signal.addEventListener('abort', () => controller.error(signal.reason));
					}
				})
			);
		vi.stubGlobal(
			'fetch',
			vi.fn((_url: string, init: RequestInit) => Promise.resolve(upstream(init.signal!)))
		);
		const { client, key } = ClientKeys.create('script');
		const app = await withPlugin(anthropicPlugin, { apiKey: 'secret' });

		try {
			await app.listen({ port: 0, host: '127.0.0.1' });
			const { port } = app.server.address() as AddressInfo;

			// The global fetch is stubbed for the upstream, so the client side uses node:http.
			await new Promise<void>((resolve, reject) => {
				const client = request(
					{
						host: '127.0.0.1',
						port,
						path: '/v1/messages',
						method: 'POST',
						headers: { 'x-api-key': key, 'content-type': 'application/json' }
					},
					(response) => {
						response.on('error', () => undefined);
						response.once('data', () => {
							client.destroy();
							resolve();
						});
					}
				);
				client.on('error', reject);
				client.end(
					JSON.stringify({
						model: 'claude-sonnet-4-6',
						max_tokens: 10,
						stream: true,
						messages: [{ role: 'user', content: 'hi' }]
					})
				);
			});

			await vi.waitFor(() => expect(Analytics.getRecent(10)).toHaveLength(1));
			expect(Analytics.getRecent(10)[0]).toMatchObject({
				clientId: client.id,
				source: 'claude',
				inputTokens: 55,
				error: 'Client cancelled stream'
			});
		} finally {
			await app.close();
		}
	});

	it('still answers when the analytics row cannot be written', async () => {
		vi.spyOn(Requests, 'record').mockImplementation(() => {
			throw new Error('database is locked');
		});
		const body = {
			content: [{ type: 'text', text: 'hi' }],
			stop_reason: 'end_turn',
			usage: { input_tokens: 5, output_tokens: 7 }
		};
		const { response } = await send(Response.json(body), false);

		expect(response.statusCode).toBe(200);
		expect(response.json()).toEqual(body);
	});

	it('records an upstream HTTP error as a failure', async () => {
		const upstream = Response.json({ type: 'error', error: { type: 'api_error', message: 'Internal' } }, { status: 500 });
		const { client, response, rows } = await send(upstream, false);

		expect(response.statusCode).toBe(500);
		expect(response.json()).toMatchObject({ error: { message: 'Internal' } });
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({ clientId: client.id, source: 'error', error: 'Internal' });
	});
});
