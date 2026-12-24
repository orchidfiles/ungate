import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fetchMock = vi.fn();

beforeEach(() => {
	vi.stubGlobal('window', Object.assign(new EventTarget(), { __PORT__: 4321 }));
	vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
	vi.unstubAllGlobals();
});

describe('Api.accountUsageRefresh', () => {
	it('posts the account and the force flag to the provider usage route', async () => {
		const list = { accounts: [], policy: { revision: 1 } };
		fetchMock.mockResolvedValue(new Response(JSON.stringify(list), { status: 200 }));
		const { Api } = await import('../../src/shared/api');

		await expect(Api.accountUsageRefresh('claude', { accountId: 'a', force: true })).resolves.toEqual(list);

		expect(fetchMock).toHaveBeenCalledTimes(1);
		const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
		expect(new URL(url)).toMatchObject({ port: '4321', pathname: '/auth/claude/usage/refresh' });
		expect(init.method).toBe('POST');
		expect(JSON.parse(init.body as string)).toEqual({ accountId: 'a', force: true });
	});
});
