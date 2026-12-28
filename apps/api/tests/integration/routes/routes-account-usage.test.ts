import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { OAuth } from 'src/auth/oauth';
import { config } from 'src/config';
import { OAuthAccounts, type OAuthAccountRow } from 'src/database/oauth-accounts';
import anthropicPlugin from 'src/routes/anthropic';
import authPlugin from 'src/routes/auth';
import { ModelCooldowns } from 'src/usage/model-cooldowns';
import { UsageFetcher } from 'src/usage/usage-fetcher';
import { AccountUsageStore } from 'src/usage/usage-store';

import { withPlugin } from '../test-harness';

import type { AccountListResponse, SubscriptionProvider } from '@ungate/shared';

const SEC = () => Math.floor(Date.now() / 1000);

function add(provider: SubscriptionProvider, user: string): OAuthAccountRow {
	return OAuthAccounts.saveLogin(
		provider,
		{ accessToken: `token-${user}`, refreshToken: `refresh-${user}`, expiresAt: Date.now() + 3_600_000 },
		{ providerUserId: user, providerAccountId: provider === 'openai' ? `ws-${user}` : null, email: `${user}@example.com` },
		OAuthAccounts.list(provider)
	);
}

function headerOf(init: RequestInit | undefined, name: string): string {
	const headers = (init?.headers ?? {}) as Record<string, string>;
	const key = Object.keys(headers).find((candidate) => candidate.toLowerCase() === name);

	return key ? headers[key] : '';
}

const urlOf = (input: string | URL | Request): string =>
	typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;

const json = (body: unknown, status = 200) =>
	new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const claudeUsageBody = (utilization: number) => ({
	five_hour: { utilization, resets_at: new Date(Date.now() + 3_600_000).toISOString() },
	seven_day: { utilization: 30, resets_at: null },
	seven_day_opus: null
});

beforeEach(() => {
	AccountUsageStore.clear();
	UsageFetcher.reset();
});

afterEach(() => {
	vi.restoreAllMocks();
});

describe('account usage', () => {
	it('fetches Claude usage for every account and throttles repeat fetches', async () => {
		const a = add('claude', 'a');
		const b = add('claude', 'b');
		const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
			expect(headerOf(init, 'anthropic-beta')).toBe(config.anthropic.usageBeta);
			expect(headerOf(init, 'user-agent')).toMatch(/^claude-cli\//);
			if (urlOf(input) === config.anthropic.profileUrl) return Promise.resolve(json({ organization: {} }));
			expect(urlOf(input)).toBe(config.anthropic.usageUrl);

			return Promise.resolve(json(claudeUsageBody(headerOf(init, 'authorization') === 'Bearer token-a' ? 10 : 80)));
		});
		const app = await withPlugin(authPlugin);
		try {
			const response = await app.inject({ method: 'POST', url: '/auth/claude/usage/refresh', payload: {} });
			expect(response.statusCode).toBe(200);
			expect(response.body).not.toMatch(/token-/);
			const accounts = response.json<AccountListResponse>().accounts;
			const usageOf = (id: string) => accounts.find((account) => account.id === id)?.usage;
			expect(usageOf(a.id)).toMatchObject({
				source: 'endpoint',
				error: null,
				windows: [{ id: '5h', usedPercent: 10 }, { id: '7d' }]
			});
			expect(usageOf(b.id)?.windows[0]).toMatchObject({ id: '5h', usedPercent: 80 });
			// Usage + profile per account.
			expect(fetchMock).toHaveBeenCalledTimes(4);

			await app.inject({ method: 'POST', url: '/auth/claude/usage/refresh', payload: { accountId: a.id } });
			expect(fetchMock).toHaveBeenCalledTimes(4);

			const list = await app.inject({ method: 'GET', url: '/auth/claude/accounts' });
			expect(list.json<AccountListResponse>().accounts[0].usage?.windows).toHaveLength(2);

			const missing = await app.inject({ method: 'POST', url: '/auth/claude/usage/refresh', payload: { accountId: 'nope' } });
			expect(missing.statusCode).toBe(404);
			const crossProvider = await app.inject({ method: 'POST', url: '/auth/openai/usage/refresh', payload: { accountId: a.id } });
			expect(crossProvider.statusCode).toBe(404);
		} finally {
			await app.close();
		}
	});

	it('fetches ChatGPT usage with the workspace header and retries once after a 401 refresh', async () => {
		const a = add('openai', 'a');
		const calls: string[] = [];
		vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
			const url = urlOf(input);
			if (url === config.openai.oauth.tokenUrl) {
				calls.push('refresh');

				return Promise.resolve(json({ access_token: 'token-a2', refresh_token: 'refresh-a2', expires_in: 3600 }));
			}
			expect(url).toBe(config.openai.usageUrl);
			expect(headerOf(init, 'chatgpt-account-id')).toBe('ws-a');
			const auth = headerOf(init, 'authorization');
			calls.push(auth);
			if (auth === 'Bearer token-a') return Promise.resolve(json({ error: 'expired' }, 401));

			return Promise.resolve(
				json({
					plan_type: 'pro',
					rate_limit: {
						primary_window: { used_percent: 40, limit_window_seconds: 18000, reset_after_seconds: 600 },
						secondary_window: { used_percent: 5, limit_window_seconds: 604800, reset_at: SEC() + 86400 }
					}
				})
			);
		});
		const app = await withPlugin(authPlugin);
		try {
			const response = await app.inject({ method: 'POST', url: '/auth/openai/usage/refresh', payload: { accountId: a.id } });
			expect(calls).toEqual(['Bearer token-a', 'refresh', 'Bearer token-a2']);
			expect(response.json<AccountListResponse>().accounts[0].usage).toMatchObject({
				planType: 'pro',
				error: null,
				windows: [
					{ id: 'primary', label: '5-hour', usedPercent: 40 },
					{ id: 'secondary', label: 'Weekly', usedPercent: 5 }
				]
			});
			expect(OAuthAccounts.get(a.id)?.needsLogin).toBe(false);
			expect(OAuthAccounts.get(a.id)?.cooldownUntil).toBeNull();
		} finally {
			await app.close();
		}
	});

	it('retries Claude usage with a refreshed token after a 401', async () => {
		const a = add('claude', 'a');
		const calls: string[] = [];
		vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
			if (urlOf(input) === config.claude.oauth.tokenUrl) {
				calls.push('refresh');

				return Promise.resolve(json({ access_token: 'token-a2', refresh_token: 'refresh-a2', expires_in: 3600 }));
			}

			const auth = headerOf(init, 'authorization');

			if (urlOf(input) === config.anthropic.profileUrl) {
				calls.push(`profile ${auth}`);

				return Promise.resolve(json({ organization: {} }));
			}

			calls.push(auth);

			if (auth === 'Bearer token-a') {
				return Promise.resolve(json({ error: 'expired' }, 401));
			}

			return Promise.resolve(json(claudeUsageBody(15)));
		});
		const app = await withPlugin(authPlugin);

		try {
			const response = await app.inject({ method: 'POST', url: '/auth/claude/usage/refresh', payload: { accountId: a.id } });
			expect(calls).toEqual(['Bearer token-a', 'refresh', 'Bearer token-a2', 'profile Bearer token-a2']);
			expect(response.json<AccountListResponse>().accounts[0].usage).toMatchObject({
				error: null,
				windows: [{ id: '5h', usedPercent: 15 }, { id: '7d' }]
			});
		} finally {
			await app.close();
		}
	});

	it('asks to reconnect when the refresh after a 401 is rejected', async () => {
		add('claude', 'a');
		let usageCalls = 0;
		vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
			if (urlOf(input) === config.claude.oauth.tokenUrl) {
				return Promise.resolve(json({ error: 'invalid_grant' }, 400));
			}

			usageCalls++;

			return Promise.resolve(json({ error: 'expired' }, 401));
		});
		const app = await withPlugin(authPlugin);

		try {
			const response = await app.inject({ method: 'POST', url: '/auth/claude/usage/refresh' });
			expect(response.json<AccountListResponse>().accounts[0].usage?.error).toBe('Login expired; reconnect this account');
			expect(usageCalls).toBe(1);
		} finally {
			await app.close();
		}
	});

	it('records fetch errors without touching account state', async () => {
		const a = add('claude', 'a');
		vi.spyOn(globalThis, 'fetch').mockResolvedValue(json({ error: 'boom' }, 500));
		const app = await withPlugin(authPlugin);
		try {
			const response = await app.inject({ method: 'POST', url: '/auth/claude/usage/refresh' });
			expect(response.json<AccountListResponse>().accounts[0].usage).toMatchObject({
				windows: [],
				error: 'Usage request failed (HTTP 500)'
			});
			expect(OAuthAccounts.get(a.id)).toMatchObject({ needsLogin: false, cooldownUntil: null });
		} finally {
			await app.close();
		}
	});

	it.each([
		{
			name: 'a timeout',
			upstream: () => Promise.reject(new DOMException('x', 'TimeoutError')),
			error: 'Usage request timed out'
		},
		{
			name: 'a network failure',
			upstream: () => Promise.reject(new TypeError('secret')),
			error: 'Usage request failed'
		},
		{
			name: 'a non-JSON body',
			upstream: () => Promise.resolve(new Response('<html>', { status: 200 })),
			error: 'Usage response was not JSON'
		}
	])('reports $name with a dashboard-safe message', async ({ upstream, error }) => {
		add('claude', 'a');
		vi.spyOn(globalThis, 'fetch').mockImplementation(upstream);
		const app = await withPlugin(authPlugin);

		try {
			const response = await app.inject({ method: 'POST', url: '/auth/claude/usage/refresh' });
			expect(response.statusCode).toBe(200);
			expect(response.json<AccountListResponse>().accounts[0].usage?.error).toBe(error);
			expect(response.body).not.toContain('secret');
		} finally {
			await app.close();
		}
	});

	it('hides the details of unexpected internal errors', async () => {
		add('claude', 'a');
		vi.spyOn(OAuth, 'getValidToken').mockRejectedValue(new Error('secret'));
		const app = await withPlugin(authPlugin);

		try {
			const response = await app.inject({ method: 'POST', url: '/auth/claude/usage/refresh' });
			expect(response.json<AccountListResponse>().accounts[0].usage?.error).toBe('Usage request failed');
			expect(response.body).not.toContain('secret');
		} finally {
			await app.close();
		}
	});

	it('fetches again within the throttle window when forced', async () => {
		add('claude', 'a');
		const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(json({ error: 'boom' }, 500));
		const app = await withPlugin(authPlugin);
		try {
			await app.inject({ method: 'POST', url: '/auth/claude/usage/refresh' });
			fetchMock.mockResolvedValueOnce(json(claudeUsageBody(25))).mockResolvedValueOnce(json({ organization: {} }));

			const throttled = await app.inject({ method: 'POST', url: '/auth/claude/usage/refresh' });
			expect(throttled.json<AccountListResponse>().accounts[0].usage?.error).toBe('Usage request failed (HTTP 500)');
			expect(fetchMock).toHaveBeenCalledTimes(1);

			const forced = await app.inject({ method: 'POST', url: '/auth/claude/usage/refresh', payload: { force: true } });
			expect(forced.json<AccountListResponse>().accounts[0].usage).toMatchObject({
				error: null,
				windows: [{ id: '5h', usedPercent: 25 }, { id: '7d' }]
			});
			// Failed usage, then usage + profile.
			expect(fetchMock).toHaveBeenCalledTimes(3);
		} finally {
			await app.close();
		}
	});

	it('rejects an invalid refresh payload without fetching', async () => {
		add('claude', 'a');
		const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(() => Promise.resolve(json(claudeUsageBody(10))));
		const app = await withPlugin(authPlugin);

		try {
			const response = await app.inject({ method: 'POST', url: '/auth/claude/usage/refresh', payload: { force: 'yes' } });
			expect(response.statusCode).toBe(400);
			expect(response.json()).toMatchObject({ code: 'invalid_request' });
			expect(fetchMock).not.toHaveBeenCalled();
		} finally {
			await app.close();
		}
	});

	it('skips accounts that need login', async () => {
		const a = add('claude', 'a');
		const b = add('claude', 'b');
		OAuthAccounts.markNeedsLogin(a.id, a.credentialVersion, 'refresh_rejected');
		const seen: string[] = [];
		vi.spyOn(globalThis, 'fetch').mockImplementation((_input, init) => {
			seen.push(headerOf(init, 'authorization'));

			return Promise.resolve(json(claudeUsageBody(10)));
		});

		await UsageFetcher.refresh('claude');

		// Usage + profile.
		expect(seen).toEqual(['Bearer token-b', 'Bearer token-b']);
		expect(AccountUsageStore.get(a.id)).toBeUndefined();
		expect(AccountUsageStore.get(b.id)?.error).toBeNull();
	});

	it('reports an expired Claude login that cannot be refreshed without requesting usage', async () => {
		const a = add('claude', 'a');
		OAuthAccounts.updateCredentials(a.id, a.credentialVersion, {
			accessToken: 'token-a',
			refreshToken: 'refresh-a',
			expiresAt: 0
		});
		const urls: string[] = [];
		vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
			urls.push(urlOf(input));

			return Promise.resolve(json({}, 503));
		});

		await UsageFetcher.refresh('claude', a.id);

		expect(AccountUsageStore.get(a.id)?.error).toBe('No valid login for this account');
		expect(urls).toEqual([config.claude.oauth.tokenUrl]);
	});

	it('reports a ChatGPT account without a workspace without requesting usage', async () => {
		const a = OAuthAccounts.saveLogin(
			'openai',
			{ accessToken: 'token-a', refreshToken: 'refresh-a', expiresAt: Date.now() + 3_600_000 },
			{ providerUserId: 'a', providerAccountId: null },
			[]
		);
		const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(() => Promise.resolve(json({})));

		await UsageFetcher.refresh('openai', a.id);

		expect(AccountUsageStore.get(a.id)?.error).toBe('No valid login for this account');
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it('throttles for exactly 60 seconds', async () => {
		add('claude', 'a');
		const start = Date.now();
		const now = vi.spyOn(Date, 'now').mockReturnValue(start);
		const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(() => Promise.resolve(json(claudeUsageBody(10))));

		await UsageFetcher.refresh('claude');
		now.mockReturnValue(start + 59_999);
		await UsageFetcher.refresh('claude');
		// Usage + profile per refresh.
		expect(fetchMock).toHaveBeenCalledTimes(2);

		now.mockReturnValue(start + 60_000);
		await UsageFetcher.refresh('claude');
		expect(fetchMock).toHaveBeenCalledTimes(4);
	});

	it('shares a fetch in flight even between forced refreshes', async () => {
		const a = add('claude', 'a');
		let respond: (response: Response) => void = () => {};
		const fetchMock = vi.spyOn(globalThis, 'fetch').mockReturnValue(new Promise<Response>((resolve) => (respond = resolve)));

		const first = UsageFetcher.refresh('claude', a.id, true);
		const second = UsageFetcher.refresh('claude', a.id, true);
		await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
		respond(json(claudeUsageBody(10)));
		await Promise.all([first, second]);

		// One shared usage + profile pair.
		expect(fetchMock).toHaveBeenCalledTimes(2);
		expect(AccountUsageStore.get(a.id)?.windows[0]).toMatchObject({ id: '5h', usedPercent: 10 });
	});

	it('records nothing for an account removed while its fetch was in flight', async () => {
		const a = add('claude', 'a');
		let respond: (response: Response) => void = () => {};
		const fetchMock = vi.spyOn(globalThis, 'fetch').mockReturnValue(new Promise<Response>((resolve) => (respond = resolve)));

		const refresh = UsageFetcher.refresh('claude', a.id);
		await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
		OAuthAccounts.remove('claude', a.id);
		respond(json(claudeUsageBody(10)));
		await refresh;

		expect(AccountUsageStore.get(a.id)).toBeUndefined();
	});

	it('captures rate-limit headers from proxied responses', async () => {
		const a = add('claude', 'a');
		vi.spyOn(globalThis, 'fetch').mockResolvedValue(
			new Response(
				JSON.stringify({
					id: 'msg_1',
					type: 'message',
					role: 'assistant',
					model: 'claude-sonnet-4-6',
					content: [{ type: 'text', text: 'hi' }],
					stop_reason: 'end_turn',
					usage: { input_tokens: 1, output_tokens: 2 }
				}),
				{
					status: 200,
					headers: {
						'content-type': 'application/json',
						'anthropic-ratelimit-unified-5h-utilization': '0.33',
						'anthropic-ratelimit-unified-5h-reset': String(SEC() + 1800)
					}
				}
			)
		);
		const proxy = await withPlugin(anthropicPlugin);
		try {
			const response = await proxy.inject({
				method: 'POST',
				url: '/v1/messages',
				headers: { 'x-api-key': 'secret' },
				payload: { model: 'claude-sonnet-4-6', max_tokens: 10, messages: [{ role: 'user', content: 'hi' }] }
			});
			expect(response.statusCode).toBe(200);
		} finally {
			await proxy.close();
		}

		const app = await withPlugin(authPlugin);
		try {
			const list = await app.inject({ method: 'GET', url: '/auth/claude/accounts' });
			const usage = list.json<AccountListResponse>().accounts.find((account) => account.id === a.id)?.usage;
			expect(usage).toMatchObject({ source: 'headers', windows: [{ id: '5h', usedPercent: 33 }] });

			await app.inject({ method: 'DELETE', url: `/auth/claude/accounts/${a.id}` });
			expect(AccountUsageStore.get(a.id)).toBeUndefined();
		} finally {
			await app.close();
		}
	});
});

describe('cooldown lift on upgrade', () => {
	const HOUR = 3_600_000;
	const codexBody = (plan: string, used: number) => ({
		plan_type: plan,
		rate_limit: { primary_window: { used_percent: used, limit_window_seconds: 18000, reset_after_seconds: 600 } }
	});

	it('lifts a ChatGPT cooldown when the plan tier goes up and leaves needsLogin alone', async () => {
		const a = add('openai', 'a');
		OAuthAccounts.setPlanType(a.id, 'plus');
		OAuthAccounts.markCooldown(a.id, Date.now() + 5 * HOUR, 'codex_usage_limit_reached', false);
		vi.spyOn(globalThis, 'fetch').mockResolvedValue(json(codexBody('pro', 100)));
		const app = await withPlugin(authPlugin);
		try {
			const response = await app.inject({ method: 'POST', url: '/auth/openai/usage/refresh', payload: { accountId: a.id } });
			expect(response.json<AccountListResponse>().accounts[0].availability).toBe('available');
			expect(OAuthAccounts.get(a.id)).toMatchObject({ cooldownUntil: null, planType: 'pro', needsLogin: false });
		} finally {
			await app.close();
		}
	});

	it('lifts a usage-limit cooldown when every endpoint window is back under 100%', async () => {
		const a = add('claude', 'a');
		OAuthAccounts.markCooldown(a.id, Date.now() + 5 * HOUR, 'anthropic_usage_limit_5h', false);
		vi.spyOn(globalThis, 'fetch').mockImplementation((input) =>
			Promise.resolve(
				urlOf(input) === config.anthropic.profileUrl
					? json({ organization: { organization_type: 'claude_max', rate_limit_tier: 'default_claude_max_20x' } })
					: json(claudeUsageBody(20))
			)
		);
		const app = await withPlugin(authPlugin);
		try {
			await app.inject({ method: 'POST', url: '/auth/claude/usage/refresh', payload: { accountId: a.id } });
			expect(OAuthAccounts.get(a.id)).toMatchObject({ cooldownUntil: null, planType: 'claude_max_20x' });
		} finally {
			await app.close();
		}
	});

	it('lifts a Gemini model cooldown once a fresh fetch shows quota for that model', async () => {
		const a = OAuthAccounts.saveLogin(
			'gemini',
			{ accessToken: 'token-g', refreshToken: 'refresh-g', expiresAt: Date.now() + HOUR },
			{ providerUserId: 'g', providerAccountId: 'project-g', email: 'g@example.com' },
			[]
		);
		const cooldown = { until: Date.now() + HOUR, reason: 'gemini_quota_exhausted', estimated: false, markedAt: Date.now() - 1000 };
		ModelCooldowns.mark(a.id, 'gemini-4-carbon', cooldown);
		ModelCooldowns.mark(a.id, 'gemini-flash', cooldown);
		vi.spyOn(globalThis, 'fetch').mockResolvedValue(
			json({
				buckets: [
					{ modelId: 'gemini-4-carbon', remainingFraction: 0.5 },
					{ modelId: 'gemini-flash', remainingFraction: 0 }
				]
			})
		);
		const app = await withPlugin(authPlugin);
		try {
			const response = await app.inject({ method: 'POST', url: '/auth/gemini/usage/refresh', payload: { accountId: a.id } });
			expect(response.json<AccountListResponse>().accounts[0].modelCooldowns.map(({ model }) => model)).toEqual(['gemini-flash']);
		} finally {
			await app.close();
		}
	});

	it('keeps a Gemini model cooldown set while the quota request was in flight', async () => {
		const a = OAuthAccounts.saveLogin(
			'gemini',
			{ accessToken: 'token-g', refreshToken: 'refresh-g', expiresAt: Date.now() + HOUR },
			{ providerUserId: 'g', providerAccountId: 'project-g', email: 'g@example.com' },
			[]
		);
		vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
			ModelCooldowns.mark(a.id, 'gemini-4-carbon', {
				until: Date.now() + HOUR,
				reason: 'gemini_quota_exhausted',
				estimated: false,
				markedAt: Date.now()
			});

			return Promise.resolve(json({ buckets: [{ modelId: 'gemini-4-carbon', remainingFraction: 0.5 }] }));
		});

		await UsageFetcher.refresh('gemini', a.id, true);

		expect(AccountUsageStore.get(a.id)?.windows).toMatchObject([{ id: 'gemini-4-carbon', usedPercent: 50 }]);
		expect(ModelCooldowns.get(a.id, 'gemini-4-carbon')).toBeDefined();
	});

	it('keeps the cooldown while a window is still exhausted on the same plan', async () => {
		const a = add('openai', 'a');
		OAuthAccounts.setPlanType(a.id, 'plus');
		const until = Date.now() + 5 * HOUR;
		OAuthAccounts.markCooldown(a.id, until, 'codex_usage_limit_reached', false);
		vi.spyOn(globalThis, 'fetch').mockResolvedValue(json(codexBody('plus', 100)));
		const app = await withPlugin(authPlugin);
		try {
			await app.inject({ method: 'POST', url: '/auth/openai/usage/refresh', payload: { accountId: a.id } });
			expect(OAuthAccounts.get(a.id)?.cooldownUntil).toBe(until);
		} finally {
			await app.close();
		}
	});

	it('keeps a cooldown that started while the usage request was in flight', async () => {
		const a = add('openai', 'a');
		OAuthAccounts.setPlanType(a.id, 'plus');
		const until = Date.now() + 5 * HOUR;
		vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
			OAuthAccounts.markCooldown(a.id, until, 'codex_usage_limit_reached', false);

			return Promise.resolve(json(codexBody('pro', 20)));
		});

		await UsageFetcher.refresh('openai', a.id, true);
		expect(OAuthAccounts.get(a.id)).toMatchObject({ cooldownUntil: until, planType: 'plus' });

		vi.spyOn(globalThis, 'fetch').mockResolvedValue(json(codexBody('pro', 20)));
		await UsageFetcher.refresh('openai', a.id, true);
		expect(OAuthAccounts.get(a.id)).toMatchObject({ cooldownUntil: null, planType: 'pro' });
	});

	it('keeps a longer cooldown when a shorter limit is hit while the usage request is in flight', async () => {
		const a = add('openai', 'a');
		const start = Date.now();
		const until = start + 5 * HOUR;
		OAuthAccounts.markCooldown(a.id, until, 'codex_usage_limit_reached', false);
		vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
			vi.spyOn(Date, 'now').mockReturnValue(start + 1_000);
			OAuthAccounts.markCooldown(a.id, start + HOUR, 'codex_usage_limit_reached', false);

			return Promise.resolve(json(codexBody('plus', 20)));
		});

		await UsageFetcher.refresh('openai', a.id, true);

		expect(OAuthAccounts.get(a.id)?.cooldownUntil).toBe(until);
	});

	it('lifts a cooldown when the usage request succeeds only after a token refresh', async () => {
		const a = add('openai', 'a');
		const start = Date.now();
		OAuthAccounts.markCooldown(a.id, start + 5 * HOUR, 'codex_usage_limit_reached', false);
		vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
			if (urlOf(input) === config.openai.oauth.tokenUrl) {
				vi.spyOn(Date, 'now').mockReturnValue(start + 1_000);

				return Promise.resolve(json({ access_token: 'token-a2', refresh_token: 'refresh-a2', expires_in: 3600 }));
			}
			if (headerOf(init, 'authorization') === 'Bearer token-a') return Promise.resolve(json({ error: 'expired' }, 401));

			return Promise.resolve(json(codexBody('plus', 20)));
		});

		await UsageFetcher.refresh('openai', a.id, true);

		expect(OAuthAccounts.get(a.id)).toMatchObject({ cooldownUntil: null, credentialVersion: a.credentialVersion + 1 });
	});

	it('fetches usage once after an account enters cooldown and lifts it when the limit is gone', async () => {
		const a = add('openai', 'a');
		OAuthAccounts.markCooldown(a.id, Date.now() + 5 * HOUR, 'codex_usage_limit_reached', false);
		const upstream = vi.spyOn(globalThis, 'fetch').mockImplementation(() => Promise.resolve(json(codexBody('plus', 20))));

		UsageFetcher.refreshAfterCooldown('openai', a.id);
		UsageFetcher.refreshAfterCooldown('openai', a.id);

		await vi.waitFor(() => expect(OAuthAccounts.get(a.id)?.cooldownUntil).toBeNull());
		expect(upstream).toHaveBeenCalledTimes(1);
	});

	it('does not clear the cooldown for a stale credential version', () => {
		const a = add('claude', 'a');
		OAuthAccounts.markCooldown(a.id, Date.now() + HOUR, 'anthropic_usage_limit', false);
		expect(OAuthAccounts.clearCooldown(a.id, a.credentialVersion - 1)).toBe(false);
		expect(OAuthAccounts.get(a.id)?.cooldownUntil).not.toBeNull();
		expect(OAuthAccounts.clearCooldown(a.id, a.credentialVersion)).toBe(true);
		expect(OAuthAccounts.get(a.id)?.cooldownUntil).toBeNull();
	});

	it('clears a cooldown manually and returns the account list', async () => {
		const a = add('claude', 'a');
		OAuthAccounts.markCooldown(a.id, Date.now() + HOUR, 'anthropic_rate_limited', false);
		const app = await withPlugin(authPlugin);
		try {
			const response = await app.inject({ method: 'POST', url: `/auth/claude/accounts/${a.id}/clear-cooldown` });
			expect(response.statusCode).toBe(200);
			expect(response.body).not.toMatch(/token-/);
			expect(response.json<AccountListResponse>().accounts[0]).toMatchObject({ availability: 'available', cooldownUntil: null });
			const crossProvider = await app.inject({ method: 'POST', url: `/auth/openai/accounts/${a.id}/clear-cooldown` });
			expect(crossProvider.statusCode).toBe(404);
		} finally {
			await app.close();
		}
	});
});
