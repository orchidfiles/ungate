import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { UngateEndpoint } from 'src/ungate-endpoint';

describe('UngateEndpoint', () => {
	const fetchMock = vi.fn<typeof fetch>();
	const api = { status: 'running', port: 47821 };
	const tunnel = { status: 'running', url: 'https://tunnel.example' };
	let directory = '';
	let endpoint: UngateEndpoint;

	const writeState = (state: unknown): void => {
		writeFileSync(join(directory, 'runtime-state.json'), JSON.stringify(state));
	};

	beforeEach(() => {
		directory = mkdtempSync(join(tmpdir(), 'ungate-endpoint-test-'));
		endpoint = new UngateEndpoint(directory);
		fetchMock.mockReset();
		fetchMock.mockImplementation(() => Promise.resolve(Response.json({ apiKey: 'secret' })));
		vi.stubGlobal('fetch', fetchMock);
	});

	afterEach(() => {
		vi.unstubAllGlobals();
		rmSync(directory, { recursive: true, force: true });
	});

	describe('getCredentials', () => {
		it('returns the key from the local API and the tunnel address', async () => {
			writeState({ api, tunnel });
			const credentials = await endpoint.getCredentials();

			expect(credentials).toEqual({ apiKey: 'secret', baseUrl: 'https://tunnel.example/v1' });
			expect(fetchMock.mock.calls[0][0]).toBe('http://127.0.0.1:47821/settings');
		});

		it('checks DNS before handing out a quick tunnel address', async () => {
			writeState({ api, tunnel: { status: 'running', url: 'https://new-name.trycloudflare.com' } });
			fetchMock.mockImplementation(() => Promise.resolve(Response.json({ apiKey: 'secret', Answer: [{}] })));
			const credentials = await endpoint.getCredentials();
			const urls = fetchMock.mock.calls.map(([input]) => input as string);

			expect(credentials.baseUrl).toBe('https://new-name.trycloudflare.com/v1');
			expect(urls.filter((url) => url.includes('name=new-name.trycloudflare.com'))).toHaveLength(2);
		});

		it.each([null, ''])('sends a placeholder when the key is %j', async (apiKey) => {
			writeState({ api, tunnel });
			fetchMock.mockResolvedValue(Response.json({ apiKey }));
			const credentials = await endpoint.getCredentials();

			expect(credentials).toEqual({ apiKey: 'ungate', baseUrl: 'https://tunnel.example/v1' });
		});

		it.each([
			{ state: { api: { status: 'stopped', port: 47821 }, tunnel }, error: 'the Ungate API is not running' },
			{ state: { api: { status: 'running', port: null }, tunnel }, error: 'the Ungate API is not running' },
			{ state: { api, tunnel: { status: 'error', url: 'https://old.example' } }, error: 'the Ungate tunnel is not running' },
			{ state: { api, tunnel: { status: 'running', url: null } }, error: 'the Ungate tunnel is not running' }
		])('fails when Ungate is not ready: $state', async ({ state, error }) => {
			writeState(state);

			await expect(endpoint.getCredentials()).rejects.toThrow(error);
			expect(fetchMock).not.toHaveBeenCalled();
		});

		it('fails when the API rejects the settings request', async () => {
			writeState({ api, tunnel });
			fetchMock.mockResolvedValue(Response.json({ error: 'forbidden' }, { status: 403 }));

			await expect(endpoint.getCredentials()).rejects.toThrow('the Ungate API returned 403 for its settings');
		});
	});

	describe('hasClaudeAccount', () => {
		it.each([
			{ accounts: [], expected: false },
			{ accounts: [{ availability: 'available' }], expected: true },
			{ accounts: [{ availability: 'cooling_down' }], expected: true },
			{ accounts: [{ availability: 'needs_login' }], expected: true }
		])('is $expected for $accounts, even without a tunnel', async ({ accounts, expected }) => {
			writeState({ api, tunnel: { status: 'stopped', url: null } });
			fetchMock.mockResolvedValue(Response.json({ accounts }));

			await expect(endpoint.hasClaudeAccount()).resolves.toBe(expected);
			expect(fetchMock.mock.calls[0][0]).toBe('http://127.0.0.1:47821/auth/claude/accounts');
		});

		it.each([
			{ status: 'stopped', port: 47821 },
			{ status: 'running', port: null }
		])('fails without a request when the API is not ready: %o', async (notReadyApi) => {
			writeState({ api: notReadyApi, tunnel });

			await expect(endpoint.hasClaudeAccount()).rejects.toThrow('the Ungate API is not running');
			expect(fetchMock).not.toHaveBeenCalled();
		});

		it('stops waiting for an API that does not answer', async () => {
			writeState({ api, tunnel });
			const deadline = new AbortController();
			const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
			fetchMock.mockImplementation(
				(_input, init) =>
					new Promise((_resolve, reject) => {
						init?.signal?.addEventListener('abort', () => reject(init.signal?.reason as Error));
					})
			);

			try {
				const result = endpoint.hasClaudeAccount();
				deadline.abort(new Error('timed out'));

				await expect(result).rejects.toThrow('timed out');
				expect(timeout).toHaveBeenCalledWith(3000);
			} finally {
				timeout.mockRestore();
			}
		});

		it('fails when the API rejects the accounts request', async () => {
			writeState({ api, tunnel });
			fetchMock.mockResolvedValue(Response.json({ error: 'forbidden' }, { status: 403 }));
			await expect(endpoint.hasClaudeAccount()).rejects.toThrow('the Ungate API returned 403 for its Claude accounts');
		});
	});

	describe('hasLiveClients', () => {
		it('is true while at least one window is fresh', () => {
			writeState({ clients: { old: { lastSeenAt: Date.now() - 60_000 }, fresh: { lastSeenAt: Date.now() } } });

			expect(endpoint.hasLiveClients()).toBe(true);
		});

		it('is false for stale windows and without windows', () => {
			writeState({ clients: { old: { lastSeenAt: Date.now() - 6000 } } });
			expect(endpoint.hasLiveClients()).toBe(false);

			writeState({});
			expect(endpoint.hasLiveClients()).toBe(false);
		});

		it('is true when the state file cannot be read', () => {
			writeFileSync(join(directory, 'runtime-state.json'), '{"clients":');

			expect(endpoint.hasLiveClients()).toBe(true);
		});
	});
});
