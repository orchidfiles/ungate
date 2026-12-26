import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { TunnelDns } from 'src/tunnel-dns';

describe('TunnelDns', () => {
	const url = 'https://new-name.trycloudflare.com';
	const fetchMock = vi.fn<typeof fetch>();
	const missing = () => Promise.resolve(Response.json({ Status: 3 }));
	const found = () => Promise.resolve(Response.json({ Status: 0, Answer: [{ data: '104.16.230.132' }] }));
	let dns: TunnelDns;

	beforeEach(() => {
		vi.useFakeTimers();
		vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
		vi.stubGlobal('fetch', fetchMock);
		fetchMock.mockReset();
		dns = new TunnelDns();
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it('waits until both resolvers know the hostname and then remembers it', async () => {
		let isGoogleReady = false;
		fetchMock.mockImplementation((input) => {
			if ((input as string).startsWith('https://dns.google/') && !isGoogleReady) {
				return missing();
			}

			return found();
		});
		const onReady = vi.fn();
		const waiting = dns.waitForRecord(url).then(onReady);

		await vi.advanceTimersByTimeAsync(10_000);
		expect(onReady).not.toHaveBeenCalled();

		isGoogleReady = true;
		await vi.advanceTimersByTimeAsync(2000);
		await waiting;
		expect(onReady).toHaveBeenCalledOnce();

		fetchMock.mockClear();
		await dns.waitForRecord(url);
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it('shares one wait between simultaneous requests', async () => {
		fetchMock.mockImplementation(found);
		await Promise.all([dns.waitForRecord(url), dns.waitForRecord(url)]);

		expect(fetchMock).toHaveBeenCalledTimes(2);
	});

	it('does not block requests when the resolvers cannot be reached', async () => {
		fetchMock.mockRejectedValue(new Error('blocked'));

		await expect(dns.waitForRecord(url)).resolves.toBeUndefined();
	});

	it('fails when the record does not appear in time', async () => {
		fetchMock.mockImplementation(missing);
		const onError = vi.fn<(error: Error) => void>();
		const waiting = dns.waitForRecord(url).catch(onError);
		await vi.advanceTimersByTimeAsync(185_000);
		await waiting;

		expect(onError.mock.calls[0]?.[0].message).toContain('the new Ungate tunnel address is not in DNS yet');
	});

	it('does not check addresses other than quick tunnels', async () => {
		await dns.waitForRecord('https://my-domain.ngrok-free.app');

		expect(fetchMock).not.toHaveBeenCalled();
	});
});
