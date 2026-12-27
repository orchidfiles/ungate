import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { OAuthAccounts, type OAuthAccountRow } from 'src/database/oauth-accounts';
import { Requests } from 'src/database/requests';
import { RequestHeuristics } from 'src/metrics/request-heuristics';
import anthropicPlugin from 'src/routes/anthropic';
import { UsageFetcher } from 'src/usage/usage-fetcher';
import { AccountUsageStore } from 'src/usage/usage-store';

import { withPlugin } from '../test-harness';

interface UpstreamCall {
	url: string;
	headers: Headers;
	body: string;
}

const CLIENT_KEY = 'client-secret';

const CLI_HEADERS = {
	'user-agent': 'claude-cli/2.1.322 (external, cli)',
	'x-claude-code-session-id': 'session-1',
	'x-stainless-lang': 'js',
	'x-app': 'cli',
	'anthropic-version': '2023-06-01',
	'anthropic-beta': 'claude-code-20250219,context-1m-2025-08-07'
};

/** Everything the translated path would rewrite: MCP and server tools, cache ttl, no identity prompt. */
const CLI_BODY = {
	model: 'claude-opus-5-5',
	max_tokens: 100,
	system: [{ type: 'text', text: 'CLI prompt', cache_control: { type: 'ephemeral', ttl: '1h' } }],
	messages: [{ role: 'user', content: [{ type: 'text', text: 'hi', cache_control: { type: 'ephemeral', ttl: '1h' } }] }],
	tools: [
		{ name: 'mcp__github__search', description: 'Search', input_schema: { type: 'object' } },
		{ type: 'web_search_20250305', name: 'web_search', max_uses: 5 }
	]
};

function addAccount(user: string): OAuthAccountRow {
	return OAuthAccounts.saveLogin(
		'claude',
		{ accessToken: `token-${user}`, refreshToken: `refresh-${user}`, expiresAt: Date.now() + 3_600_000 },
		{ providerUserId: user, providerAccountId: null, email: `${user}@example.com` },
		OAuthAccounts.list('claude')
	);
}

function anthropicError(status: number, type: string, message: string, headers: Record<string, string> = {}): Response {
	return new Response(JSON.stringify({ type: 'error', error: { type, message } }), {
		status,
		headers: { 'content-type': 'application/json', ...headers }
	});
}

function answered(): Response {
	return new Response(JSON.stringify({ type: 'message', content: [], usage: { input_tokens: 1, output_tokens: 1 } }), {
		status: 200,
		headers: { 'content-type': 'application/json' }
	});
}

/** Stubs only the network. Model calls get `responses` in order; a token refresh returns `refreshed`. */
function stubUpstream(responses: Response[]): UpstreamCall[] {
	const calls: UpstreamCall[] = [];
	vi.stubGlobal(
		'fetch',
		vi.fn((url: string, init?: RequestInit) => {
			if (url.includes('/oauth/token')) {
				const tokens = { access_token: 'refreshed', refresh_token: 'refresh-new', expires_in: 3600 };

				return Promise.resolve(new Response(JSON.stringify(tokens), { status: 200 }));
			}

			calls.push({ url, headers: new Headers(init?.headers), body: typeof init?.body === 'string' ? init.body : '' });

			return Promise.resolve(responses[calls.length - 1]);
		})
	);

	return calls;
}

async function send(url = '/v1/messages', headers: Record<string, string> = CLI_HEADERS, payload: object = CLI_BODY) {
	const app = await withPlugin(anthropicPlugin, { apiKey: CLIENT_KEY });

	try {
		return await app.inject({ method: 'POST', url, headers: { 'x-api-key': CLIENT_KEY, ...headers }, payload });
	} finally {
		await app.close();
	}
}

beforeEach(() => {
	vi.spyOn(UsageFetcher, 'refreshAfterCooldown').mockImplementation(() => undefined);
});

afterEach(() => {
	AccountUsageStore.clear();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe('Claude Code passthrough', () => {
	it.each(['/v1/messages', '/v1/messages/count_tokens'])('%s forwards the CLI body and headers unchanged', async (url) => {
		addAccount('a');
		const calls = stubUpstream([answered()]);

		const response = await send(url);

		expect(response.statusCode).toBe(200);
		expect(calls).toHaveLength(1);
		expect(calls[0].url).toBe(`https://api.anthropic.com${url}?beta=true`);
		expect(JSON.parse(calls[0].body)).toEqual(CLI_BODY);
		expect(Object.fromEntries(calls[0].headers)).toEqual({
			...CLI_HEADERS,
			'anthropic-beta': 'claude-code-20250219,context-1m-2025-08-07,oauth-2025-04-20',
			accept: 'application/json',
			'content-type': 'application/json',
			authorization: 'Bearer token-a'
		});
	});

	it('never sends the client key upstream when it arrives as a bearer token', async () => {
		addAccount('a');
		const calls = stubUpstream([answered()]);

		await send('/v1/messages', { ...CLI_HEADERS, authorization: `Bearer ${CLIENT_KEY}` });

		expect(calls[0].headers.get('authorization')).toBe('Bearer token-a');
		expect(JSON.stringify([...calls[0].headers])).not.toContain(CLIENT_KEY);
	});

	it('does not repeat the OAuth beta the CLI already sent', async () => {
		addAccount('a');
		const calls = stubUpstream([answered()]);

		await send('/v1/messages', { ...CLI_HEADERS, 'anthropic-beta': 'oauth-2025-04-20, claude-code-20250219' });

		expect(calls[0].headers.get('anthropic-beta')).toBe('oauth-2025-04-20,claude-code-20250219');
	});

	it('forwards the API version the CLI asked for', async () => {
		addAccount('a');
		const calls = stubUpstream([answered()]);

		await send('/v1/messages', { ...CLI_HEADERS, 'anthropic-version': '2099-01-01' });

		expect(calls[0].headers.get('anthropic-version')).toBe('2099-01-01');
	});

	it('fills in the API version and the OAuth beta when the CLI sends neither', async () => {
		addAccount('a');
		const calls = stubUpstream([answered()]);

		await send('/v1/messages', { 'user-agent': CLI_HEADERS['user-agent'] });

		expect(calls[0].headers.get('anthropic-version')).toBe('2023-06-01');
		expect(calls[0].headers.get('anthropic-beta')).toBe('oauth-2025-04-20');
	});

	it('rotates to the next account with the same body and that account token', async () => {
		addAccount('a');
		const next = addAccount('b');
		const limited = anthropicError(429, 'rate_limit_error', 'Usage limit reached', {
			'anthropic-ratelimit-unified-status': 'rejected',
			'anthropic-ratelimit-unified-reset': String(Math.floor(Date.now() / 1000) + 3600)
		});
		const calls = stubUpstream([limited, answered()]);

		const response = await send();

		expect(response.statusCode).toBe(200);
		expect(calls.map((call) => call.headers.get('authorization'))).toEqual(['Bearer token-a', 'Bearer token-b']);
		expect(calls.map((call) => JSON.parse(call.body) as unknown)).toEqual([CLI_BODY, CLI_BODY]);
		expect(OAuthAccounts.policy('claude').activeAccountId).toBe(next.id);
	});

	it('retries a 401 with the refreshed token and the CLI headers', async () => {
		addAccount('a');
		const calls = stubUpstream([anthropicError(401, 'authentication_error', 'expired'), answered()]);

		const response = await send();

		expect(response.statusCode).toBe(200);
		expect(calls.map((call) => call.headers.get('authorization'))).toEqual(['Bearer token-a', 'Bearer refreshed']);
		expect(calls[1].headers.get('user-agent')).toBe(CLI_HEADERS['user-agent']);
	});

	it('keeps the upstream 400 when a server tool has no description', async () => {
		addAccount('a');
		const message = 'tools.1: invalid argument';
		stubUpstream([anthropicError(400, 'invalid_request_error', message)]);

		const response = await send();

		expect(response.statusCode).toBe(400);
		expect(response.json()).toEqual({ type: 'error', error: { type: 'invalid_request_error', message } });
	});

	it('drops the length of the compressed body, which fetch has already decoded', async () => {
		addAccount('a');
		const upstream = answered();
		upstream.headers.set('content-encoding', 'gzip');
		upstream.headers.set('content-length', '5');
		stubUpstream([upstream]);

		const response = await send('/v1/messages/count_tokens');

		expect(response.headers['content-encoding']).toBeUndefined();
		expect(response.headers['content-length']).not.toBe('5');
		expect(response.json()).toMatchObject({ type: 'message' });
	});

	it('keeps the upstream error for a body without messages', async () => {
		addAccount('a');
		const record = vi.spyOn(Requests, 'record');
		const message = 'messages: Field required';
		stubUpstream([anthropicError(400, 'invalid_request_error', message)]);

		const response = await send('/v1/messages', CLI_HEADERS, { model: 'claude-opus-5-5', max_tokens: 100 });

		expect(response.statusCode).toBe(400);
		expect(response.json()).toEqual({ type: 'error', error: { type: 'invalid_request_error', message } });
		expect(record).toHaveBeenCalledTimes(1);
		expect(record.mock.calls[0][0]).toMatchObject({ turnIndex: 0, messageCount: 0 });
	});

	it('records no session when the CLI sends no session id', async () => {
		addAccount('a');
		const record = vi.spyOn(Requests, 'record');
		stubUpstream([answered()]);

		const response = await send('/v1/messages', { 'user-agent': CLI_HEADERS['user-agent'] });

		expect(response.statusCode).toBe(200);
		expect(record).toHaveBeenCalledTimes(1);
		expect(record.mock.calls[0][0].sessionKey).toBeNull();
	});

	it('records the CLI session and the turn within it', async () => {
		addAccount('a');
		const record = vi.spyOn(Requests, 'record');
		stubUpstream([answered()]);
		const messages = [
			{ role: 'user', content: 'hi' },
			{ role: 'assistant', content: 'hello' },
			{ role: 'user', content: 'next' }
		];

		await send('/v1/messages', CLI_HEADERS, { ...CLI_BODY, messages });

		expect(record).toHaveBeenCalledTimes(1);
		expect(record.mock.calls[0][0]).toMatchObject({
			sessionKey: RequestHeuristics.sessionKey('session-1'),
			turnIndex: 1,
			messageCount: 3
		});
	});
});
