import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { OAuth } from 'src/auth/oauth';
import { OpenAIOAuthService } from 'src/auth/openai/openai-oauth-service';
import { OAuthAccounts, type OAuthAccountRow } from 'src/database/oauth-accounts';
import { UPSTREAM_RETRY } from 'src/proxy/account-fallback';
import { proxyRequest } from 'src/proxy/anthropic-client';
import { OpenAiClient } from 'src/proxy/openai-client';
import { UpstreamHeadersTimeout } from 'src/proxy/upstream-fetch';
import { UsageFetcher } from 'src/usage/usage-fetcher';

import type { SubscriptionProvider } from '@ungate/shared';

const encoder = new TextEncoder();

function add(provider: SubscriptionProvider, user: string): OAuthAccountRow {
	return OAuthAccounts.saveLogin(
		provider,
		{ accessToken: `token-${user}`, refreshToken: `refresh-${user}`, expiresAt: Date.now() + 3_600_000 },
		{ providerUserId: user, providerAccountId: provider === 'openai' ? `ws-${user}` : null, email: `${user}@example.com` },
		OAuthAccounts.list(provider)
	);
}

function authOf(init: RequestInit | undefined): string {
	const headers = (init?.headers ?? {}) as Record<string, string>;

	return headers.Authorization ?? headers.authorization ?? '';
}

const anthropicEvent = (name: string, data: Record<string, unknown>) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;

const sse = (chunks: string[]) =>
	new Response(
		new ReadableStream<Uint8Array>({
			start(controller) {
				for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
				controller.close();
			}
		}),
		{ status: 200, headers: { 'content-type': 'text/event-stream' } }
	);

const claudeStream = () =>
	sse([
		anthropicEvent('message_start', { type: 'message_start', message: { usage: { input_tokens: 1, output_tokens: 0 } } }),
		anthropicEvent('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
		anthropicEvent('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } }),
		anthropicEvent('message_stop', { type: 'message_stop' })
	]);

const claudeStreamBody = {
	model: 'claude-sonnet',
	messages: [{ role: 'user', content: 'hi' }],
	max_tokens: 10,
	stream: true
} as never;
const claudeBody = { model: 'claude-sonnet', messages: [{ role: 'user', content: 'hi' }], max_tokens: 10 } as never;
const openAiBody = { model: 'gpt-5', messages: [{ role: 'user', content: 'hi' }], stream: false } as never;

const saved = { ...UPSTREAM_RETRY };

beforeEach(() => {
	UPSTREAM_RETRY.baseDelayMs = 1;
});

afterEach(() => {
	Object.assign(UPSTREAM_RETRY, saved);
	vi.useRealTimers();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe('pre-commit upstream retry', () => {
	it('Claude 529 then 200 on the same account: served, no cooldown, no switch', async () => {
		const a = add('claude', 'a');
		add('claude', 'b');
		const seen: string[] = [];
		vi.stubGlobal(
			'fetch',
			vi.fn((_url: string, init?: RequestInit) => {
				seen.push(authOf(init));

				return Promise.resolve(
					seen.length === 1
						? new Response('{"type":"error","error":{"type":"overloaded_error"}}', { status: 529 })
						: new Response('{"usage":{"input_tokens":1}}', { status: 200 })
				);
			})
		);

		const result = await proxyRequest('/v1/messages', claudeBody);

		expect(result.response.status).toBe(200);
		expect(seen).toEqual(['Bearer token-a', 'Bearer token-a']);
		expect(result.context.telemetry).toMatchObject({ accountId: a.id, attempts: 2, rotationReason: 'upstream_retry' });
		expect(OAuthAccounts.policy('claude').activeAccountId).toBe(a.id);
		expect(OAuthAccounts.get(a.id)!.cooldownUntil).toBeNull();
	});

	it('a 5xx from the account left behind is answered when the next account is usage-limited', async () => {
		const a = add('claude', 'a');
		const b = add('claude', 'b');
		vi.spyOn(UsageFetcher, 'refreshAfterCooldown').mockImplementation(() => undefined);
		const reset = Math.floor(Date.now() / 1000) + 3600;
		vi.stubGlobal(
			'fetch',
			vi.fn((_url: string, init?: RequestInit) =>
				Promise.resolve(
					authOf(init) === 'Bearer token-a'
						? new Response('unavailable', { status: 503 })
						: new Response('{"type":"error","error":{"type":"rate_limit_error","message":"limit"}}', {
								status: 429,
								headers: {
									'anthropic-ratelimit-unified-status': 'rejected',
									'anthropic-ratelimit-unified-5h-status': 'rejected',
									'anthropic-ratelimit-unified-5h-reset': String(reset),
									'anthropic-ratelimit-unified-reset': String(reset)
								}
							})
				)
			)
		);

		const result = await proxyRequest('/v1/messages', claudeBody);

		expect(OAuthAccounts.get(b.id)!.cooldownUntil).not.toBeNull();
		expect(result.response.status).toBe(503);
		const text = await result.response.text();
		expect(text).toBe('unavailable');
		expect(result.context.telemetry).toMatchObject({ accountId: a.id });
	});

	it('a 5xx from the account left behind is answered when the next account is rejected with 401', async () => {
		const a = add('claude', 'a');
		add('claude', 'b');
		vi.spyOn(OAuth, 'refreshAccountToken').mockResolvedValue(null);
		vi.stubGlobal(
			'fetch',
			vi.fn((_url: string, init?: RequestInit) =>
				Promise.resolve(
					authOf(init) === 'Bearer token-a'
						? new Response('unavailable', { status: 503 })
						: new Response('{"error":{"message":"expired"}}', { status: 401 })
				)
			)
		);

		const result = await proxyRequest('/v1/messages', claudeBody);

		expect(result.response.status).toBe(503);
		expect(result.context.telemetry).toMatchObject({ accountId: a.id });
	});

	it('a network failure on the account left behind is reported when the next account is rejected with 401', async () => {
		add('openai', 'a');
		add('openai', 'b');
		vi.spyOn(OpenAIOAuthService, 'refreshAccountToken').mockResolvedValue(null);
		vi.stubGlobal(
			'fetch',
			vi.fn((_url: string, init?: RequestInit) => {
				if (authOf(init) === 'Bearer token-a') return Promise.reject(new TypeError('fetch failed'));

				return Promise.resolve(new Response('{}', { status: 401 }));
			})
		);

		const result = await OpenAiClient.proxy(openAiBody);

		expect(result.response.status).toBe(502);
		const text = await result.response.text();
		expect(text).toContain('fetch failed');
	});

	it.each([
		{ name: 'a 5xx', fail: () => Promise.resolve(new Response('unavailable', { status: 503 })), status: 503 },
		{ name: 'a network failure', fail: () => Promise.reject(new TypeError('fetch failed')), status: 500 }
	])('$name that took longer than the retry window is not retried', async ({ fail, status }) => {
		vi.useFakeTimers({ toFake: ['Date'] });
		add('claude', 'a');
		add('claude', 'b');
		const fetchMock = vi.fn(() => {
			vi.setSystemTime(Date.now() + UPSTREAM_RETRY.maxElapsedMs + 1);

			return fail();
		});
		vi.stubGlobal('fetch', fetchMock);

		const result = await proxyRequest('/v1/messages', claudeBody);

		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(result.response.status).toBe(status);
	});

	it('a connection dropped after headers but before output is retried', async () => {
		add('claude', 'a');
		let calls = 0;
		vi.stubGlobal(
			'fetch',
			vi.fn(() => {
				calls++;

				if (calls > 1) return Promise.resolve(claudeStream());
				const dropped = new ReadableStream<Uint8Array>({
					pull(controller) {
						controller.error(new TypeError('terminated'));
					}
				});

				return Promise.resolve(new Response(dropped, { status: 200, headers: { 'content-type': 'text/event-stream' } }));
			})
		);

		const result = await proxyRequest('/v1/messages', claudeStreamBody);

		expect(calls).toBe(2);
		const text = await result.response.text();
		expect(text).toContain('"text":"ok"');
	});

	it('a borrowed account that hits its limit passes the request on without changing the selection', async () => {
		const a = add('claude', 'a');
		const b = add('claude', 'b');
		const c = add('claude', 'c');
		vi.spyOn(UsageFetcher, 'refreshAfterCooldown').mockImplementation(() => undefined);
		const reset = String(Math.floor(Date.now() / 1000) + 3600);
		const answers: Record<string, () => Response> = {
			'Bearer token-a': () => new Response('unavailable', { status: 503 }),
			'Bearer token-b': () =>
				new Response('{"type":"error","error":{"type":"rate_limit_error","message":"limit"}}', {
					status: 429,
					headers: {
						'anthropic-ratelimit-unified-status': 'rejected',
						'anthropic-ratelimit-unified-5h-status': 'rejected',
						'anthropic-ratelimit-unified-5h-reset': reset,
						'anthropic-ratelimit-unified-reset': reset
					}
				}),
			'Bearer token-c': () => new Response('{"usage":{"input_tokens":1}}', { status: 200 })
		};
		vi.stubGlobal(
			'fetch',
			vi.fn((_url: string, init?: RequestInit) => Promise.resolve(answers[authOf(init)]()))
		);

		const result = await proxyRequest('/v1/messages', claudeBody);

		expect(result.response.status).toBe(200);
		expect(result.context.telemetry).toMatchObject({ accountId: c.id, attempts: 4 });
		expect(OAuthAccounts.get(b.id)!.cooldownUntil).not.toBeNull();
		expect(OAuthAccounts.policy('claude').activeAccountId).toBe(a.id);
	});

	it('repeated 503 on one account borrows the next one without changing the selection or cooling the first down', async () => {
		const a = add('claude', 'a');
		const b = add('claude', 'b');
		const before = OAuthAccounts.policy('claude');
		const seen: string[] = [];
		vi.stubGlobal(
			'fetch',
			vi.fn((_url: string, init?: RequestInit) => {
				seen.push(authOf(init));

				return Promise.resolve(
					authOf(init) === 'Bearer token-a'
						? new Response('unavailable', { status: 503 })
						: new Response('{"usage":{"input_tokens":1}}', { status: 200 })
				);
			})
		);

		const result = await proxyRequest('/v1/messages', claudeBody);

		expect(result.response.status).toBe(200);
		expect(seen).toEqual(['Bearer token-a', 'Bearer token-a', 'Bearer token-b']);
		expect(result.context.telemetry).toMatchObject({ accountId: b.id, attempts: 3, rotationReason: 'upstream_transient' });
		expect(OAuthAccounts.policy('claude')).toEqual(before);
		expect(OAuthAccounts.get(a.id)!.cooldownUntil).toBeNull();
	});

	it('a limit hit while retrying the only account is recorded as a retry, not a rotation', async () => {
		const a = add('claude', 'a');
		vi.spyOn(UsageFetcher, 'refreshAfterCooldown').mockImplementation(() => undefined);
		const reset = String(Math.floor(Date.now() / 1000) + 3600);
		let calls = 0;
		vi.stubGlobal(
			'fetch',
			vi.fn(() => {
				calls++;

				if (calls === 1) return Promise.resolve(new Response('unavailable', { status: 503 }));

				return Promise.resolve(
					new Response('{"type":"error","error":{"type":"rate_limit_error","message":"limit"}}', {
						status: 429,
						headers: {
							'anthropic-ratelimit-unified-status': 'rejected',
							'anthropic-ratelimit-unified-5h-status': 'rejected',
							'anthropic-ratelimit-unified-5h-reset': reset,
							'anthropic-ratelimit-unified-reset': reset
						}
					})
				);
			})
		);

		const result = await proxyRequest('/v1/messages', claudeBody);

		expect(result.response.status).toBe(429);
		expect(result.context.telemetry).toMatchObject({ accountId: a.id, attempts: 2, rotationReason: 'upstream_retry' });
	});

	it('a headers timeout is not retried', async () => {
		add('claude', 'a');
		add('claude', 'b');
		const fetchMock = vi.fn(() => Promise.reject(new UpstreamHeadersTimeout(90_000)));
		vi.stubGlobal('fetch', fetchMock);

		const result = await proxyRequest('/v1/messages', claudeBody);

		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(result.response.status).toBe(500);
		const text = await result.response.text();
		expect(text).toContain('no response headers');
	});

	it('a 5xx is answered when the next account is rejected and the rest are cooling down', async () => {
		const a = add('claude', 'a');
		add('claude', 'b');
		const c = add('claude', 'c');
		OAuthAccounts.markCooldown(c.id, Date.now() + 3_600_000, 'usage_limit', false, c.credentialVersion);
		vi.spyOn(OAuth, 'refreshAccountToken').mockResolvedValue(null);
		const seen: string[] = [];
		vi.stubGlobal(
			'fetch',
			vi.fn((_url: string, init?: RequestInit) => {
				seen.push(authOf(init));

				return Promise.resolve(
					authOf(init) === 'Bearer token-a'
						? new Response('unavailable', { status: 503 })
						: new Response('{"error":{"message":"expired"}}', { status: 401 })
				);
			})
		);

		const result = await proxyRequest('/v1/messages', claudeBody);

		expect(OAuthAccounts.get(c.id)!.cooldownUntil).not.toBeNull();
		expect(seen).toEqual(['Bearer token-a', 'Bearer token-a', 'Bearer token-b']);
		expect(result.response.status).toBe(503);
		expect(result.context.telemetry).toMatchObject({ accountId: a.id });
	});

	it('with auto-switch off every retry stays on the active account', async () => {
		add('claude', 'a');
		add('claude', 'b');
		OAuthAccounts.setAutoSwitch('claude', false);
		const seen: string[] = [];
		vi.stubGlobal(
			'fetch',
			vi.fn((_url: string, init?: RequestInit) => {
				seen.push(authOf(init));

				return Promise.resolve(new Response('unavailable', { status: 503 }));
			})
		);

		const result = await proxyRequest('/v1/messages', claudeBody);

		expect(result.response.status).toBe(503);
		expect(seen).toEqual(['Bearer token-a', 'Bearer token-a', 'Bearer token-a']);
	});

	it('an account picked manually during the request is used before any other', async () => {
		add('claude', 'a');
		add('claude', 'b');
		const c = add('claude', 'c');
		const seen: string[] = [];
		vi.stubGlobal(
			'fetch',
			vi.fn((_url: string, init?: RequestInit) => {
				seen.push(authOf(init));

				if (seen.length === 1) {
					OAuthAccounts.select('claude', c.id, OAuthAccounts.policy('claude').revision, 'manual');
				}

				return Promise.resolve(
					authOf(init) === 'Bearer token-a'
						? new Response('unavailable', { status: 503 })
						: new Response('{"usage":{"input_tokens":1}}', { status: 200 })
				);
			})
		);

		const result = await proxyRequest('/v1/messages', claudeBody);

		expect(result.response.status).toBe(200);
		expect(seen).toEqual(['Bearer token-a', 'Bearer token-a', 'Bearer token-c']);
		expect(OAuthAccounts.policy('claude')).toMatchObject({ activeAccountId: c.id, lastSwitchReason: 'manual' });
	});

	it('an account that starts cooling down during the request is not retried', async () => {
		const a = add('claude', 'a');
		const fetchMock = vi.fn(() => {
			OAuthAccounts.markCooldown(a.id, Date.now() + 3_600_000, 'usage_limit', false, a.credentialVersion);

			return Promise.resolve(new Response('unavailable', { status: 503 }));
		});
		vi.stubGlobal('fetch', fetchMock);

		const result = await proxyRequest('/v1/messages', claudeBody);

		expect(OAuthAccounts.get(a.id)!.cooldownUntil).not.toBeNull();
		expect(result.response.status).toBe(503);
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it('a manually picked account that is already cooling down is skipped and stays selected', async () => {
		add('claude', 'a');
		add('claude', 'b');
		const c = add('claude', 'c');
		const seen: string[] = [];
		vi.stubGlobal(
			'fetch',
			vi.fn((_url: string, init?: RequestInit) => {
				seen.push(authOf(init));

				if (seen.length === 1) {
					OAuthAccounts.select('claude', c.id, OAuthAccounts.policy('claude').revision, 'manual');
					OAuthAccounts.markCooldown(c.id, Date.now() + 3_600_000, 'usage_limit', false, c.credentialVersion);
				}

				return Promise.resolve(
					authOf(init) === 'Bearer token-a'
						? new Response('unavailable', { status: 503 })
						: new Response('{"usage":{"input_tokens":1}}', { status: 200 })
				);
			})
		);

		const result = await proxyRequest('/v1/messages', claudeBody);

		expect(result.response.status).toBe(200);
		expect(seen).toEqual(['Bearer token-a', 'Bearer token-a', 'Bearer token-b']);
		expect(OAuthAccounts.policy('claude')).toMatchObject({ activeAccountId: c.id, lastSwitchReason: 'manual' });
	});

	it('a ChatGPT limit hit while retrying the only account is recorded as a retry', async () => {
		const a = add('openai', 'a');
		vi.spyOn(UsageFetcher, 'refreshAfterCooldown').mockImplementation(() => undefined);
		let calls = 0;
		vi.stubGlobal(
			'fetch',
			vi.fn(() => {
				calls++;

				if (calls === 1) return Promise.resolve(new Response('unavailable', { status: 503 }));

				return Promise.resolve(
					new Response('{"error":{"type":"usage_limit_reached","message":"limit","resets_in_seconds":3600}}', { status: 429 })
				);
			})
		);

		const result = await OpenAiClient.proxy(openAiBody);

		expect(result.response.status).toBe(429);
		expect(result.context.telemetry).toMatchObject({ accountId: a.id, attempts: 2, rotationReason: 'upstream_retry' });
	});

	it('an early stream error from the account left behind is answered when the next account is usage-limited', async () => {
		const a = add('claude', 'a');
		add('claude', 'b');
		vi.spyOn(UsageFetcher, 'refreshAfterCooldown').mockImplementation(() => undefined);
		const reset = String(Math.floor(Date.now() / 1000) + 3600);
		vi.stubGlobal(
			'fetch',
			vi.fn((_url: string, init?: RequestInit) =>
				Promise.resolve(
					authOf(init) === 'Bearer token-a'
						? sse([anthropicEvent('error', { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } })])
						: new Response('{"type":"error","error":{"type":"rate_limit_error","message":"limit"}}', {
								status: 429,
								headers: {
									'anthropic-ratelimit-unified-status': 'rejected',
									'anthropic-ratelimit-unified-5h-status': 'rejected',
									'anthropic-ratelimit-unified-5h-reset': reset,
									'anthropic-ratelimit-unified-reset': reset
								}
							})
				)
			)
		);

		const result = await proxyRequest('/v1/messages', claudeStreamBody);

		expect(result.response.status).toBe(200);
		expect(result.response.headers.get('content-type')).toBe('text/event-stream');
		const text = await result.response.text();
		expect(text).toContain('overloaded_error');
		expect(result.context.telemetry).toMatchObject({
			accountId: a.id,
			attempts: 3,
			rotationReason: 'anthropic_usage_limit_5h'
		});
	});

	it('a retry whose wait would end after the retry window is not started', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		add('claude', 'a');
		const fetchMock = vi.fn(() => {
			vi.setSystemTime(Date.now() + UPSTREAM_RETRY.maxElapsedMs - 1_000);

			return Promise.resolve(new Response('busy', { status: 503, headers: { 'retry-after': '2' } }));
		});
		vi.stubGlobal('fetch', fetchMock);

		const result = await proxyRequest('/v1/messages', claudeBody);

		expect(result.response.status).toBe(503);
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it.each([
		{ name: 'a Claude stream', send: () => proxyRequest('/v1/messages', claudeStreamBody), limitMs: 90_000 },
		{ name: 'a buffered Claude request', send: () => proxyRequest('/v1/messages', claudeBody), limitMs: 290_000 },
		{ name: 'a ChatGPT request', send: () => OpenAiClient.proxy(openAiBody), limitMs: 90_000 }
	])('$name without response headers is cut after $limitMs ms', async ({ send, limitMs }) => {
		add('claude', 'a');
		add('openai', 'a');
		const fetchMock = vi.fn(
			(_url: string, init?: RequestInit) =>
				new Promise<Response>((_, reject) => {
					init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
				})
		);
		vi.stubGlobal('fetch', fetchMock);
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		let settled = false;
		const pending = send().finally(() => {
			settled = true;
		});

		await vi.advanceTimersByTimeAsync(0);
		expect(fetchMock).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(limitMs - 1);
		expect(settled).toBe(false);
		await vi.advanceTimersByTimeAsync(1);
		expect(settled).toBe(true);

		const result = await pending;
		const text = await result.response.text();
		expect(text).toContain('no response headers');
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it('budget spent: the last 5xx is answered as-is', async () => {
		add('claude', 'a');
		const fetchMock = vi.fn(() => Promise.resolve(new Response('bad gateway', { status: 502 })));
		vi.stubGlobal('fetch', fetchMock);

		const result = await proxyRequest('/v1/messages', claudeBody);

		expect(result.response.status).toBe(502);
		expect(fetchMock).toHaveBeenCalledTimes(1 + UPSTREAM_RETRY.maxRetries);
	});

	it('a retry-after longer than the bound is not waited through', async () => {
		add('claude', 'a');
		const fetchMock = vi.fn(() => Promise.resolve(new Response('busy', { status: 503, headers: { 'retry-after': '15' } })));
		vi.stubGlobal('fetch', fetchMock);

		const result = await proxyRequest('/v1/messages', claudeBody);

		expect(result.response.status).toBe(503);
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it('transport failure (fetch rejects) is retried', async () => {
		add('claude', 'a');
		let calls = 0;
		vi.stubGlobal(
			'fetch',
			vi.fn(() => {
				calls++;
				if (calls === 1) return Promise.reject(new TypeError('fetch failed'));

				return Promise.resolve(new Response('{"usage":{"input_tokens":1}}', { status: 200 }));
			})
		);

		const result = await proxyRequest('/v1/messages', claudeBody);

		expect(result.response.status).toBe(200);
		expect(calls).toBe(2);
	});

	it('early SSE overloaded_error before output is retried; the client sees only the good stream', async () => {
		add('claude', 'a');
		let calls = 0;
		vi.stubGlobal(
			'fetch',
			vi.fn(() => {
				calls++;

				return Promise.resolve(
					calls === 1
						? sse([
								anthropicEvent('message_start', { type: 'message_start', message: { usage: { input_tokens: 1 } } }),
								anthropicEvent('error', { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } })
							])
						: claudeStream()
				);
			})
		);

		const result = await proxyRequest('/v1/messages', claudeStreamBody);
		const text = await result.response.text();

		expect(calls).toBe(2);
		expect(text).toContain('"text":"ok"');
		expect(text).not.toContain('overloaded_error');
	});

	it('Codex 500 then 200 is retried on the same account', async () => {
		const a = add('openai', 'a');
		let calls = 0;
		vi.stubGlobal(
			'fetch',
			vi.fn(() => {
				calls++;

				return Promise.resolve(
					calls === 1
						? new Response('{"error":{"type":"server_error"}}', { status: 500 })
						: sse([
								`data: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'ok' })}\n\n`,
								`data: ${JSON.stringify({ type: 'response.completed', response: { status: 'completed' } })}\n\n`
							])
				);
			})
		);

		const result = await OpenAiClient.proxy(openAiBody);

		expect(calls).toBe(2);
		expect(result.response.status).toBe(200);
		expect(OAuthAccounts.get(a.id)!.cooldownUntil).toBeNull();
	});
});
