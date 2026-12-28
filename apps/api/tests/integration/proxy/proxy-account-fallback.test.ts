import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import { OAuthAccounts, type OAuthAccountRow } from 'src/database/oauth-accounts';
import { UPSTREAM_RETRY } from 'src/proxy/account-fallback';
import { proxyRequest } from 'src/proxy/anthropic-client';
import { OpenAiClient } from 'src/proxy/openai-client';
import { UsageFetcher } from 'src/usage/usage-fetcher';
import { AccountUsageStore } from 'src/usage/usage-store';

import type { SubscriptionProvider } from '@ungate/shared';

const SEC = () => Math.floor(Date.now() / 1000);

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

/**
 * A rejected upstream body that never ends: the JSON error is followed by an endless filler stream.
 * The coordinator must classify from a bounded prefix and cancel (release) the rest.
 */
function trackedResponse(body: string, init: ResponseInit): { response: Response; cancelled: () => boolean } {
	let wasCancelled = false;
	let sentHead = false;
	const stream = new ReadableStream<Uint8Array>({
		pull(controller) {
			controller.enqueue(new TextEncoder().encode(sentHead ? ' '.repeat(16 * 1024) : body));
			sentHead = true;
		},
		cancel() {
			wasCancelled = true;
		}
	});

	return { response: new Response(stream, init), cancelled: () => wasCancelled };
}

const claudeUsageLimit = (resetSec = SEC() + 3600) => ({
	body: JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message: 'Usage limit reached' } }),
	init: {
		status: 429,
		headers: {
			'content-type': 'application/json',
			'content-length': '999',
			'anthropic-ratelimit-unified-status': 'rejected',
			'anthropic-ratelimit-unified-reset': String(resetSec),
			'retry-after': '3600'
		}
	}
});

const codexUsageLimit = (resetSec?: number) =>
	new Response(
		JSON.stringify({
			error: { type: 'usage_limit_reached', message: 'The usage limit has been reached', plan_type: 'plus', resets_at: resetSec }
		}),
		{ status: 429, headers: { 'content-type': 'application/json' } }
	);

const codexSse = (text: string) =>
	new Response(
		[
			`data: ${JSON.stringify({ type: 'response.output_text.delta', delta: text })}\n\n`,
			`data: ${JSON.stringify({ type: 'response.completed', response: { status: 'completed' } })}\n\n`
		].join(''),
		{ status: 200, headers: { 'content-type': 'text/event-stream' } }
	);

const claudeBody = { model: 'claude-sonnet', messages: [{ role: 'user', content: 'hi' }], max_tokens: 10 } as never;
const openAiBody = { model: 'gpt-5', messages: [{ role: 'user', content: 'hi' }], stream: false } as never;

let refreshAfterCooldown: MockInstance<typeof UsageFetcher.refreshAfterCooldown>;

beforeEach(() => {
	refreshAfterCooldown = vi.spyOn(UsageFetcher, 'refreshAfterCooldown').mockImplementation(() => undefined);
});

afterEach(() => {
	AccountUsageStore.clear();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe('Claude account fallback (proxyRequest)', () => {
	it('A limited → B succeeds, becomes active, and A is cooled down with the upstream reset', async () => {
		const a = add('claude', 'a');
		const b = add('claude', 'b');
		const reset = SEC() + 3600;
		const limited = claudeUsageLimit(reset);
		const rejected = trackedResponse(limited.body, limited.init);
		const seen: string[] = [];
		vi.stubGlobal(
			'fetch',
			vi.fn((_url: string, init?: RequestInit) => {
				seen.push(authOf(init));

				return Promise.resolve(
					seen.length === 1 ? rejected.response : new Response('{"usage":{"input_tokens":1}}', { status: 200 })
				);
			})
		);

		const result = await proxyRequest('/v1/messages', claudeBody);

		expect(result.response.status).toBe(200);
		expect(seen).toEqual(['Bearer token-a', 'Bearer token-b']);
		expect(rejected.cancelled()).toBe(true);
		const policy = OAuthAccounts.policy('claude');
		expect(policy.activeAccountId).toBe(b.id);
		expect(policy.lastSwitchReason).toBe('anthropic_usage_limit');
		const cooled = OAuthAccounts.get(a.id)!;
		expect(cooled.cooldownUntil).toBe(reset * 1000);
		expect(cooled.cooldownEstimated).toBe(false);
		expect(cooled.cooldownReason).toBe('anthropic_usage_limit');
		expect(refreshAfterCooldown).toHaveBeenCalledExactlyOnceWith('claude', a.id);
	});

	it('records usage headers for the limited account and for the one that served the request', async () => {
		const a = add('claude', 'a');
		const b = add('claude', 'b');
		const limited = claudeUsageLimit();
		const fetchMock = vi
			.fn()
			.mockResolvedValueOnce(
				new Response(limited.body, {
					...limited.init,
					headers: { ...limited.init.headers, 'anthropic-ratelimit-unified-5h-utilization': '1' }
				})
			)
			.mockResolvedValueOnce(
				new Response('{"usage":{}}', { status: 200, headers: { 'anthropic-ratelimit-unified-5h-utilization': '0.2' } })
			);
		vi.stubGlobal('fetch', fetchMock);

		const result = await proxyRequest('/v1/messages', claudeBody);

		expect(result.response.status).toBe(200);
		expect(AccountUsageStore.get(a.id)?.windows).toMatchObject([{ id: '5h', usedPercent: 100 }]);
		expect(AccountUsageStore.get(b.id)?.windows).toMatchObject([{ id: '5h', usedPercent: 20 }]);
	});

	it('all accounts limited → provider-compatible 429 with earliest retry time and safe retry-after', async () => {
		const a = add('claude', 'a');
		const b = add('claude', 'b');
		const resetA = SEC() + 7200;
		const resetB = SEC() + 1800;
		let calls = 0;
		vi.stubGlobal(
			'fetch',
			vi.fn(() => {
				calls++;
				const limited = claudeUsageLimit(calls === 1 ? resetA : resetB);
				const claim = calls === 1 ? 'seven_day' : 'five_hour';

				return Promise.resolve(
					new Response(limited.body, {
						...limited.init,
						headers: { ...limited.init.headers, 'anthropic-ratelimit-unified-representative-claim': claim }
					})
				);
			})
		);

		const result = await proxyRequest('/v1/messages', claudeBody);

		expect(calls).toBe(2);
		expect(result.response.status).toBe(429);
		expect(result.response.headers.get('content-length')).toBeNull();
		const retryAfter = Number(result.response.headers.get('retry-after'));
		expect(retryAfter).toBeGreaterThan(1700);
		expect(retryAfter).toBeLessThanOrEqual(1800);
		// Claude Code reads these as a usage limit and, with a reset this far out, stops retrying.
		expect(result.response.headers.get('anthropic-ratelimit-unified-status')).toBe('rejected');
		expect(result.response.headers.get('anthropic-ratelimit-unified-reset')).toBe(String(resetB));
		expect(result.response.headers.get('anthropic-ratelimit-unified-representative-claim')).toBe('five_hour');
		expect(result.response.headers.get('x-should-retry')).toBe('false');
		const json: { type: string; error: { type: string; message: string } } = await result.response.json();
		expect(json.type).toBe('error');
		expect(json.error.type).toBe('rate_limit_error');
		expect(json.error.message).toContain('All saved Claude subscription accounts');
		expect(json.error.message).toContain(new Date(resetB * 1000).toISOString());
		expect(OAuthAccounts.earliestCooldownEnd('claude')).toBe(resetB * 1000);
		expect(OAuthAccounts.get(a.id)?.cooldownUntil).toBe(resetA * 1000);
		expect(OAuthAccounts.get(b.id)?.cooldownUntil).toBe(resetB * 1000);
		// The policy still points at the last account it switched to; no account is tried twice.
		expect(OAuthAccounts.policy('claude').activeAccountId).toBe(b.id);
	});

	it('all limited, the first account frees up first → its window, reset and retry hints win over the last answer', async () => {
		add('claude', 'a');
		add('claude', 'b');
		const resetA = SEC() + 40;
		const resetB = SEC() + 7200;
		const limitedWith = (reset: number, claim: string) => {
			const limited = claudeUsageLimit(reset);

			return new Response(limited.body, {
				...limited.init,
				headers: {
					...limited.init.headers,
					'anthropic-ratelimit-unified-representative-claim': claim,
					'retry-after-ms': '7200000',
					'x-should-retry': 'false'
				}
			});
		};
		vi.stubGlobal(
			'fetch',
			vi.fn().mockResolvedValueOnce(limitedWith(resetA, 'five_hour')).mockResolvedValueOnce(limitedWith(resetB, 'seven_day'))
		);

		const { response } = await proxyRequest('/v1/messages', claudeBody);

		expect(response.status).toBe(429);
		expect(response.headers.get('anthropic-ratelimit-unified-representative-claim')).toBe('five_hour');
		expect(response.headers.get('anthropic-ratelimit-unified-reset')).toBe(String(resetA));
		expect(Number(response.headers.get('retry-after'))).toBeLessThanOrEqual(40);
		expect(response.headers.get('retry-after-ms')).toBeNull();
		expect(response.headers.get('x-should-retry')).toBeNull();
	});

	it('all limited without a reset from upstream → the estimate is only a retry hint, not a reset time', async () => {
		add('claude', 'a');
		add('claude', 'b');
		const { body } = claudeUsageLimit();
		vi.stubGlobal(
			'fetch',
			vi.fn(() =>
				Promise.resolve(
					new Response(body, {
						status: 429,
						headers: {
							'content-type': 'application/json',
							'anthropic-ratelimit-unified-status': 'rejected',
							'anthropic-ratelimit-unified-representative-claim': 'five_hour'
						}
					})
				)
			)
		);

		const { response } = await proxyRequest('/v1/messages', claudeBody);

		expect(response.status).toBe(429);
		expect(response.headers.get('anthropic-ratelimit-unified-representative-claim')).toBe('five_hour');
		expect(response.headers.get('anthropic-ratelimit-unified-reset')).toBeNull();
		const retryAfter = Number(response.headers.get('retry-after'));
		expect(retryAfter).toBeGreaterThanOrEqual(1);
		expect(retryAfter).toBeLessThanOrEqual(60);
		const json: { error: { message: string } } = await response.json();
		expect(json.error.message).toContain('(estimated)');
	});

	it('the reported window and reset never come from an account that needs login', async () => {
		const a = add('claude', 'a');
		const b = add('claude', 'b');
		const reset = SEC() + 1800;
		OAuthAccounts.markCooldown(a.id, reset * 1000, 'anthropic_usage_limit_7d', true);
		OAuthAccounts.markNeedsLogin(a.id, a.credentialVersion, 'refresh_rejected');
		const limited = claudeUsageLimit(reset);
		vi.stubGlobal(
			'fetch',
			vi.fn(() =>
				Promise.resolve(
					new Response(limited.body, {
						...limited.init,
						headers: { ...limited.init.headers, 'anthropic-ratelimit-unified-representative-claim': 'five_hour' }
					})
				)
			)
		);

		const { response } = await proxyRequest('/v1/messages', claudeBody);

		expect(response.status).toBe(429);
		expect(OAuthAccounts.get(b.id)?.cooldownUntil).toBe(reset * 1000);
		expect(response.headers.get('anthropic-ratelimit-unified-representative-claim')).toBe('five_hour');
		expect(response.headers.get('anthropic-ratelimit-unified-reset')).toBe(String(reset));
	});

	it('auto-switch off → no switch, but the cooldown is recorded and a clear 429 is returned', async () => {
		const a = add('claude', 'a');
		add('claude', 'b');
		OAuthAccounts.setAutoSwitch('claude', false);
		const reset = SEC() + 3600;
		const fetchMock = vi.fn(() => {
			const limited = claudeUsageLimit(reset);

			return Promise.resolve(
				new Response(limited.body, {
					...limited.init,
					headers: { ...limited.init.headers, 'anthropic-ratelimit-unified-representative-claim': 'five_hour' }
				})
			);
		});
		vi.stubGlobal('fetch', fetchMock);

		const result = await proxyRequest('/v1/messages', claudeBody);

		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(result.response.status).toBe(429);
		expect(result.response.headers.get('anthropic-ratelimit-unified-representative-claim')).toBe('five_hour');
		expect(result.response.headers.get('anthropic-ratelimit-unified-reset')).toBe(String(reset));
		expect(result.response.headers.get('x-should-retry')).toBe('false');
		const json: { error: { message: string } } = await result.response.json();
		expect(json.error.message).toContain('automatic account switching is off');
		expect(OAuthAccounts.policy('claude').activeAccountId).toBe(a.id);
		expect(OAuthAccounts.get(a.id)?.cooldownUntil).toBeGreaterThan(Date.now());
	});

	it('auto-switch off, a longer cooldown set by a parallel request → its window and reset are reported', async () => {
		const a = add('claude', 'a');
		OAuthAccounts.setAutoSwitch('claude', false);
		const longer = SEC() + 7200;
		const limited = claudeUsageLimit(SEC() + 1800);
		vi.stubGlobal(
			'fetch',
			vi.fn(() => {
				OAuthAccounts.markCooldown(a.id, longer * 1000, 'anthropic_usage_limit_7d', false);

				return Promise.resolve(
					new Response(limited.body, {
						...limited.init,
						headers: { ...limited.init.headers, 'anthropic-ratelimit-unified-representative-claim': 'five_hour' }
					})
				);
			})
		);

		const { response } = await proxyRequest('/v1/messages', claudeBody);

		expect(response.status).toBe(429);
		expect(response.headers.get('anthropic-ratelimit-unified-representative-claim')).toBe('seven_day');
		expect(response.headers.get('anthropic-ratelimit-unified-reset')).toBe(String(longer));
	});

	it('auto-switch off, no reset from upstream → the estimate is only a retry hint, not a reset time', async () => {
		add('claude', 'a');
		OAuthAccounts.setAutoSwitch('claude', false);
		const { body } = claudeUsageLimit();
		vi.stubGlobal(
			'fetch',
			vi.fn(() =>
				Promise.resolve(
					new Response(body, {
						status: 429,
						headers: {
							'content-type': 'application/json',
							'anthropic-ratelimit-unified-status': 'rejected',
							'anthropic-ratelimit-unified-representative-claim': 'five_hour'
						}
					})
				)
			)
		);

		const { response } = await proxyRequest('/v1/messages', claudeBody);

		expect(response.status).toBe(429);
		expect(response.headers.get('anthropic-ratelimit-unified-representative-claim')).toBe('five_hour');
		expect(response.headers.get('anthropic-ratelimit-unified-reset')).toBeNull();
		const retryAfter = Number(response.headers.get('retry-after'));
		expect(retryAfter).toBeGreaterThanOrEqual(1);
		expect(retryAfter).toBeLessThanOrEqual(60);
		const json: { error: { message: string } } = await response.json();
		expect(json.error.message).toContain('automatic account switching is off');
		expect(json.error.message).toContain('(estimated)');
	});

	it('ordinary 429 (no unified rejection) and 5xx never rotate or cool down', async () => {
		const a = add('claude', 'a');
		add('claude', 'b');
		const fetchMock = vi
			.fn()
			.mockResolvedValueOnce(
				new Response(JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message: 'Slow down' } }), {
					status: 429,
					headers: { 'retry-after': '7', 'x-should-retry': 'true' }
				})
			)
			.mockResolvedValueOnce(
				new Response(JSON.stringify({ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }), {
					status: 529
				})
			)
			.mockResolvedValueOnce(new Response('upstream down', { status: 503 }));
		vi.stubGlobal('fetch', fetchMock);

		const throttled = await proxyRequest('/v1/messages', claudeBody);
		expect(throttled.response.status).toBe(429);
		expect(throttled.response.headers.get('retry-after')).toBe('7');
		expect(throttled.response.headers.get('x-should-retry')).toBe('true');
		const throttledJson: { error: { message: string } } = await throttled.response.json();
		expect(throttledJson.error.message).toBe('Slow down');

		// With the transient retry budget off, a 5xx is answered as-is (retries: proxy-upstream-retry.test.ts).
		const savedRetries = UPSTREAM_RETRY.maxRetries;
		UPSTREAM_RETRY.maxRetries = 0;
		try {
			const overloaded = await proxyRequest('/v1/messages', claudeBody);
			expect(overloaded.response.status).toBe(529);
			const unavailable = await proxyRequest('/v1/messages', claudeBody);
			expect(unavailable.response.status).toBe(503);
		} finally {
			UPSTREAM_RETRY.maxRetries = savedRetries;
		}

		expect(fetchMock).toHaveBeenCalledTimes(3);
		expect(OAuthAccounts.policy('claude').activeAccountId).toBe(a.id);
		expect(OAuthAccounts.get(a.id)?.cooldownUntil).toBeNull();
	});

	it('fallback CAS never overrides a concurrent manual selection', async () => {
		const a = add('claude', 'a');
		const b = add('claude', 'b');
		const c = add('claude', 'c');
		const seen: string[] = [];
		vi.stubGlobal(
			'fetch',
			vi.fn((_url: string, init?: RequestInit) => {
				seen.push(authOf(init));
				if (seen.length === 1) {
					// The user manually picks C while the request on A is in flight.
					OAuthAccounts.select('claude', c.id);
					const limited = claudeUsageLimit();

					return Promise.resolve(new Response(limited.body, limited.init));
				}

				return Promise.resolve(new Response('{"usage":{}}', { status: 200 }));
			})
		);

		const result = await proxyRequest('/v1/messages', claudeBody);

		expect(result.response.status).toBe(200);
		// The request follows the user's newer selection (C), never CAS-switching to B.
		expect(seen).toEqual(['Bearer token-a', 'Bearer token-c']);
		const policy = OAuthAccounts.policy('claude');
		expect(policy.activeAccountId).toBe(c.id);
		expect(policy.lastSwitchReason).toBe('manual');
		expect(OAuthAccounts.get(a.id)?.cooldownUntil).toBeGreaterThan(Date.now());
		expect(OAuthAccounts.get(b.id)?.cooldownUntil).toBeNull();
	});

	it('skips cooling-down and needs-login accounts without sending to them', async () => {
		const a = add('claude', 'a');
		const b = add('claude', 'b');
		const c = add('claude', 'c');
		OAuthAccounts.markNeedsLogin(b.id, b.credentialVersion, 'refresh_rejected');
		const seen: string[] = [];
		vi.stubGlobal(
			'fetch',
			vi.fn((_url: string, init?: RequestInit) => {
				seen.push(authOf(init));
				if (seen.length === 1) {
					const limited = claudeUsageLimit();

					return Promise.resolve(new Response(limited.body, limited.init));
				}

				return Promise.resolve(new Response('{"usage":{}}', { status: 200 }));
			})
		);

		const result = await proxyRequest('/v1/messages', claudeBody);

		expect(result.response.status).toBe(200);
		expect(seen).toEqual(['Bearer token-a', 'Bearer token-c']);
		expect(OAuthAccounts.policy('claude').activeAccountId).toBe(c.id);
		expect(OAuthAccounts.get(a.id)?.cooldownUntil).not.toBeNull();
	});

	it('keeps the legacy 401 when there is no usable account', async () => {
		const fetchMock = vi.fn();
		vi.stubGlobal('fetch', fetchMock);

		const result = await proxyRequest('/v1/messages', claudeBody);

		expect(result.response.status).toBe(401);
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it.each([
		{
			name: '403',
			upstream: { status: 403, type: 'permission_error', message: 'no access' },
			expected: { status: 403, type: 'permission_error', message: 'Permission denied: no access' }
		},
		{
			name: '400 for a token limited to Claude Code',
			upstream: {
				status: 400,
				type: 'invalid_request_error',
				message: 'This credential is only authorized for use with Claude Code'
			},
			expected: { status: 403, type: 'permission_error', message: 'OAuth not authorized for API' }
		},
		{
			name: 'ordinary 400',
			upstream: { status: 400, type: 'invalid_request_error', message: 'max_tokens is too large' },
			expected: { status: 400, type: 'invalid_request_error', message: 'max_tokens is too large' }
		}
	])('maps upstream $name without rotating', async ({ upstream, expected }) => {
		const a = add('claude', 'a');
		add('claude', 'b');
		const seen: string[] = [];
		vi.stubGlobal(
			'fetch',
			vi.fn((url: string, init?: RequestInit) => {
				if (url.includes('/oauth/token')) {
					return Promise.resolve(new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 }));
				}

				seen.push(authOf(init));
				const error = { type: upstream.type, message: upstream.message };

				return Promise.resolve(new Response(JSON.stringify({ type: 'error', error }), { status: upstream.status }));
			})
		);

		const result = await proxyRequest('/v1/messages', claudeBody);

		expect(result.response.status).toBe(expected.status);
		const json: unknown = await result.response.json();
		expect(json).toEqual({ type: 'error', error: { type: expected.type, message: expected.message } });
		expect(seen).toEqual(['Bearer token-a']);
		expect(OAuthAccounts.policy('claude').activeAccountId).toBe(a.id);
		expect(OAuthAccounts.get(a.id)?.cooldownUntil).toBeNull();
	});

	it('active account already cooling down → the request goes straight to the next account', async () => {
		const a = add('claude', 'a');
		const b = add('claude', 'b');
		OAuthAccounts.markCooldown(a.id, Date.now() + 60_000, 'usage_limit', false);
		const seen: string[] = [];
		vi.stubGlobal(
			'fetch',
			vi.fn((_url: string, init?: RequestInit) => {
				seen.push(authOf(init));

				return Promise.resolve(new Response('{"usage":{}}', { status: 200 }));
			})
		);

		const result = await proxyRequest('/v1/messages', claudeBody);

		expect(result.response.status).toBe(200);
		expect(seen).toEqual(['Bearer token-b']);
		expect(OAuthAccounts.policy('claude')).toMatchObject({ activeAccountId: b.id, lastSwitchReason: 'cooling_down' });
	});

	it('every account already cooling down → 429 without an upstream request', async () => {
		const a = add('claude', 'a');
		const b = add('claude', 'b');
		const earliest = Date.now() + 60_000;
		OAuthAccounts.markCooldown(a.id, earliest + 60_000, 'usage_limit', false);
		OAuthAccounts.markCooldown(b.id, earliest, 'usage_limit', false);
		const fetchMock = vi.fn();
		vi.stubGlobal('fetch', fetchMock);

		const result = await proxyRequest('/v1/messages', claudeBody);

		expect(result.response.status).toBe(429);
		expect(fetchMock).not.toHaveBeenCalled();
		const json: { error: { message: string } } = await result.response.json();
		expect(json.error.message).toContain(new Date(earliest).toISOString());
	});

	it('rotates past a needs-login active account instead of answering 401', async () => {
		const a = add('claude', 'a');
		const b = add('claude', 'b');
		OAuthAccounts.markNeedsLogin(a.id, a.credentialVersion, 'refresh_rejected');
		const seen: string[] = [];
		vi.stubGlobal(
			'fetch',
			vi.fn((_url: string, init?: RequestInit) => {
				seen.push(authOf(init));

				return Promise.resolve(new Response('{"usage":{}}', { status: 200 }));
			})
		);

		const result = await proxyRequest('/v1/messages', claudeBody);

		expect(result.response.status).toBe(200);
		expect(seen).toEqual(['Bearer token-b']);
		const policy = OAuthAccounts.policy('claude');
		expect(policy.activeAccountId).toBe(b.id);
		expect(policy.lastSwitchReason).toBe('auth');
	});

	it('active account needs login and the rest are cooling down → 429 with the earliest retry time', async () => {
		const a = add('claude', 'a');
		const b = add('claude', 'b');
		const reset = Date.now() + 1_800_000;
		OAuthAccounts.markNeedsLogin(a.id, a.credentialVersion, 'refresh_rejected');
		OAuthAccounts.markCooldown(b.id, reset, 'usage_limit', false);
		const fetchMock = vi.fn();
		vi.stubGlobal('fetch', fetchMock);

		const result = await proxyRequest('/v1/messages', claudeBody);

		expect(result.response.status).toBe(429);
		expect(fetchMock).not.toHaveBeenCalled();
		const retryAfter = Number(result.response.headers.get('retry-after'));
		expect(retryAfter).toBeGreaterThan(1700);
		expect(retryAfter).toBeLessThanOrEqual(1800);
		const json: { error: { type: string; message: string } } = await result.response.json();
		expect(json.error.type).toBe('rate_limit_error');
		expect(json.error.message).toContain('needs to sign in again');
		expect(json.error.message).toContain(new Date(reset).toISOString());
	});

	it('active account gets a 401 after refresh and the rest are cooling down → 429 with the earliest retry time', async () => {
		const a = add('claude', 'a');
		const b = add('claude', 'b');
		OAuthAccounts.markCooldown(b.id, Date.now() + 1_800_000, 'usage_limit', false);
		const seen: string[] = [];
		vi.stubGlobal(
			'fetch',
			vi.fn((url: string, init?: RequestInit) => {
				if (url.includes('/oauth/token')) {
					return Promise.resolve(
						new Response(JSON.stringify({ access_token: 'refreshed-a', refresh_token: 'refresh-a2', expires_in: 3600 }))
					);
				}

				seen.push(authOf(init));

				return Promise.resolve(
					new Response('{"type":"error","error":{"type":"authentication_error","message":"revoked"}}', { status: 401 })
				);
			})
		);

		const result = await proxyRequest('/v1/messages', claudeBody);

		expect(result.response.status).toBe(429);
		expect(seen).toEqual(['Bearer token-a', 'Bearer refreshed-a']);
		const retryAfter = Number(result.response.headers.get('retry-after'));
		expect(retryAfter).toBeGreaterThan(1700);
		expect(retryAfter).toBeLessThanOrEqual(1800);
		expect(OAuthAccounts.get(a.id)?.needsLogin).toBe(false);
	});

	it('429 after failed logins records the last tried account and the reason of the earliest reset', async () => {
		add('claude', 'a');
		const b = add('claude', 'b');
		const c = add('claude', 'c');
		const d = add('claude', 'd');
		OAuthAccounts.markCooldown(b.id, Date.now() + 3_600_000, 'anthropic_usage_limit_7d', false);
		OAuthAccounts.markCooldown(c.id, Date.now() + 1_800_000, 'anthropic_usage_limit_5h', false);
		vi.stubGlobal(
			'fetch',
			vi.fn((url: string) => {
				if (url.includes('/oauth/token')) {
					return Promise.resolve(
						new Response(JSON.stringify({ access_token: 'refreshed', refresh_token: 'refresh-2', expires_in: 3600 }))
					);
				}

				return Promise.resolve(
					new Response('{"type":"error","error":{"type":"authentication_error","message":"revoked"}}', { status: 401 })
				);
			})
		);

		const result = await proxyRequest('/v1/messages', claudeBody);

		expect(result.response.status).toBe(429);
		expect(result.context.telemetry).toEqual({
			accountId: d.id,
			attempts: 2,
			rotationReason: 'anthropic_usage_limit_5h',
			stopReason: 'error'
		});
	});

	it('nothing active and the only account is cooling down → 401 without an upstream request', async () => {
		const a = add('claude', 'a');
		const b = add('claude', 'b');
		OAuthAccounts.markCooldown(b.id, Date.now() + 1_800_000, 'usage_limit', false);
		OAuthAccounts.remove('claude', a.id);
		expect(OAuthAccounts.policy('claude')).toMatchObject({ activeAccountId: null, autoSwitch: true });
		const fetchMock = vi.fn();
		vi.stubGlobal('fetch', fetchMock);

		const result = await proxyRequest('/v1/messages', claudeBody);

		expect(result.response.status).toBe(401);
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it('auto-switch off, active account needs login → 401 even while another account is cooling down', async () => {
		const a = add('claude', 'a');
		const b = add('claude', 'b');
		OAuthAccounts.markNeedsLogin(a.id, a.credentialVersion, 'refresh_rejected');
		OAuthAccounts.markCooldown(b.id, Date.now() + 1_800_000, 'usage_limit', false);
		OAuthAccounts.setAutoSwitch('claude', false);
		const fetchMock = vi.fn();
		vi.stubGlobal('fetch', fetchMock);

		const result = await proxyRequest('/v1/messages', claudeBody);

		expect(result.response.status).toBe(401);
		expect(fetchMock).not.toHaveBeenCalled();
		expect(OAuthAccounts.policy('claude').activeAccountId).toBe(a.id);
	});

	it('auto-switch off → a 401 stays on the active account', async () => {
		const a = add('claude', 'a');
		add('claude', 'b');
		OAuthAccounts.setAutoSwitch('claude', false);
		const seen: string[] = [];
		vi.stubGlobal(
			'fetch',
			vi.fn((url: string, init?: RequestInit) => {
				if (url.includes('/oauth/token')) {
					return Promise.resolve(
						new Response(JSON.stringify({ access_token: 'refreshed-a', refresh_token: 'refresh-a2', expires_in: 3600 }))
					);
				}

				seen.push(authOf(init));

				return Promise.resolve(
					new Response('{"type":"error","error":{"type":"authentication_error","message":"revoked"}}', { status: 401 })
				);
			})
		);

		const result = await proxyRequest('/v1/messages', claudeBody);

		expect(result.response.status).toBe(401);
		expect(seen).toEqual(['Bearer token-a', 'Bearer refreshed-a']);
		expect(OAuthAccounts.policy('claude').activeAccountId).toBe(a.id);
		expect(OAuthAccounts.get(a.id)?.needsLogin).toBe(false);
	});

	it('a 401 with a rejected refresh marks the account needs-login, logs it and rotates', async () => {
		const a = add('claude', 'a');
		const b = add('claude', 'b');
		const seen: string[] = [];
		const events: string[] = [];
		vi.spyOn(console, 'log').mockImplementation((line: unknown) => {
			if (typeof line === 'string' && line.startsWith('{')) events.push(line);
		});
		vi.stubGlobal(
			'fetch',
			vi.fn((url: string, init?: RequestInit) => {
				if (url.includes('/oauth/token')) {
					return Promise.resolve(new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 }));
				}

				seen.push(authOf(init));

				return Promise.resolve(
					authOf(init) === 'Bearer token-b'
						? new Response('{"usage":{}}', { status: 200 })
						: new Response('{"type":"error","error":{"type":"authentication_error","message":"expired"}}', { status: 401 })
				);
			})
		);

		const result = await proxyRequest('/v1/messages', claudeBody);

		expect(result.response.status).toBe(200);
		expect(seen).toEqual(['Bearer token-a', 'Bearer token-b']);
		expect(OAuthAccounts.get(a.id)?.needsLogin).toBe(true);
		expect(OAuthAccounts.policy('claude')).toMatchObject({ activeAccountId: b.id, lastSwitchReason: 'auth' });
		expect(events.map((line) => JSON.parse(line) as Record<string, unknown>)).toEqual([
			{ event: 'account_needs_login', provider: 'claude', accountId: a.id, cause: 'refresh_rejected' }
		]);
	});

	it('a 401 that survives the refresh rotates with reason auth and keeps the account signed in', async () => {
		const a = add('claude', 'a');
		const b = add('claude', 'b');
		const seen: string[] = [];
		vi.stubGlobal(
			'fetch',
			vi.fn((url: string, init?: RequestInit) => {
				if (url.includes('/oauth/token')) {
					expect(init?.signal).toBeInstanceOf(AbortSignal);

					return Promise.resolve(
						new Response(JSON.stringify({ access_token: 'refreshed-a', refresh_token: 'refresh-a2', expires_in: 3600 }))
					);
				}
				seen.push(authOf(init));

				return Promise.resolve(
					authOf(init) === 'Bearer token-b'
						? new Response('{"usage":{}}', { status: 200 })
						: new Response('{"type":"error","error":{"type":"authentication_error","message":"revoked"}}', { status: 401 })
				);
			})
		);

		const result = await proxyRequest('/v1/messages', claudeBody);

		expect(result.response.status).toBe(200);
		expect(seen).toEqual(['Bearer token-a', 'Bearer refreshed-a', 'Bearer token-b']);
		expect(OAuthAccounts.get(a.id)?.needsLogin).toBe(false);
		expect(OAuthAccounts.policy('claude').activeAccountId).toBe(b.id);
		expect(OAuthAccounts.policy('claude').lastSwitchReason).toBe('auth');
	});

	it('answers the upstream 401 when every account is rejected after refresh, without signing any out', async () => {
		add('claude', 'a');
		add('claude', 'b');
		vi.stubGlobal(
			'fetch',
			vi.fn((url: string) =>
				Promise.resolve(
					url.includes('/oauth/token')
						? new Response(JSON.stringify({ access_token: 'refreshed-a', refresh_token: 'refresh-a2', expires_in: 3600 }))
						: new Response('{"type":"error","error":{"type":"authentication_error","message":"revoked"}}', { status: 401 })
				)
			)
		);

		const result = await proxyRequest('/v1/messages', claudeBody);

		expect(result.response.status).toBe(401);
		const json: unknown = await result.response.json();
		expect(json).toEqual({ type: 'error', error: { type: 'authentication_error', message: 'OAuth token invalid: revoked' } });
		expect(OAuthAccounts.list('claude').map((account) => account.needsLogin)).toEqual([false, false]);
	});

	it('a failed refresh rotates without marking the account needs-login', async () => {
		const a = add('claude', 'a');
		add('claude', 'b');
		vi.stubGlobal(
			'fetch',
			vi.fn((url: string, init?: RequestInit) => {
				if (url.includes('/oauth/token')) return Promise.resolve(new Response('busy', { status: 503 }));

				return Promise.resolve(
					authOf(init) === 'Bearer token-b'
						? new Response('{"usage":{}}', { status: 200 })
						: new Response('{"type":"error","error":{"type":"authentication_error"}}', { status: 401 })
				);
			})
		);

		const result = await proxyRequest('/v1/messages', claudeBody);

		expect(result.response.status).toBe(200);
		expect(OAuthAccounts.get(a.id)?.needsLogin).toBe(false);
	});

	it('skips a fallback account whose expired token cannot be refreshed', async () => {
		add('claude', 'a');
		const b = add('claude', 'b');
		const c = add('claude', 'c');
		OAuthAccounts.updateCredentials(b.id, b.credentialVersion, {
			accessToken: 'token-b',
			refreshToken: 'refresh-b',
			expiresAt: 0
		});
		const seen: string[] = [];
		vi.stubGlobal(
			'fetch',
			vi.fn((url: string, init?: RequestInit) => {
				if (url.includes('/oauth/token')) {
					return Promise.resolve(new Response('{}', { status: 503 }));
				}

				seen.push(authOf(init));

				if (seen.length === 1) {
					const limited = claudeUsageLimit();

					return Promise.resolve(new Response(limited.body, limited.init));
				}

				return Promise.resolve(new Response('{"usage":{}}', { status: 200 }));
			})
		);

		const result = await proxyRequest('/v1/messages', claudeBody);

		expect(result.response.status).toBe(200);
		expect(seen).toEqual(['Bearer token-a', 'Bearer token-c']);
		expect(OAuthAccounts.policy('claude')).toMatchObject({ activeAccountId: c.id, lastSwitchReason: 'auth' });
		expect(OAuthAccounts.get(b.id)?.needsLogin).toBe(false);
	});

	it.each([
		{ autoSwitch: true, status: 200, calls: 1, activeToken: 'token-b', recovered: true },
		{ autoSwitch: false, status: 401, calls: 0, activeToken: undefined, recovered: false }
	])(
		'nothing active, auto-switch $autoSwitch → status $status',
		async ({ autoSwitch, status, calls, activeToken, recovered }) => {
			const a = add('claude', 'a');
			const b = add('claude', 'b');
			OAuthAccounts.markCooldown(b.id, Date.now() + 60_000, 'usage_limit', false);
			OAuthAccounts.remove('claude', a.id);
			OAuthAccounts.clearCooldown(b.id);
			OAuthAccounts.setAutoSwitch('claude', autoSwitch);
			expect(OAuthAccounts.policy('claude').activeAccountId).toBeNull();
			const fetchMock = vi.fn(() => Promise.resolve(new Response('{"usage":{}}', { status: 200 })));
			vi.stubGlobal('fetch', fetchMock);

			const result = await proxyRequest('/v1/messages', claudeBody);

			expect(result.response.status).toBe(status);
			expect(fetchMock).toHaveBeenCalledTimes(calls);
			expect(OAuthAccounts.active('claude')?.accessToken).toBe(activeToken);
			expect(OAuthAccounts.policy('claude').lastSwitchReason === 'auto_recover').toBe(recovered);
		}
	);
});

describe('ChatGPT Codex account fallback (OpenAiClient.proxy)', () => {
	it('A limited → B succeeds and becomes active; uses the pinned workspace header', async () => {
		const a = add('openai', 'a');
		const b = add('openai', 'b');
		const reset = SEC() + 900;
		const seen: string[] = [];
		vi.stubGlobal(
			'fetch',
			vi.fn((_url: string, init?: RequestInit) => {
				const headers = init?.headers as Record<string, string>;
				seen.push(`${headers.authorization}|${headers['chatgpt-account-id']}`);

				return Promise.resolve(seen.length === 1 ? codexUsageLimit(reset) : codexSse('hello from b'));
			})
		);

		const result = await OpenAiClient.proxy(openAiBody);

		expect(result.response.status).toBe(200);
		const json: { choices: { message: { content: string } }[] } = await result.response.json();
		expect(json.choices[0].message.content).toBe('hello from b');
		expect(seen).toEqual(['Bearer token-a|ws-a', 'Bearer token-b|ws-b']);
		expect(OAuthAccounts.policy('openai').activeAccountId).toBe(b.id);
		expect(OAuthAccounts.get(a.id)).toMatchObject({
			cooldownUntil: reset * 1000,
			cooldownEstimated: false,
			cooldownReason: 'codex_usage_limit_reached'
		});
	});

	it('records Codex usage headers and the plan type', async () => {
		const a = add('openai', 'a');
		const upstream = codexSse('hello');
		upstream.headers.set('x-codex-primary-used-percent', '42');
		upstream.headers.set('x-codex-plan-type', 'plus');
		vi.stubGlobal('fetch', vi.fn().mockResolvedValue(upstream));

		const result = await OpenAiClient.proxy(openAiBody);

		expect(result.response.status).toBe(200);
		expect(AccountUsageStore.get(a.id)).toMatchObject({
			source: 'headers',
			planType: 'plus',
			windows: [{ id: 'primary', usedPercent: 42 }]
		});
	});

	it('all limited → 429 with earliest (estimated) retry time', async () => {
		add('openai', 'a');
		add('openai', 'b');
		vi.stubGlobal(
			'fetch',
			vi.fn(() => Promise.resolve(codexUsageLimit()))
		);

		const before = Date.now();
		const result = await OpenAiClient.proxy(openAiBody);

		expect(result.response.status).toBe(429);
		expect(result.context.source).toBe('error');
		const json: { error: { message: string; type: string } } = await result.response.json();
		expect(json.error.type).toBe('usage_limit_reached');
		expect(json.error.message).toContain('All saved ChatGPT subscription accounts');
		expect(json.error.message).toContain('(estimated)');
		const earliest = OAuthAccounts.earliestCooldownEnd('openai')!;
		expect(earliest).toBeGreaterThanOrEqual(before + 60_000);
		expect(earliest).toBeLessThanOrEqual(Date.now() + 60_000);
		// Codex would show `resets_at` as the exact reset time, so a guess is left out.
		expect(json.error).not.toHaveProperty('resets_at');
		expect(result.response.headers.get('anthropic-ratelimit-unified-status')).toBeNull();
		expect(Number(result.response.headers.get('retry-after'))).toBeLessThanOrEqual(60);
	});

	it('auto-switch off, no reset from upstream → 429 without resets_at', async () => {
		add('openai', 'a');
		OAuthAccounts.setAutoSwitch('openai', false);
		vi.stubGlobal(
			'fetch',
			vi.fn(() => Promise.resolve(codexUsageLimit()))
		);

		const result = await OpenAiClient.proxy(openAiBody);

		expect(result.response.status).toBe(429);
		const json: { error: { message: string; type: string } } = await result.response.json();
		expect(json.error.type).toBe('usage_limit_reached');
		expect(json.error).not.toHaveProperty('resets_at');
		expect(json.error.message).toContain('(estimated)');
	});

	it('all limited with known resets → resets_at is the earliest one in epoch seconds', async () => {
		add('openai', 'a');
		add('openai', 'b');
		const resetA = SEC() + 1800;
		const resetB = SEC() + 7200;
		vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(codexUsageLimit(resetA)).mockResolvedValueOnce(codexUsageLimit(resetB)));

		const result = await OpenAiClient.proxy(openAiBody);

		expect(result.response.status).toBe(429);
		const json: { error: { type: string; resets_at?: number } } = await result.response.json();
		expect(json.error).toMatchObject({ type: 'usage_limit_reached', resets_at: resetA });
	});

	it('ordinary rate_limit_exceeded 429 does not rotate and keeps upstream detail', async () => {
		const a = add('openai', 'a');
		add('openai', 'b');
		const fetchMock = vi.fn(() =>
			Promise.resolve(
				new Response(
					JSON.stringify({ error: { type: 'rate_limit_exceeded', code: 'rate_limit_exceeded', message: 'Too many requests' } }),
					{
						status: 429,
						headers: { 'retry-after': '3', 'content-encoding': 'gzip', 'content-length': '5' }
					}
				)
			)
		);
		vi.stubGlobal('fetch', fetchMock);

		const result = await OpenAiClient.proxy(openAiBody);

		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(result.response.status).toBe(429);
		expect(result.response.headers.get('retry-after')).toBe('3');
		expect(result.response.headers.get('content-encoding')).toBeNull();
		const json: unknown = await result.response.json();
		expect(json).toEqual({
			error: { message: 'Too many requests', type: 'rate_limit_exceeded', code: 'rate_limit_exceeded' }
		});
		expect(OAuthAccounts.policy('openai').activeAccountId).toBe(a.id);
		expect(OAuthAccounts.get(a.id)?.cooldownUntil).toBeNull();
	});

	it('pins the 401 retry to the account and workspace the request used', async () => {
		const a = add('openai', 'a');
		const b = add('openai', 'b');
		const seen: string[] = [];
		vi.stubGlobal(
			'fetch',
			vi.fn((url: string, init?: RequestInit) => {
				if (url.includes('/oauth/token')) {
					// Manual switch lands while the refresh is in flight.
					OAuthAccounts.select('openai', b.id);

					return Promise.resolve(new Response(JSON.stringify({ access_token: 'refreshed-a', expires_in: 3600 })));
				}

				const headers = init?.headers as Record<string, string>;
				seen.push(`${headers.authorization}|${headers['chatgpt-account-id']}`);

				return Promise.resolve(seen.length === 1 ? new Response('{}', { status: 401 }) : codexSse('after refresh'));
			})
		);

		const result = await OpenAiClient.proxy(openAiBody);

		expect(result.response.status).toBe(200);
		expect(seen).toEqual(['Bearer token-a|ws-a', 'Bearer refreshed-a|ws-a']);
		expect(OAuthAccounts.get(a.id)?.accessToken).toBe('refreshed-a');
		expect(OAuthAccounts.get(b.id)?.accessToken).toBe('token-b');
	});

	it('a Codex 401 after refresh rotates to the next account', async () => {
		const a = add('openai', 'a');
		const b = add('openai', 'b');
		const seen: string[] = [];
		vi.stubGlobal(
			'fetch',
			vi.fn((url: string, init?: RequestInit) => {
				if (url.includes('/oauth/token')) {
					expect(init?.signal).toBeInstanceOf(AbortSignal);

					return Promise.resolve(
						new Response(JSON.stringify({ access_token: 'refreshed-a', refresh_token: 'refresh-a2', expires_in: 3600 }))
					);
				}
				const headers = init?.headers as Record<string, string>;
				seen.push(headers.authorization);

				return Promise.resolve(
					headers.authorization === 'Bearer token-b' ? codexSse('hello from b') : new Response('{}', { status: 401 })
				);
			})
		);

		const result = await OpenAiClient.proxy(openAiBody);

		expect(result.response.status).toBe(200);
		expect(seen).toEqual(['Bearer token-a', 'Bearer refreshed-a', 'Bearer token-b']);
		expect(OAuthAccounts.get(a.id)?.needsLogin).toBe(false);
		expect(OAuthAccounts.policy('openai').activeAccountId).toBe(b.id);
	});

	it('401 with a rejected refresh token → 401 and the account needs login', async () => {
		const a = add('openai', 'a');
		vi.stubGlobal(
			'fetch',
			vi.fn((url: string) => {
				if (url.includes('/oauth/token')) {
					return Promise.resolve(new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 }));
				}

				return Promise.resolve(new Response('{}', { status: 401 }));
			})
		);

		const result = await OpenAiClient.proxy(openAiBody);

		expect(result.response.status).toBe(401);
		const json: { error: { message: string; type: string } } = await result.response.json();
		expect(json.error).toMatchObject({ message: 'ChatGPT OAuth token invalid', type: 'authentication_error' });
		expect(OAuthAccounts.get(a.id)?.needsLogin).toBe(true);
	});

	it('account without a workspace → 401 asking to log in again, nothing sent upstream', async () => {
		OAuthAccounts.saveLogin(
			'openai',
			{ accessToken: 'token-a', refreshToken: 'refresh-a', expiresAt: Date.now() + 3_600_000 },
			{ providerUserId: 'a' },
			[]
		);
		const fetchMock = vi.fn();
		vi.stubGlobal('fetch', fetchMock);

		const result = await OpenAiClient.proxy(openAiBody);

		expect(result.response.status).toBe(401);
		expect(fetchMock).not.toHaveBeenCalled();
		const json: { error: { message: string } } = await result.response.json();
		expect(json.error.message).toContain('ChatGPT account id missing');
	});

	it('network failure → 502 without a cooldown once retries are spent; client abort → 499', async () => {
		const a = add('openai', 'a');
		add('openai', 'b');
		const fetchMock = vi.fn().mockRejectedValue(new TypeError('fetch failed'));
		vi.stubGlobal('fetch', fetchMock);
		const attempts = 1 + UPSTREAM_RETRY.maxRetries;
		const savedDelay = UPSTREAM_RETRY.baseDelayMs;
		UPSTREAM_RETRY.baseDelayMs = 1;

		const failed = await OpenAiClient.proxy(openAiBody).finally(() => {
			UPSTREAM_RETRY.baseDelayMs = savedDelay;
		});

		expect(failed.response.status).toBe(502);
		expect(fetchMock).toHaveBeenCalledTimes(attempts);
		expect(OAuthAccounts.get(a.id)?.cooldownUntil).toBeNull();

		const controller = new AbortController();
		controller.abort();
		const aborted = await OpenAiClient.proxy(openAiBody, controller.signal);

		expect(aborted.response.status).toBe(499);
		expect(aborted.context).toMatchObject({ source: 'openai', telemetry: { stopReason: 'aborted' } });
		expect(fetchMock).toHaveBeenCalledTimes(attempts);
	});
});
