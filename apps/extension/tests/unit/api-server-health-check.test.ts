import { EventEmitter } from 'node:events';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiServer } from 'src/api-server';
import { config } from 'src/runtime-state/config';

import { TestHelper } from './helpers/test-helper';

import type { RuntimeState } from '@ungate/shared/frontend';

const {
	runtimeReadMock,
	runtimeHasLiveClientsMock,
	runtimeMutateMock,
	sleepMock,
	ensureInstalledMock,
	spawnSyncMock,
	spawnMock
} = vi.hoisted(() => {
	const runtimeReadMock = vi.fn<() => RuntimeState>();
	const runtimeHasLiveClientsMock = vi.fn<(state: RuntimeState) => boolean>();
	const runtimeMutateMock = vi.fn<(mutator: (current: RuntimeState) => RuntimeState) => Promise<RuntimeState>>();
	const sleepMock = vi.fn<(ms: number) => Promise<void>>();
	const ensureInstalledMock = vi.fn<(...args: unknown[]) => Promise<void>>();
	const spawnSyncMock = vi.fn();
	const spawnMock = vi.fn((..._args: unknown[]) => {
		const handlers = new Map<string, ((value?: unknown) => void)[]>();
		const child = {
			stderr: { on: vi.fn() },
			stdout: { on: vi.fn() },
			on(event: string, handler: (value?: unknown) => void) {
				const queue = handlers.get(event) ?? [];
				queue.push(handler);
				handlers.set(event, queue);

				return child;
			},
			unref: vi.fn(),
			kill: vi.fn()
		};

		return child;
	});

	return {
		runtimeReadMock,
		runtimeHasLiveClientsMock,
		runtimeMutateMock,
		sleepMock,
		ensureInstalledMock,
		spawnSyncMock,
		spawnMock
	};
});

vi.mock('node:child_process', async (importOriginal) => {
	const actual = await importOriginal<typeof import('node:child_process')>();

	return {
		...actual,
		spawnSync: (...args: unknown[]) => spawnSyncMock(...args),
		spawn: (...args: unknown[]) => spawnMock(...args)
	};
});

vi.mock('src/utils/better-sqlite3-installer', () => {
	return {
		BetterSqlite3Installer: {
			ensureInstalled: (...args: unknown[]) => ensureInstalledMock(...args),
			getInstalledBinaryPath: vi.fn(
				() => '/tmp/ungate-extension/bundled/api/node_modules/better-sqlite3/build/Release/better_sqlite3.installed.node'
			),
			resolveBindingPath: vi.fn(
				() => '/tmp/ungate-extension/bundled/api/node_modules/better-sqlite3/build/Release/better_sqlite3.installed.node'
			)
		}
	};
});

vi.mock('@ungate/shared', () => {
	return {
		sleep: sleepMock,
		localApiHealthUrl: (port: number) => `http://127.0.0.1:${port}/health`
	};
});

vi.mock('vscode', () => {
	return {
		ExtensionMode: {
			Development: 1,
			Production: 2
		}
	};
});

const isApiStartSuppressedMock = vi.fn<(...args: unknown[]) => boolean>(() => false);
const suppressApiAutoStartMock = vi.fn<(...args: unknown[]) => Promise<void>>(() => Promise.resolve());
const resetApiForRestartMock = vi.fn<(...args: unknown[]) => Promise<void>>(() => Promise.resolve());

vi.mock('src/runtime-state', () => {
	return {
		RuntimeStateStore: {
			read: runtimeReadMock,
			hasLiveClients: runtimeHasLiveClientsMock,
			mutate: runtimeMutateMock,
			isApiStartSuppressed: (...args: unknown[]) => isApiStartSuppressedMock(...args),
			suppressApiAutoStart: (...args: unknown[]) => suppressApiAutoStartMock(...args),
			resetApiForRestart: (...args: unknown[]) => resetApiForRestartMock(...args)
		}
	};
});

interface ApiServerInternals {
	port: number | null;
	process: null;
	lastStatus: 'starting' | 'running' | 'stopped' | 'error' | null;
	restartRequested: boolean;
	restartInProgress: boolean;
	shutDownDeliberately: boolean;
	startPromise: Promise<void> | null;
	runHealthCheckCycle(): Promise<void>;
	onExit(code: number | null, signal: NodeJS.Signals | null): void;
	onStdout(data: Buffer): void;
	onStderr(data: Buffer): void;
	spawn(): void;
	ensureNativeDeps(): Promise<void>;
	checkPortHealth(port: number): Promise<boolean>;
	startHealthCheck(): void;
	shouldRespawn(): boolean;
}

function createRuntimeState(windowIds: string[] = [], apiPort: number | null = 4783): RuntimeState {
	const runtimeState = TestHelper.createRuntimeState(windowIds, apiPort);

	return runtimeState;
}

async function flushPromises(): Promise<void> {
	await Promise.resolve();
	await Promise.resolve();
}

function getInternals(server: InstanceType<typeof ApiServer>): ApiServerInternals {
	return server as unknown as ApiServerInternals;
}

function createServer(options?: { isLeaderWindow?: boolean; isExtensionHostActive?: boolean }): {
	server: InstanceType<typeof ApiServer>;
	onStatusChange: ReturnType<typeof vi.fn>;
	onPortDetected: ReturnType<typeof vi.fn>;
	onLog: ReturnType<typeof vi.fn>;
} {
	const onStatusChange = vi.fn();
	const onPortDetected = vi.fn();
	const onLog = vi.fn();
	const server = new ApiServer(
		{
			extensionMode: 1,
			extensionPath: '/tmp/ungate-extension'
		} as never,
		{
			onLog,
			onPortDetected,
			onStatusChange,
			isLeaderWindow() {
				return options?.isLeaderWindow ?? true;
			},
			isExtensionHostActive() {
				return options?.isExtensionHostActive ?? true;
			},
			getWindowId() {
				return 'test-window';
			}
		}
	);

	return { server, onStatusChange, onPortDetected, onLog };
}

describe('ApiServer.runHealthCheckCycle', () => {
	beforeEach(() => {
		runtimeReadMock.mockReset();
		runtimeHasLiveClientsMock.mockReset();
		runtimeMutateMock.mockReset();
		isApiStartSuppressedMock.mockReset();
		isApiStartSuppressedMock.mockReturnValue(false);
		suppressApiAutoStartMock.mockReset();
		resetApiForRestartMock.mockReset();
		sleepMock.mockReset();
		ensureInstalledMock.mockReset();
		spawnSyncMock.mockReset();
		spawnSyncMock.mockImplementation((_runtime, args) => {
			if (Array.isArray(args) && args[0] === '-p' && typeof args[1] === 'string' && args[1].includes('process.execPath')) {
				return {
					error: undefined,
					status: 0,
					stdout: '/usr/local/bin/node',
					stderr: '',
					pid: 1,
					output: [null, '/usr/local/bin/node', ''],
					signal: null
				};
			}

			return {
				error: undefined,
				status: 0,
				stdout: '{"abi":"137","platform":"darwin","arch":"arm64"}',
				stderr: '',
				pid: 1,
				output: [null, '{"abi":"137","platform":"darwin","arch":"arm64"}', ''],
				signal: null
			};
		});
		ensureInstalledMock.mockResolvedValue(undefined);
		vi.unstubAllGlobals();
		vi.useRealTimers();
	});

	it('does not mark attached running api as stopped after a transient health-check failure', async () => {
		const runtimeState = createRuntimeState();
		const { server, onStatusChange } = createServer();
		const internals = getInternals(server);
		runtimeReadMock.mockReturnValue(runtimeState);
		runtimeHasLiveClientsMock.mockReturnValue(false);
		runtimeMutateMock.mockImplementation((mutator) => {
			const nextState = mutator(structuredClone(runtimeState));

			return Promise.resolve(nextState);
		});
		vi.stubGlobal(
			'fetch',
			vi.fn(() => {
				return Promise.reject(new Error('temporary network failure'));
			})
		);

		Object.assign(internals, {
			port: 4783,
			lastStatus: 'running',
			process: null
		});

		await internals.runHealthCheckCycle();

		expect(onStatusChange).not.toHaveBeenCalled();
		expect(suppressApiAutoStartMock).not.toHaveBeenCalled();
		expect(internals.port).toBe(4783);
	});

	it('does not latch auto-start after repeated health-check misses', async () => {
		const runtimeState = createRuntimeState();
		const { server, onStatusChange, onLog } = createServer();
		const internals = getInternals(server);
		runtimeReadMock.mockReturnValue(runtimeState);
		runtimeHasLiveClientsMock.mockReturnValue(true);
		runtimeMutateMock.mockImplementation((mutator) => {
			const nextState = mutator(structuredClone(runtimeState));

			return Promise.resolve(nextState);
		});
		vi.stubGlobal(
			'fetch',
			vi.fn(() => {
				return Promise.reject(new Error('connection refused'));
			})
		);

		Object.assign(internals, {
			port: 4783,
			lastStatus: 'running',
			process: null
		});

		for (let attempt = 0; attempt < config.apiServer.healthCheckFailureLimit - 1; attempt += 1) {
			await internals.runHealthCheckCycle();
		}

		expect(onStatusChange).not.toHaveBeenCalled();
		expect(suppressApiAutoStartMock).not.toHaveBeenCalled();

		await internals.runHealthCheckCycle();

		expect(suppressApiAutoStartMock).not.toHaveBeenCalled();
		expect(onStatusChange).toHaveBeenCalledWith('error');
		expect(onLog).toHaveBeenCalledWith('error', '[process] health check failed');
		expect(internals.port).toBeNull();
	});

	it('attaches to an existing healthy api without spawning a new process', async () => {
		const runtimeState = createRuntimeState();
		const { server, onPortDetected, onStatusChange } = createServer();
		const internals = getInternals(server);
		runtimeReadMock.mockReturnValue(runtimeState);
		runtimeMutateMock.mockImplementation((mutator) => {
			const nextState = mutator(structuredClone(runtimeState));

			return Promise.resolve(nextState);
		});
		const spawnSpy = vi.spyOn(internals, 'spawn').mockImplementation(() => {});
		vi.spyOn(internals, 'checkPortHealth').mockResolvedValue(true);
		vi.spyOn(internals, 'startHealthCheck').mockImplementation(() => {});

		await server.start();

		expect(spawnSpy).not.toHaveBeenCalled();
		expect(onPortDetected).toHaveBeenCalledWith(4783);
		expect(onStatusChange).toHaveBeenCalledWith('running');
	});

	it('does not spawn a second process when start is called again during local startup', async () => {
		const runtimeState = createRuntimeState();
		const { server } = createServer();
		const internals = getInternals(server);
		runtimeReadMock.mockReturnValue(runtimeState);
		const spawnSpy = vi.spyOn(internals, 'spawn').mockImplementation(() => {});

		Object.assign(internals, {
			process: {}
		});

		await server.start();

		expect(spawnSpy).not.toHaveBeenCalled();
	});

	it('passes the installed better-sqlite3 binary path to the api process', async () => {
		const runtimeState = createRuntimeState([], null);
		const { server } = createServer();
		const internals = getInternals(server);
		runtimeReadMock.mockReturnValue(runtimeState);
		runtimeMutateMock.mockImplementation((mutator) => {
			const nextState = mutator(structuredClone(runtimeState));

			return Promise.resolve(nextState);
		});

		vi.spyOn(internals, 'startHealthCheck').mockImplementation(() => {});

		await server.start();

		expect(spawnMock).toHaveBeenCalledWith(
			expect.any(String),
			expect.any(Array),
			expect.objectContaining({
				env: expect.objectContaining({
					UNGATE_BETTER_SQLITE3_NATIVE_BINDING: expect.stringContaining('better_sqlite3.installed.node')
				})
			})
		);
	});

	it('retries startup when shared starting state is stale', async () => {
		const runtimeState = createRuntimeState([], null);
		const { server } = createServer();
		const internals = getInternals(server);
		runtimeState.api.status = 'starting';
		runtimeState.api.ownerWindowId = 'other-window';
		runtimeState.api.lastSeenAt = Date.now() - 15000;
		runtimeReadMock.mockReturnValue(runtimeState);
		runtimeMutateMock.mockImplementation((mutator) => {
			const nextState = mutator(structuredClone(runtimeState));

			return Promise.resolve(nextState);
		});
		const spawnSpy = vi.spyOn(internals, 'spawn').mockImplementation(() => {});

		await server.start();

		expect(ensureInstalledMock).toHaveBeenCalledTimes(1);
		expect(spawnSpy).toHaveBeenCalledTimes(1);
	});

	it('deduplicates parallel start calls while native deps are pending', async () => {
		const runtimeState = createRuntimeState([], null);
		const { server } = createServer();
		const internals = getInternals(server);
		runtimeReadMock.mockReturnValue(runtimeState);
		runtimeMutateMock.mockImplementation((mutator) => {
			const nextState = mutator(structuredClone(runtimeState));

			return Promise.resolve(nextState);
		});

		let releaseNative: (() => void) | undefined;
		ensureInstalledMock.mockImplementation(() => {
			return new Promise<void>((resolve) => {
				releaseNative = resolve;
			});
		});

		const spawnSpy = vi.spyOn(internals, 'spawn').mockImplementation(() => {});

		const first = server.start();
		const second = server.start();

		expect(server.isStartupInProgress()).toBe(true);

		await vi.waitFor(() => {
			expect(ensureInstalledMock).toHaveBeenCalledTimes(1);
		});
		expect(spawnSpy).not.toHaveBeenCalled();

		releaseNative?.();
		await Promise.all([first, second]);

		expect(spawnSpy).toHaveBeenCalledTimes(1);
	});

	it('does not retry start automatically after native dependency installation fails', async () => {
		const runtimeState = createRuntimeState([], null);
		const { server } = createServer();
		runtimeReadMock.mockReturnValue(runtimeState);
		runtimeMutateMock.mockImplementation((mutator) => {
			const nextState = mutator(structuredClone(runtimeState));

			return Promise.resolve(nextState);
		});
		ensureInstalledMock.mockRejectedValue(new Error('[native] better-sqlite3 prebuilt installation failed'));

		await expect(server.start()).rejects.toThrow('[native] better-sqlite3 prebuilt installation failed');
		expect(suppressApiAutoStartMock).toHaveBeenCalled();
		ensureInstalledMock.mockClear();
		isApiStartSuppressedMock.mockReturnValue(true);

		await server.start();

		expect(ensureInstalledMock).not.toHaveBeenCalled();
	});

	it('does not stop api before the no-clients grace period elapses', async () => {
		vi.useFakeTimers();
		vi.setSystemTime(0);

		const runtimeState = createRuntimeState();
		const { server } = createServer({ isExtensionHostActive: false });
		const internals = getInternals(server);
		runtimeReadMock.mockReturnValue(runtimeState);
		runtimeHasLiveClientsMock.mockReturnValue(false);
		runtimeMutateMock.mockImplementation((mutator) => {
			const nextState = mutator(structuredClone(runtimeState));

			return Promise.resolve(nextState);
		});
		vi.stubGlobal(
			'fetch',
			vi.fn(() => {
				return Promise.resolve({ ok: true });
			})
		);
		const stopSpy = vi.spyOn(server, 'stop').mockResolvedValue(undefined);

		Object.assign(internals, {
			port: 4783,
			lastStatus: 'running',
			process: null
		});

		await internals.runHealthCheckCycle();
		vi.setSystemTime(2500);
		await internals.runHealthCheckCycle();

		expect(stopSpy).not.toHaveBeenCalled();
	});

	it('stops api after the no-clients grace period elapses', async () => {
		vi.useFakeTimers();
		vi.setSystemTime(0);

		const runtimeState = createRuntimeState();
		const { server } = createServer({ isExtensionHostActive: false });
		const internals = getInternals(server);
		runtimeReadMock.mockReturnValue(runtimeState);
		runtimeHasLiveClientsMock.mockReturnValue(false);
		runtimeMutateMock.mockImplementation((mutator) => {
			const nextState = mutator(structuredClone(runtimeState));

			return Promise.resolve(nextState);
		});
		vi.stubGlobal(
			'fetch',
			vi.fn(() => {
				return Promise.resolve({ ok: true });
			})
		);
		const stopSpy = vi.spyOn(server, 'stop').mockResolvedValue(undefined);

		Object.assign(internals, {
			port: 4783,
			lastStatus: 'running',
			process: null
		});

		await internals.runHealthCheckCycle();
		vi.setSystemTime(3001);
		await internals.runHealthCheckCycle();

		expect(stopSpy).toHaveBeenCalledTimes(1);
	});

	it('does not stop api when extension host is still active', async () => {
		vi.useFakeTimers();
		vi.setSystemTime(0);

		const runtimeState = createRuntimeState();
		const { server } = createServer({ isExtensionHostActive: true });
		const internals = getInternals(server);
		runtimeReadMock.mockReturnValue(runtimeState);
		runtimeHasLiveClientsMock.mockReturnValue(false);
		runtimeMutateMock.mockImplementation((mutator) => {
			const nextState = mutator(structuredClone(runtimeState));

			return Promise.resolve(nextState);
		});
		vi.stubGlobal(
			'fetch',
			vi.fn(() => {
				return Promise.resolve({ ok: true });
			})
		);
		const stopSpy = vi.spyOn(server, 'stop').mockResolvedValue(undefined);

		Object.assign(internals, {
			port: 4783,
			lastStatus: 'running',
			process: null
		});

		vi.setSystemTime(5000);
		await internals.runHealthCheckCycle();

		expect(stopSpy).not.toHaveBeenCalled();
	});
});

describe('ApiServer stopping its API process', () => {
	class FakeChild extends EventEmitter {
		pid = 4242;
		stdout = new EventEmitter();
		stderr = new EventEmitter();
		unref = vi.fn();
		kill = vi.fn();
	}

	const LISTENING = Buffer.from('[ungate] listening on localhost:4783\n');

	async function startedServer() {
		const created = createServer();
		const child = new FakeChild();
		spawnMock.mockImplementationOnce(() => child as never);
		vi.spyOn(getInternals(created.server), 'startHealthCheck').mockImplementation(() => {});
		await created.server.start();
		child.stdout.emit('data', LISTENING);

		return { ...created, child, internals: getInternals(created.server) };
	}

	beforeEach(() => {
		vi.useFakeTimers();
		vi.stubGlobal(
			'fetch',
			vi.fn(() => Promise.reject(new Error('connection refused')))
		);
		spawnMock.mockClear();
		spawnSyncMock.mockImplementation((_runtime, args: string[]) => {
			const stdout = args[1]?.includes('process.execPath')
				? '/usr/local/bin/node'
				: '{"abi":"137","platform":"darwin","arch":"arm64"}';

			return { error: undefined, status: 0, stdout, stderr: '' };
		});
		sleepMock.mockReset();
		sleepMock.mockResolvedValue(undefined);
		ensureInstalledMock.mockReset();
		ensureInstalledMock.mockResolvedValue(undefined);
		runtimeReadMock.mockReturnValue(createRuntimeState([], null));
		runtimeMutateMock.mockImplementation((mutator) => Promise.resolve(mutator(createRuntimeState([], null))));
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllGlobals();
	});

	it('does not take the old port back from what a stopping API prints', async () => {
		const { server, child, internals, onPortDetected } = await startedServer();
		expect(internals.port).toBe(4783);
		onPortDetected.mockClear();

		await server.restart();
		child.stdout.emit('data', Buffer.from('[shutdown] SIGTERM: draining\n'));

		expect(internals.port).toBeNull();
		expect(onPortDetected).not.toHaveBeenCalled();
	});

	it('does not take the old port back from a log line printed before SIGTERM is sent', async () => {
		const { server, child, internals, onPortDetected } = await startedServer();
		onPortDetected.mockClear();
		let release: () => void = () => undefined;
		resetApiForRestartMock.mockImplementationOnce(() => new Promise<void>((resolve) => (release = resolve)));

		const restarting = server.restart();
		child.stdout.emit('data', Buffer.from('→ Model: "x"\n'));
		expect(child.kill).not.toHaveBeenCalled();
		release();
		await restarting;

		expect(internals.port).toBeNull();
		expect(onPortDetected).not.toHaveBeenCalled();
	});

	it('does not take the port back from an unresponsive API that logs while stopping', async () => {
		const { child, internals, onPortDetected } = await startedServer();
		internals.lastStatus = 'running';
		for (let attempt = 0; attempt < config.apiServer.healthCheckFailureLimit; attempt += 1) {
			await internals.runHealthCheckCycle();
		}
		expect(internals.port).toBeNull();
		onPortDetected.mockClear();

		child.stdout.emit('data', Buffer.from('[shutdown] SIGTERM: draining\n'));

		expect(internals.port).toBeNull();
		expect(onPortDetected).not.toHaveBeenCalled();
	});

	it('hurries a slow restart with a second SIGTERM and kills an API that ignores both', async () => {
		const { server, child } = await startedServer();

		await server.restart();
		expect(child.kill.mock.calls).toEqual([[]]);

		await vi.advanceTimersByTimeAsync(config.apiServer.drainTimeoutMs);
		expect(child.kill.mock.calls).toEqual([[], []]);

		await vi.advanceTimersByTimeAsync(config.apiServer.killGraceMs);
		expect(child.kill.mock.calls).toEqual([[], [], ['SIGKILL']]);
	});

	it('hurries the drain but keeps one set of deadlines when restarted twice', async () => {
		const { server, child } = await startedServer();

		await server.restart();
		await server.restart();
		expect(child.kill.mock.calls).toEqual([[], []]);

		await vi.advanceTimersByTimeAsync(config.apiServer.drainTimeoutMs + config.apiServer.killGraceMs);
		expect(child.kill.mock.calls).toEqual([[], [], [], ['SIGKILL']]);
	});

	it('gives a stopped API the whole drain window before hurrying and killing it', async () => {
		const { server, child } = await startedServer();

		await server.stop();
		await vi.advanceTimersByTimeAsync(config.apiServer.drainTimeoutMs - 1);
		expect(child.kill.mock.calls).toEqual([[]]);

		await vi.advanceTimersByTimeAsync(1);
		expect(child.kill.mock.calls).toEqual([[], []]);

		await vi.advanceTimersByTimeAsync(config.apiServer.killGraceMs);
		expect(child.kill.mock.calls).toEqual([[], [], ['SIGKILL']]);
	});

	it('sends nothing more once the API has exited', async () => {
		const { server, child } = await startedServer();

		await server.stop();
		child.emit('exit', null, 'SIGTERM');
		await vi.advanceTimersByTimeAsync(config.apiServer.drainTimeoutMs + config.apiServer.killGraceMs);

		expect(child.kill).toHaveBeenCalledTimes(1);
	});

	it('starts again after stopping a process that never spawned', async () => {
		const { server, child } = await startedServer();
		Object.assign(child, { pid: undefined });

		await server.stop();
		void server.start();
		await vi.advanceTimersByTimeAsync(0);

		expect(spawnMock).toHaveBeenCalledTimes(2);
	});

	it('starts a new API only after the unresponsive one has exited', async () => {
		const { server, child, internals } = await startedServer();
		internals.lastStatus = 'running';
		for (let attempt = 0; attempt < config.apiServer.healthCheckFailureLimit; attempt += 1) {
			await internals.runHealthCheckCycle();
		}
		expect(child.kill).toHaveBeenCalledTimes(1);

		const starting = server.start();
		await vi.advanceTimersByTimeAsync(config.apiServer.killGraceMs);
		// The second SIGTERM makes an API that recovers meanwhile end its streams properly before SIGKILL.
		expect(child.kill.mock.calls).toEqual([[], [], ['SIGKILL']]);
		expect(spawnMock).toHaveBeenCalledTimes(1);

		child.emit('exit', null, 'SIGKILL');
		await starting;
		expect(spawnMock).toHaveBeenCalledTimes(2);
	});
});

describe('ApiServer log levels', () => {
	it('takes the level from the stream, not from words in the message', () => {
		const { server, onLog } = createServer();
		const internals = getInternals(server);

		internals.onStdout(Buffer.from('[EMIT TOOL CALL CHUNK] args={"pattern":"error|fatal|warn"}\n'));
		internals.onStderr(Buffer.from('Upstream failed\n'));

		expect(onLog.mock.calls).toEqual([
			['info', '[EMIT TOOL CALL CHUNK] args={"pattern":"error|fatal|warn"}'],
			['error', 'Upstream failed']
		]);
	});
});

describe('ApiServer.onExit', () => {
	beforeEach(() => {
		sleepMock.mockReset();
		sleepMock.mockResolvedValue(undefined);
		ensureInstalledMock.mockReset();
		ensureInstalledMock.mockResolvedValue(undefined);
		runtimeMutateMock.mockImplementation((mutator) => {
			const nextState = mutator(createRuntimeState());

			return Promise.resolve(nextState);
		});
	});

	it('starts again after a requested restart exit', async () => {
		const { server } = createServer();
		const internals = getInternals(server);
		const startSpy = vi.spyOn(server, 'start').mockResolvedValue(undefined);

		Object.assign(internals, {
			restartRequested: true,
			restartInProgress: true,
			process: null
		});

		internals.onExit(null, 'SIGTERM');
		await flushPromises();

		expect(startSpy).toHaveBeenCalledTimes(1);
		expect(sleepMock).toHaveBeenCalledTimes(1);
		expect(internals.restartRequested).toBe(false);
		expect(internals.restartInProgress).toBe(false);
	});

	it('does not respawn after a deliberate shutdown', () => {
		const { server } = createServer();
		const internals = getInternals(server);
		const spawnSpy = vi.spyOn(internals, 'spawn').mockImplementation(() => {});

		Object.assign(internals, {
			shutDownDeliberately: true,
			process: null
		});

		internals.onExit(0, null);

		expect(spawnSpy).not.toHaveBeenCalled();
	});

	it('respawns after a clean exit', async () => {
		const { server } = createServer();
		const internals = getInternals(server);
		const spawnSpy = vi.spyOn(internals, 'spawn').mockImplementation(() => {});

		Object.assign(internals, {
			restartRequested: false,
			shutDownDeliberately: false,
			process: null
		});

		internals.onExit(0, null);
		await flushPromises();

		expect(spawnSpy).toHaveBeenCalledTimes(1);
		expect(sleepMock).toHaveBeenCalledTimes(1);
	});

	it('marks status as error after a non-zero exit', async () => {
		const runtimeState = createRuntimeState();
		const { server, onStatusChange } = createServer();
		const internals = getInternals(server);
		runtimeMutateMock.mockImplementation((mutator) => {
			const nextState = mutator(structuredClone(runtimeState));

			return Promise.resolve(nextState);
		});

		Object.assign(internals, {
			restartRequested: false,
			shutDownDeliberately: false,
			process: null
		});
		suppressApiAutoStartMock.mockClear();

		internals.onExit(1, null);
		await flushPromises();

		expect(onStatusChange).toHaveBeenCalledWith('error');
		expect(suppressApiAutoStartMock).not.toHaveBeenCalled();
	});

	it('does not respawn after a clean exit when extension host is inactive', async () => {
		const { server } = createServer({ isExtensionHostActive: false });
		const internals = getInternals(server);
		const spawnSpy = vi.spyOn(internals, 'spawn').mockImplementation(() => {});

		Object.assign(internals, {
			restartRequested: false,
			shutDownDeliberately: false,
			process: null
		});

		internals.onExit(0, null);
		await flushPromises();

		expect(spawnSpy).not.toHaveBeenCalled();
	});

	it('attaches to an already running api after EADDRINUSE instead of staying in error', async () => {
		const runtimeState = createRuntimeState();
		const { server, onPortDetected, onStatusChange } = createServer();
		const internals = getInternals(server);
		runtimeMutateMock.mockImplementation((mutator) => {
			const nextState = mutator(structuredClone(runtimeState));

			return Promise.resolve(nextState);
		});
		vi.spyOn(internals, 'checkPortHealth').mockResolvedValue(true);
		vi.spyOn(internals, 'startHealthCheck').mockImplementation(() => {});

		Object.assign(internals, {
			addressInUsePort: 47821,
			process: null,
			restartRequested: false,
			shutDownDeliberately: false
		});

		internals.onExit(1, null);
		await flushPromises();

		expect(onPortDetected).toHaveBeenCalledWith(47821);
		expect(onStatusChange).toHaveBeenCalledWith('running');
		expect(onStatusChange).not.toHaveBeenCalledWith('error');
	});
});
