import { afterEach, describe, expect, it, vi } from 'vitest';

import { getSqlite } from 'src/database';
import { OAuthAccounts, type OAuthAccountRow } from 'src/database/oauth-accounts';
import { Requests } from 'src/database/requests';
import { RequestHeuristics } from 'src/metrics';
import { CompletionStreamingGateway } from 'src/orchestration/openai';
import responsesPlugin from 'src/routes/responses';
import { UsageFetcher } from 'src/usage/usage-fetcher';

import { withPlugin } from '../test-harness';

const encoder = new TextEncoder();
const event = (data: Record<string, unknown>) => `data: ${JSON.stringify(data)}\n\n`;

function add(user: string): OAuthAccountRow {
	return OAuthAccounts.saveLogin(
		'openai',
		{ accessToken: `token-${user}`, refreshToken: `refresh-${user}`, expiresAt: Date.now() + 3_600_000 },
		{ providerUserId: user, providerAccountId: `ws-${user}`, email: `${user}@example.com` },
		OAuthAccounts.list('openai')
	);
}

function sse(chunks: string[]): Response {
	let index = 0;
	const body = new ReadableStream<Uint8Array>({
		pull(controller) {
			if (index < chunks.length) controller.enqueue(encoder.encode(chunks[index++]));
			else controller.close();
		}
	});

	return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

const completed = [
	event({ type: 'response.created', response: { id: 'resp_1' } }),
	event({
		type: 'response.output_item.added',
		output_index: 0,
		item: { type: 'function_call', id: 'fc', call_id: 'c', name: 'shell' }
	}),
	event({
		type: 'response.output_item.done',
		output_index: 0,
		item: { type: 'function_call', id: 'fc', call_id: 'c', name: 'shell', arguments: '{}' }
	}),
	event({
		type: 'response.completed',
		response: {
			id: 'resp_1',
			usage: {
				input_tokens: 120,
				input_tokens_details: { cached_tokens: 100 },
				output_tokens: 30,
				output_tokens_details: { reasoning_tokens: 12 }
			}
		}
	})
];

const codexRequest = {
	model: 'gpt-5.5',
	instructions: 'be brief',
	input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] }],
	tools: [{ type: 'function', name: 'shell', parameters: {} }],
	stream: true
};

function lastRow() {
	return getSqlite().prepare('SELECT * FROM requests ORDER BY id DESC LIMIT 1').get() as Record<string, unknown>;
}

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe('routes-responses', () => {
	it('sends the Codex body to the pool as is and forwards the stream byte for byte, recording usage', async () => {
		const account = add('a');
		const sent: { url: string; init: RequestInit }[] = [];
		vi.stubGlobal(
			'fetch',
			vi.fn((url: string, init: RequestInit) => {
				sent.push({ url, init });

				return Promise.resolve(sse(completed));
			})
		);

		const app = await withPlugin(responsesPlugin, { apiKey: 'secret' });
		const response = await app.inject({
			method: 'POST',
			url: '/v1/responses',
			headers: {
				authorization: 'Bearer secret',
				'session-id': 'sess-1',
				'thread-id': 'thread-1',
				originator: 'codex_exec',
				'x-codex-turn-metadata': 't'
			},
			payload: codexRequest
		});

		expect(response.statusCode).toBe(200);
		expect(response.body).toBe(completed.join(''));

		expect(sent).toHaveLength(1);
		expect(sent[0].url).toMatch(/\/codex\/responses$/);
		expect(JSON.parse(sent[0].init.body as string)).toEqual(codexRequest);
		const headers = sent[0].init.headers as Record<string, string>;
		expect(headers.authorization).toBe('Bearer token-a');
		expect(headers['chatgpt-account-id']).toBe('ws-a');
		expect(headers['session-id']).toBe('sess-1');
		expect(headers['thread-id']).toBe('thread-1');
		expect(headers.originator).toBe('codex_exec');
		expect(headers['x-codex-turn-metadata']).toBe('t');

		const row = lastRow();
		expect(row).toMatchObject({
			model: 'gpt-5.5',
			source: 'openai',
			account_id: account.id,
			stream: 1,
			input_tokens: 120,
			output_tokens: 30,
			cache_read_tokens: 100,
			reasoning_tokens: 12,
			stop_reason: 'tool_use',
			error: null
		});
		expect(JSON.parse(row.tool_names as string)).toEqual(['shell']);
		expect(row.session_key).toEqual(expect.any(String));
		await app.close();
	});

	it('never sends the client key or unrelated headers to ChatGPT', async () => {
		add('a');
		const sent: RequestInit[] = [];
		vi.stubGlobal(
			'fetch',
			vi.fn((_url: string, init: RequestInit) => {
				sent.push(init);

				return Promise.resolve(sse(completed));
			})
		);

		const app = await withPlugin(responsesPlugin, { apiKey: 'client-secret' });
		const response = await app.inject({
			method: 'POST',
			url: '/v1/responses',
			headers: { 'x-api-key': 'client-secret', cookie: 'tracking=1' },
			payload: codexRequest
		});

		expect(response.statusCode).toBe(200);
		expect(sent).toHaveLength(1);
		expect(sent[0].headers).not.toHaveProperty('x-api-key');
		expect(sent[0].headers).not.toHaveProperty('cookie');
		expect(JSON.stringify(sent[0])).not.toContain('client-secret');
		await app.close();
	});

	it.each(['session-id', 'session_id'])('records the client, the message count and the session from %s', async (header) => {
		add('a');
		vi.stubGlobal(
			'fetch',
			vi.fn(() => Promise.resolve(sse(completed)))
		);

		const app = await withPlugin(responsesPlugin, { apiKey: 'secret' });
		await app.inject({
			method: 'POST',
			url: '/v1/responses',
			headers: { authorization: 'Bearer secret', [header]: 'sess-1' },
			payload: codexRequest
		});

		expect(lastRow()).toMatchObject({
			client_id: 'cursor',
			message_count: 1,
			session_key: RequestHeuristics.sessionKey('sess-1')
		});
		await app.close();
	});

	it('rotates to the next account on an early usage limit before forwarding anything', async () => {
		add('a');
		const b = add('b');
		const seen: string[] = [];
		vi.stubGlobal(
			'fetch',
			vi.fn((_url: string, init: RequestInit) => {
				seen.push((init.headers as Record<string, string>).authorization);

				return Promise.resolve(
					seen.length === 1
						? sse([
								event({ type: 'response.created', response: { id: 'resp_a' } }),
								event({
									type: 'response.failed',
									response: { error: { code: 'usage_limit_reached', message: 'Usage limit reached' } }
								})
							])
						: sse(completed)
				);
			})
		);

		const app = await withPlugin(responsesPlugin, { apiKey: 'secret' });
		const response = await app.inject({
			method: 'POST',
			url: '/v1/responses',
			headers: { authorization: 'Bearer secret' },
			payload: codexRequest
		});

		expect(seen).toEqual(['Bearer token-a', 'Bearer token-b']);
		expect(response.body).toBe(completed.join(''));
		expect(lastRow()).toMatchObject({ account_id: b.id, attempts: 2, error: null });
		await app.close();
	});

	it('records a stream that fails after output as an error', async () => {
		add('a');
		const failed = [
			event({ type: 'response.created', response: { id: 'resp_1' } }),
			event({ type: 'response.output_text.delta', output_index: 0, delta: 'x'.repeat(5000) }),
			event({ type: 'response.failed', response: { error: { code: 'server_error', message: 'boom' } } })
		];
		vi.stubGlobal(
			'fetch',
			vi.fn(() => Promise.resolve(sse(failed)))
		);

		const app = await withPlugin(responsesPlugin, { apiKey: 'secret' });
		const response = await app.inject({
			method: 'POST',
			url: '/v1/responses',
			headers: { authorization: 'Bearer secret' },
			payload: codexRequest
		});

		expect(response.body).toBe(failed.join(''));
		expect(lastRow()).toMatchObject({ source: 'error', stop_reason: 'error', error: 'boom' });
		await app.close();
	});

	it('answers 401 and records it when no ChatGPT account is signed in', async () => {
		const record = vi.spyOn(Requests, 'record');
		const fetchMock = vi.fn();
		vi.stubGlobal('fetch', fetchMock);

		const app = await withPlugin(responsesPlugin, { apiKey: 'secret' });
		const response = await app.inject({
			method: 'POST',
			url: '/v1/responses',
			headers: { authorization: 'Bearer secret' },
			payload: codexRequest
		});

		expect(response.statusCode).toBe(401);
		expect(response.json().error.type).toBe('authentication_error');
		expect(fetchMock).not.toHaveBeenCalled();
		expect(record).toHaveBeenCalledWith(expect.objectContaining({ stopReason: 'error', stream: false }));
		await app.close();
	});

	it('keeps the usage-limit answer and its retry hint when recording fails', async () => {
		const account = add('a');
		const until = Date.now() + 600_000;
		OAuthAccounts.markCooldown(account.id, until, 'codex_usage_limit_reached', false, undefined);
		vi.spyOn(Requests, 'record').mockImplementation(() => {
			throw new Error('database is locked');
		});

		const app = await withPlugin(responsesPlugin, { apiKey: 'secret' });
		const response = await app.inject({
			method: 'POST',
			url: '/v1/responses',
			headers: { authorization: 'Bearer secret' },
			payload: codexRequest
		});

		expect(response.statusCode).toBe(429);
		expect(response.json()).toMatchObject({ error: { type: 'usage_limit_reached', resets_at: Math.ceil(until / 1000) } });
		expect(Number(response.headers['retry-after'])).toBeGreaterThan(0);
		await app.close();
	});

	it.each([
		{ name: 'no body', payload: undefined },
		{ name: 'a null body', payload: 'null' },
		{ name: 'an array body', payload: '[]' }
	])('answers 400 to a request with $name without calling ChatGPT', async ({ payload }) => {
		add('a');
		const fetchMock = vi.fn();
		vi.stubGlobal('fetch', fetchMock);
		const headers: Record<string, string> = { authorization: 'Bearer secret' };

		if (payload) {
			headers['content-type'] = 'application/json';
		}

		const app = await withPlugin(responsesPlugin, { apiKey: 'secret' });
		const response = await app.inject({ method: 'POST', url: '/v1/responses', headers, payload });

		expect(response.statusCode).toBe(400);
		expect(response.json()).toMatchObject({ error: { type: 'invalid_request_error' } });
		expect(fetchMock).not.toHaveBeenCalled();
		await app.close();
	});

	describe('when ChatGPT cannot verify encrypted content', () => {
		const reasoning = { type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: 'from-another-account' };
		const plainReasoning = { type: 'reasoning', id: 'rs_2', summary: [{ type: 'summary_text', text: 'readable' }] };
		const compaction = { type: 'compaction', encrypted_content: 'compacted-history' };
		const rejection = (error: Record<string, unknown>) => Response.json({ error }, { status: 400 });
		const unverified = { code: null, message: 'The encrypted content gAAA could not be verified.' };

		it.each([
			{ name: 'by code', error: { code: 'invalid_encrypted_content', message: 'rejected' } },
			{ name: 'by message', error: unverified }
		])('retries once on the same account without encrypted reasoning, recognised $name', async ({ error }) => {
			const account = add('a');
			const sent: RequestInit[] = [];
			vi.stubGlobal(
				'fetch',
				vi.fn((_url: string, init: RequestInit) => {
					sent.push(init);

					return Promise.resolve(sent.length === 1 ? rejection(error) : sse(completed));
				})
			);

			const app = await withPlugin(responsesPlugin, { apiKey: 'secret' });
			const response = await app.inject({
				method: 'POST',
				url: '/v1/responses',
				headers: { authorization: 'Bearer secret' },
				payload: { ...codexRequest, input: [reasoning, plainReasoning, compaction, ...codexRequest.input] }
			});

			expect(response.statusCode).toBe(200);
			expect(response.body).toBe(completed.join(''));
			expect(sent).toHaveLength(2);
			expect(JSON.parse(sent[1].body as string)).toEqual({
				...codexRequest,
				input: [plainReasoning, compaction, ...codexRequest.input]
			});
			expect(sent[1].headers).toEqual(sent[0].headers);
			expect(lastRow()).toMatchObject({ account_id: account.id, error: null });
			await app.close();
		});

		it('repeats the request with the token refreshed after a 401', async () => {
			add('a');
			const seen: string[] = [];
			let refreshes = 0;
			vi.stubGlobal(
				'fetch',
				vi.fn((url: string, init: RequestInit) => {
					if (url.includes('/oauth/token')) {
						refreshes++;

						return Promise.resolve(Response.json({ access_token: 'refreshed-a', expires_in: 3600 }));
					}

					seen.push((init.headers as Record<string, string>).authorization);

					if (seen.length === 1) {
						return Promise.resolve(new Response('{}', { status: 401 }));
					}

					return Promise.resolve(seen.length === 2 ? rejection(unverified) : sse(completed));
				})
			);

			const app = await withPlugin(responsesPlugin, { apiKey: 'secret' });
			const response = await app.inject({
				method: 'POST',
				url: '/v1/responses',
				headers: { authorization: 'Bearer secret' },
				payload: { ...codexRequest, input: [reasoning, ...codexRequest.input] }
			});

			expect(response.statusCode).toBe(200);
			expect(seen).toEqual(['Bearer token-a', 'Bearer refreshed-a', 'Bearer refreshed-a']);
			expect(refreshes).toBe(1);
			await app.close();
		});

		it('repeats the request on the account the pool rotated to', async () => {
			add('a');
			const b = add('b');
			vi.spyOn(UsageFetcher, 'refreshAfterCooldown').mockImplementation(() => undefined);
			const limited = event({ type: 'error', error: { type: 'usage_limit_reached', message: 'limit', resets_in_seconds: 600 } });
			const answers = [sse([limited]), rejection(unverified), sse(completed)];
			const seen: string[] = [];
			vi.stubGlobal(
				'fetch',
				vi.fn((_url: string, init: RequestInit) => {
					seen.push((init.headers as Record<string, string>).authorization);

					return Promise.resolve(answers[seen.length - 1]);
				})
			);

			const app = await withPlugin(responsesPlugin, { apiKey: 'secret' });
			const response = await app.inject({
				method: 'POST',
				url: '/v1/responses',
				headers: { authorization: 'Bearer secret' },
				payload: { ...codexRequest, input: [reasoning, ...codexRequest.input] }
			});

			expect(response.body).toBe(completed.join(''));
			expect(seen).toEqual(['Bearer token-a', 'Bearer token-b', 'Bearer token-b']);
			expect(lastRow()).toMatchObject({ account_id: b.id, attempts: 2, error: null });
			await app.close();
		});

		it.each([
			{ name: 'there is no encrypted reasoning to drop', input: [compaction], error: unverified },
			{ name: 'the 400 has another cause', input: [reasoning], error: { code: 'invalid_value', message: 'bad tool' } }
		])('returns the 400 without a retry when $name', async ({ input, error }) => {
			add('a');
			const fetchMock = vi.fn(() => Promise.resolve(rejection(error)));
			vi.stubGlobal('fetch', fetchMock);

			const app = await withPlugin(responsesPlugin, { apiKey: 'secret' });
			const response = await app.inject({
				method: 'POST',
				url: '/v1/responses',
				headers: { authorization: 'Bearer secret' },
				payload: { ...codexRequest, input }
			});

			expect(response.statusCode).toBe(400);
			expect(response.json()).toMatchObject({ error: { message: error.message } });
			expect(fetchMock).toHaveBeenCalledTimes(1);
			await app.close();
		});
	});

	it('returns a 400 that is not JSON as it is, without a retry', async () => {
		add('a');
		const fetchMock = vi.fn(() => Promise.resolve(new Response('<html>bad request</html>', { status: 400 })));
		vi.stubGlobal('fetch', fetchMock);

		const app = await withPlugin(responsesPlugin, { apiKey: 'secret' });
		const response = await app.inject({
			method: 'POST',
			url: '/v1/responses',
			headers: { authorization: 'Bearer secret' },
			payload: codexRequest
		});

		expect(response.statusCode).toBe(400);
		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(lastRow()).toMatchObject({ source: 'error', stop_reason: 'error' });
		await app.close();
	});

	it('cools the account down when a usage limit arrives after output, without a retry', async () => {
		const account = add('a');
		add('b');
		vi.spyOn(UsageFetcher, 'refreshAfterCooldown').mockImplementation(() => undefined);
		const reset = Math.floor(Date.now() / 1000) + 900;
		const limited = [
			event({ type: 'response.output_text.delta', output_index: 0, delta: 'partial' }),
			event({ type: 'error', error: { type: 'usage_limit_reached', message: 'limit hit', resets_at: reset } })
		];
		const fetchMock = vi.fn(() => Promise.resolve(sse(limited)));
		vi.stubGlobal('fetch', fetchMock);

		const app = await withPlugin(responsesPlugin, { apiKey: 'secret' });
		const response = await app.inject({
			method: 'POST',
			url: '/v1/responses',
			headers: { authorization: 'Bearer secret' },
			payload: codexRequest
		});

		expect(response.body).toBe(limited.join(''));
		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(OAuthAccounts.get(account.id)?.cooldownUntil).toBe(reset * 1000);
		expect(lastRow()).toMatchObject({ source: 'error', account_id: account.id, error: 'limit hit' });
		await app.close();
	});

	it('records a request the client cancelled before the answer as aborted, not as a failure', async () => {
		add('a');
		vi.spyOn(CompletionStreamingGateway, 'clientAbortSignal').mockReturnValue(AbortSignal.abort());
		vi.stubGlobal(
			'fetch',
			vi.fn(() => Promise.reject(new Error('aborted')))
		);

		const app = await withPlugin(responsesPlugin, { apiKey: 'secret' });
		const response = await app.inject({
			method: 'POST',
			url: '/v1/responses',
			headers: { authorization: 'Bearer secret' },
			payload: codexRequest
		});

		expect(response.statusCode).toBe(499);
		expect(lastRow()).toMatchObject({ source: 'openai', stop_reason: 'aborted', error: null });
		await app.close();
	});

	it('records a stream cut by a client disconnect as aborted, not as a failure', async () => {
		add('a');
		const client = new AbortController();
		vi.spyOn(CompletionStreamingGateway, 'clientAbortSignal').mockReturnValue(client.signal);
		let started = false;
		const body = new ReadableStream<Uint8Array>({
			pull(controller) {
				if (!started) {
					started = true;
					controller.enqueue(encoder.encode(event({ type: 'response.output_text.delta', output_index: 0, delta: 'hi' })));

					return undefined;
				}

				return new Promise<void>((resolve) => {
					setImmediate(() => {
						client.abort();
						controller.error(new Error('socket closed'));
						resolve();
					});
				});
			}
		});
		vi.stubGlobal(
			'fetch',
			vi.fn(() => Promise.resolve(new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })))
		);

		const app = await withPlugin(responsesPlugin, { apiKey: 'secret' });
		await app
			.inject({
				method: 'POST',
				url: '/v1/responses',
				headers: { authorization: 'Bearer secret' },
				payload: codexRequest
			})
			.catch(() => undefined);

		expect(lastRow()).toMatchObject({ stream: 1, source: 'openai', stop_reason: 'aborted' });
		await app.close();
	});

	it('refuses a request without a key', async () => {
		const app = await withPlugin(responsesPlugin, { apiKey: 'secret' });
		const response = await app.inject({ method: 'POST', url: '/v1/responses', payload: codexRequest });

		expect(response.statusCode).toBe(403);
		await app.close();
	});
});
