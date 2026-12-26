import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CursorProxyManager, type CursorProxyManagerDeps } from 'src/cursor-proxy-manager';
import { CloudflaredProcess } from 'src/runtime-state/cloudflared-process';
import { config } from 'src/runtime-state/config';

import { TestHelper } from './helpers/test-helper';

import type { LogEntry, RuntimeState } from '@ungate/shared/frontend';

const store = vi.hoisted(() => ({ state: null as unknown }));

vi.mock('src/runtime-state', () => ({
	RuntimeStateStore: {
		read: () => store.state,
		mutate: (mutator: (state: unknown) => unknown) => {
			store.state = mutator(store.state);

			return Promise.resolve(store.state);
		}
	}
}));

const serverScript = `
const server = require('node:net').createServer((socket) => socket.end());
server.listen(Number(process.env.TEST_PROXY_PORT), '127.0.0.1', () => {
	console.log(JSON.stringify({ level: 'warn', message: 'hello from proxy' }));
	console.log('plain text');
});
`;

/** Opens the port, stays up long enough to be noticed and crashes. */
const crashingScript = `${serverScript}
setTimeout(() => process.exit(1), 300);
`;

describe('CursorProxyManager', () => {
	const originalStableAfterMs = config.cursorProxy.stableAfterMs;
	const originalPort = config.cursorProxy.port;
	const originalLogPath = config.paths.cursorProxyLogPath;
	const originalDelays = config.cursorProxy.restartDelaysMs;
	const managers: CursorProxyManager[] = [];
	let directory = '';
	let logs: LogEntry[] = [];
	let deps: CursorProxyManagerDeps;
	const applySetting = vi.fn(() => Promise.resolve(null));
	const removeSetting = vi.fn(() => Promise.resolve());
	const onGaveUp = vi.fn();

	const getState = (): RuntimeState => store.state as RuntimeState;

	const countStarts = (): number => logs.filter(({ message }) => message.startsWith('Cursor proxy started')).length;

	const createManager = (): CursorProxyManager => {
		const manager = new CursorProxyManager(deps);
		managers.push(manager);

		return manager;
	};

	const reconcileUntil = async (manager: CursorProxyManager, status: string): Promise<void> => {
		await vi.waitFor(
			async () => {
				await manager.reconcile(getState(), true);
				expect(getState().cursorProxy.status).toBe(status);
			},
			{ timeout: 5000, interval: 50 }
		);
	};

	beforeEach(async () => {
		directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-proxy-test-'));
		fs.writeFileSync(path.join(directory, 'main.cjs'), serverScript);
		config.paths.cursorProxyLogPath = path.join(directory, 'proxy.log');
		config.cursorProxy.port = await new Promise<number>((resolve) => {
			const server = net.createServer().listen(0, '127.0.0.1', () => {
				const { port } = server.address() as net.AddressInfo;
				server.close(() => resolve(port));
			});
		});
		config.cursorProxy.restartDelaysMs = [0, 0, 0];
		vi.stubEnv('TEST_PROXY_PORT', String(config.cursorProxy.port));
		logs = [];
		store.state = TestHelper.createRuntimeState(['window-a']);
		getState().cursorProxy.enabled = true;
		deps = {
			getScriptPath: () => path.join(directory, 'main.cjs'),
			getRuntime: () => process.execPath,
			applySetting,
			removeSetting,
			onLog: (entry) => logs.push(entry),
			onGaveUp
		};
		vi.clearAllMocks();
	});

	afterEach(() => {
		for (const manager of managers.splice(0)) {
			manager.dispose();
		}

		const { pid } = getState().cursorProxy;

		if (pid !== null) {
			CloudflaredProcess.terminate(pid);
		}

		vi.unstubAllEnvs();
		config.cursorProxy.stableAfterMs = originalStableAfterMs;
		config.cursorProxy.port = originalPort;
		config.cursorProxy.restartDelaysMs = originalDelays;
		config.paths.cursorProxyLogPath = originalLogPath;
		fs.rmSync(directory, { recursive: true, force: true });
	});

	it('starts the proxy, publishes its log and applies the setting once the port is open', async () => {
		await reconcileUntil(createManager(), 'running');

		expect(getState().cursorProxy).toEqual({
			enabled: true,
			status: 'running',
			pid: expect.any(Number) as number,
			lastError: null
		});
		expect(applySetting).toHaveBeenCalled();
		await vi.waitFor(() => {
			expect(logs.map(({ level, message }) => ({ level, message }))).toEqual(
				expect.arrayContaining([
					{ level: 'warn', message: 'hello from proxy' },
					{ level: 'warn', message: 'plain text' }
				])
			);
		});
	});

	it('does nothing while disabled or in another window', async () => {
		const manager = createManager();

		await manager.reconcile(getState(), false);
		getState().cursorProxy.enabled = false;
		await manager.reconcile(getState(), true);

		expect(getState().cursorProxy).toEqual({ enabled: false, status: 'stopped', pid: null, lastError: null });
		expect(removeSetting).not.toHaveBeenCalled();
	});

	it('adopts the running proxy from another window', async () => {
		const first = createManager();
		await reconcileUntil(first, 'running');
		const { pid } = getState().cursorProxy;
		first.dispose();

		await createManager().reconcile(getState(), true);

		expect(getState().cursorProxy.pid).toBe(pid);
	});

	it('removes the setting before it stops the proxy', async () => {
		const manager = createManager();
		await reconcileUntil(manager, 'running');
		const pid = getState().cursorProxy.pid ?? 0;
		let wasAlive = false;
		deps.removeSetting = () => {
			wasAlive = CloudflaredProcess.isAlive(pid);

			return Promise.resolve();
		};

		await manager.setEnabledByUser(false);
		await manager.reconcile(getState(), true);

		expect(wasAlive).toBe(true);
		expect(getState().cursorProxy).toEqual({ enabled: false, status: 'stopped', pid: null, lastError: null });
	});

	it('restarts a crashed proxy', async () => {
		const manager = createManager();
		await reconcileUntil(manager, 'running');
		const pid = getState().cursorProxy.pid ?? 0;
		process.kill(pid, 'SIGKILL');
		await vi.waitFor(() => expect(CloudflaredProcess.isAlive(pid)).toBe(false));

		await manager.reconcile(getState(), true);
		await reconcileUntil(manager, 'running');

		expect(getState().cursorProxy.pid).not.toBe(pid);
	});

	it('asks the user after repeated crashes and leaves the setting alone', async () => {
		fs.writeFileSync(path.join(directory, 'main.cjs'), 'process.exit(1)');

		await vi.waitFor(
			async () => {
				const manager = managers[0] ?? createManager();
				await manager.reconcile(getState(), true);
				expect(onGaveUp).toHaveBeenCalled();
			},
			{ timeout: 8000, interval: 50 }
		);
		await managers[0].reconcile(getState(), true);

		expect(onGaveUp).toHaveBeenCalledTimes(1);
		expect(getState().cursorProxy).toMatchObject({ enabled: true, status: 'error', pid: null });
		expect(removeSetting).not.toHaveBeenCalled();
	}, 10_000);

	it('asks the user when the proxy keeps crashing after it opened the port', async () => {
		fs.writeFileSync(path.join(directory, 'main.cjs'), crashingScript);
		const manager = createManager();

		await vi.waitFor(
			async () => {
				await manager.reconcile(getState(), true);
				expect(onGaveUp).toHaveBeenCalled();
			},
			{ timeout: 8000, interval: 50 }
		);

		expect(applySetting).toHaveBeenCalled();
		expect(onGaveUp).toHaveBeenCalledTimes(1);
	}, 10_000);

	it('forgets earlier crashes after a stable run', async () => {
		config.cursorProxy.stableAfterMs = 0;
		fs.writeFileSync(path.join(directory, 'main.cjs'), crashingScript);
		const manager = createManager();

		await vi.waitFor(
			async () => {
				await manager.reconcile(getState(), true);
				expect(countStarts()).toBeGreaterThan(config.cursorProxy.restartDelaysMs.length + 2);
			},
			{ timeout: 12_000, interval: 50 }
		);

		expect(onGaveUp).not.toHaveBeenCalled();
	}, 15_000);

	it('removes the setting when it is turned off right after a restart', async () => {
		const manager = createManager();
		await reconcileUntil(manager, 'running');

		await manager.restart();
		await manager.setEnabledByUser(false);
		await manager.reconcile(getState(), true);

		expect(removeSetting).toHaveBeenCalledTimes(1);
		expect(getState().cursorProxy).toEqual({ enabled: false, status: 'stopped', pid: null, lastError: null });
	});

	it('starts again after another window turned the proxy off and on', async () => {
		fs.writeFileSync(path.join(directory, 'main.cjs'), 'process.exit(1)');
		const leader = createManager();
		const other = createManager();
		await vi.waitFor(
			async () => {
				await leader.reconcile(getState(), true);
				expect(onGaveUp).toHaveBeenCalled();
			},
			{ timeout: 8000, interval: 50 }
		);
		fs.writeFileSync(path.join(directory, 'main.cjs'), serverScript);

		await other.setEnabledByUser(false);
		await leader.reconcile(getState(), true);
		await other.setEnabledByUser(true);

		await reconcileUntil(leader, 'running');
	}, 15_000);

	it('reports a port used by another process', async () => {
		const server = net.createServer().listen(config.cursorProxy.port, '127.0.0.1');
		await new Promise((resolve) => server.once('listening', resolve));

		await createManager().reconcile(getState(), true);
		server.close();

		expect(getState().cursorProxy).toEqual({
			enabled: true,
			status: 'error',
			pid: null,
			lastError: `Port ${config.cursorProxy.port} is used by another process`
		});
	});
});
