import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CursorProxyApp } from 'src/cursor-proxy-app';
import { UngateEndpoint } from 'src/ungate-endpoint';

vi.mock('src/certificate-authority', () => ({
	CertificateAuthority: class {
		getServerCertificate = vi.fn();
	}
}));

vi.mock('src/intercepting-proxy', () => ({
	InterceptingProxy: class {
		listen = vi.fn(() => Promise.resolve());
	}
}));

describe('CursorProxyApp', () => {
	const checkIntervalMs = 2000;

	beforeEach(() => {
		vi.useFakeTimers();
		vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it('exits only after ten checks in a row without an open window', async () => {
		const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
		const hasLiveClients = vi.spyOn(UngateEndpoint.prototype, 'hasLiveClients').mockReturnValue(false);
		await new CursorProxyApp('/unused').start();

		vi.advanceTimersByTime(9 * checkIntervalMs);
		hasLiveClients.mockReturnValueOnce(true);
		vi.advanceTimersByTime(10 * checkIntervalMs);
		expect(exit).not.toHaveBeenCalled();

		vi.advanceTimersByTime(checkIntervalMs);
		expect(exit).toHaveBeenCalledExactlyOnceWith(0);
	});
});
