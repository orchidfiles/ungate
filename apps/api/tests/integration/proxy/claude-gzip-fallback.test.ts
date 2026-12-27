import { afterEach, describe, expect, it, vi } from 'vitest';

import { OAuthAccounts } from 'src/database/oauth-accounts';
import { proxyRequest } from 'src/proxy/anthropic-client';

const text = 'long chat '.repeat(1000);
const body = { model: 'claude-sonnet', messages: [{ role: 'user', content: text }], max_tokens: 10 } as never;

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

/** A separate file, because a rejection pauses compression for later requests of the process. */
describe('Claude gzip fallback', () => {
	it('stops compressing for later requests after a compressed one is rejected', async () => {
		OAuthAccounts.saveLogin(
			'claude',
			{ accessToken: 'token-a', refreshToken: 'refresh-a', expiresAt: Date.now() + 3_600_000 },
			{ providerUserId: 'a', providerAccountId: null, email: 'a@example.com' },
			OAuthAccounts.list('claude')
		);
		const encodings: (string | undefined)[] = [];
		const bodies: unknown[] = [];
		vi.stubGlobal(
			'fetch',
			vi.fn((_url: string, init: RequestInit) => {
				const encoding = (init.headers as Record<string, string>)['Content-Encoding'];
				encodings.push(encoding);
				bodies.push(init.body);

				if (encoding === 'gzip') {
					return Promise.resolve(new Response('unsupported', { status: 415 }));
				}

				return Promise.resolve(new Response('{"usage":{"input_tokens":1}}', { status: 200 }));
			})
		);

		const first = await proxyRequest('/v1/messages', body);
		const second = await proxyRequest('/v1/messages', body);

		expect([first.response.status, second.response.status]).toEqual([200, 200]);
		expect(encodings).toEqual(['gzip', undefined, undefined]);
		expect(bodies.slice(1)).toEqual([expect.stringContaining(text), expect.stringContaining(text)]);
	});
});
