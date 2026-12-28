import { createServer, type AddressInfo } from 'node:net';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { startServer } from 'src/server';

const SIGNALS = ['SIGTERM', 'SIGINT', 'SIGHUP'] as const;

type Handler = (signal: NodeJS.Signals) => void;

function handlersOf(signal: NodeJS.Signals): Handler[] {
	return process.listeners(signal) as Handler[];
}

function freePort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const probe = createServer();
		probe.once('error', reject);
		probe.listen(0, '127.0.0.1', () => {
			const { port } = probe.address() as AddressInfo;
			probe.close(() => resolve(port));
		});
	});
}

describe('startServer shutdown', () => {
	afterEach(() => {
		vi.unstubAllEnvs();
		vi.restoreAllMocks();
	});

	it('serves until SIGTERM, then closes the port and re-raises the signal', async () => {
		const port = await freePort();
		vi.stubEnv('PORT', String(port));
		vi.stubEnv('UNGATE_HOST', '127.0.0.1');
		const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
		const before = new Map(SIGNALS.map((signal) => [signal, handlersOf(signal)]));

		await startServer();

		// The handlers are called directly: `process.emit` would also run the ones of the test runner.
		const added = SIGNALS.map((signal) => handlersOf(signal).filter((handler) => !before.get(signal)?.includes(handler)));
		expect(added.map((handlers) => handlers.length)).toEqual([1, 1, 1]);
		const health = await fetch(`http://127.0.0.1:${port}/health`);
		const healthBody: unknown = await health.json();
		expect(healthBody).toEqual({ status: 'ok' });

		added[0][0]('SIGTERM');
		await vi.waitFor(() => expect(kill).toHaveBeenCalled(), 5_000);

		expect(kill.mock.calls).toEqual([[process.pid, 'SIGTERM']]);
		await expect(fetch(`http://127.0.0.1:${port}/health`)).rejects.toThrow();
		expect(SIGNALS.map((signal) => handlersOf(signal).length)).toEqual(SIGNALS.map((signal) => before.get(signal)?.length));
	});
});
