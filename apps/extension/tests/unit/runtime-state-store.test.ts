import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { config } from 'src/runtime-state/config';
import { RuntimeStateStore } from 'src/runtime-state/runtime-state-store';

import type { RuntimeState, TunnelStatus } from '@ungate/shared/frontend';

const { runtimeMutateMock, runtimeReadMock, findServingCloudflaredMock, isRunningCommandMock, terminateCloudflaredMock } =
	vi.hoisted(() => {
		return {
			terminateCloudflaredMock: vi.fn<(pid: number) => void>(),
			runtimeMutateMock: vi.fn<(mutator: (current: RuntimeState) => RuntimeState) => Promise<RuntimeState>>(),
			runtimeReadMock: vi.fn<() => RuntimeState>(),
			findServingCloudflaredMock: vi.fn<(port: number | null) => { pid: number; command: string } | null>(() => null),
			isRunningCommandMock: vi.fn<(pid: number, port: number | null) => boolean>(() => false)
		};
	});

vi.mock('src/runtime-state/cloudflared-process', () => {
	return {
		CloudflaredProcess: {
			findServing: (port: number | null) => findServingCloudflaredMock(port),
			isRunningCommand: (pid: number, port: number | null) => isRunningCommandMock(pid, port),
			terminate: (pid: number) => terminateCloudflaredMock(pid)
		}
	};
});

vi.mock('src/runtime-state/file-store', () => {
	return {
		RuntimeStateFileStore: {
			read: runtimeReadMock,
			write: vi.fn(),
			mutate: runtimeMutateMock,
			getFilePath: vi.fn(() => '/tmp/runtime-state.json')
		}
	};
});

function createState(apiStatus: RuntimeState['api']['status'], lastError: string | null = null): RuntimeState {
	return {
		api: {
			pid: 91696,
			port: 47821,
			status: apiStatus,
			lastSeenAt: 0,
			lastError,
			ownerWindowId: null,
			startSuppressed: true
		},
		tunnel: {
			status: 'stopped',
			url: null,
			lastSeenAt: 0,
			lastError: null,
			ownerWindowId: null,
			warning: null,
			pid: null,
			metricsPort: null
		},
		keyFix: { enabled: false },
		autoTunnel: { enabled: false, lastAppliedUrl: null },
		cursorProvider: { enabled: false, billingGuard: true },
		cursorProxy: { enabled: false, status: 'stopped', pid: null, lastError: null },
		tunnelProvider: 'quick',
		ngrokDomain: null,
		clients: {},
		commands: []
	};
}

function createOrphanedTunnelState(status: TunnelStatus): RuntimeState {
	const state = createState('stopped');
	state.tunnel.status = status;
	state.tunnel.url = 'https://example.trycloudflare.com';
	state.tunnel.lastError = 'stale';
	state.tunnel.ownerWindowId = null;
	state.tunnel.lastSeenAt = 1;

	return state;
}

/** Reconciles an orphaned tunnel whose metrics endpoint never answers, skipping the waits between probes. */
async function reconcileWithSilentMetrics(state: RuntimeState): Promise<RuntimeState> {
	const { quickTunnelAdoptAttempts, quickTunnelPollIntervalMs } = config.tunnelManager;
	vi.useFakeTimers();
	const reconciling = RuntimeStateStore.reconcileOrphanedTunnel(state);
	await vi.advanceTimersByTimeAsync((quickTunnelAdoptAttempts - 1) * quickTunnelPollIntervalMs);
	expect(fetch).toHaveBeenCalledTimes(quickTunnelAdoptAttempts);

	return reconciling;
}

describe('RuntimeStateStore', () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	beforeEach(() => {
		runtimeMutateMock.mockReset();
		runtimeReadMock.mockReset();
		findServingCloudflaredMock.mockReset();
		findServingCloudflaredMock.mockReturnValue(null);
		isRunningCommandMock.mockReset();
		isRunningCommandMock.mockReturnValue(false);
		terminateCloudflaredMock.mockReset();
		vi.stubGlobal(
			'fetch',
			vi.fn(() => Promise.resolve({ ok: false }))
		);
	});

	it('prepareApiForBootstrap clears stale port and releases suppression', async () => {
		const initial = createState('error', '[process] health check failed');
		runtimeReadMock.mockReturnValue(initial);
		runtimeMutateMock.mockImplementation((mutator) => Promise.resolve(mutator(structuredClone(initial))));

		const next = await RuntimeStateStore.prepareApiForBootstrap();

		expect(runtimeMutateMock).toHaveBeenCalledTimes(1);
		expect(next.api.startSuppressed).toBe(false);
		expect(next.api.status).toBe('stopped');
		expect(next.api.port).toBeNull();
		expect(fetch).toHaveBeenCalledWith(
			'http://127.0.0.1:47821/health',
			expect.objectContaining({ signal: expect.any(AbortSignal) })
		);
	});

	it('suppressApiAutoStart blocks further automatic starts in the same session', async () => {
		const initial = createState('stopped');
		initial.api.startSuppressed = false;
		runtimeReadMock.mockReturnValue(initial);
		runtimeMutateMock.mockImplementation((mutator) => Promise.resolve(mutator(structuredClone(initial))));

		await RuntimeStateStore.suppressApiAutoStart('[native] failed');

		expect(runtimeMutateMock).toHaveBeenCalledTimes(1);
		const next = runtimeMutateMock.mock.calls[0][0](structuredClone(initial));
		expect(next.api.startSuppressed).toBe(true);
		expect(next.api.status).toBe('error');
	});

	it.each(['running', 'starting', 'installing'] as const)('clears an orphaned %s tunnel', async (status: TunnelStatus) => {
		const initial = createOrphanedTunnelState(status);
		runtimeReadMock.mockReturnValue(initial);
		runtimeMutateMock.mockImplementation((mutator) => Promise.resolve(mutator(structuredClone(initial))));

		const next = await RuntimeStateStore.reconcileOrphanedTunnel();

		expect(runtimeMutateMock).toHaveBeenCalledTimes(1);
		expect(next.tunnel.status).toBe('stopped');
		expect(next.tunnel.url).toBeNull();
		expect(next.tunnel.lastError).toBeNull();
		expect(next.tunnel.ownerWindowId).toBeNull();
		expect(next.tunnel.lastSeenAt).toBeGreaterThan(initial.tunnel.lastSeenAt);
	});

	it('keeps an orphaned tunnel url when the metrics hostname matches the recorded url', async () => {
		const state = createOrphanedTunnelState('running');
		state.tunnel.pid = 42;
		state.tunnel.metricsPort = 45000;
		isRunningCommandMock.mockReturnValue(true);
		vi.stubGlobal(
			'fetch',
			vi.fn(() => Promise.resolve({ ok: true, json: () => Promise.resolve({ hostname: 'example.trycloudflare.com' }) }))
		);

		const next = await RuntimeStateStore.reconcileOrphanedTunnel(state);

		expect(next).toBe(state);
		expect(next.tunnel.url).toBe('https://example.trycloudflare.com');
		expect(runtimeMutateMock).not.toHaveBeenCalled();
		expect(isRunningCommandMock).toHaveBeenCalledWith(42, 47821);
		expect(fetch).toHaveBeenCalledWith(
			'http://127.0.0.1:45000/quicktunnel',
			expect.objectContaining({ signal: expect.any(AbortSignal) })
		);
	});

	it('retires an orphaned tunnel whose hostname is rejected even while cloudflared still serves it', async () => {
		const initial = createOrphanedTunnelState('running');
		initial.tunnel.url = 'https://table-stupid-range-seeds.trycloudflare.com';
		initial.tunnel.pid = 42;
		initial.tunnel.metricsPort = 45000;
		isRunningCommandMock.mockReturnValue(true);
		vi.stubGlobal(
			'fetch',
			vi.fn(() =>
				Promise.resolve({
					ok: true,
					json: () => Promise.resolve({ hostname: 'table-stupid-range-seeds.trycloudflare.com' })
				})
			)
		);
		runtimeReadMock.mockReturnValue(initial);
		runtimeMutateMock.mockImplementation((mutator) => Promise.resolve(mutator(structuredClone(initial))));

		const next = await RuntimeStateStore.reconcileOrphanedTunnel(initial);

		expect(terminateCloudflaredMock).toHaveBeenCalledWith(42);
		expect(next.tunnel.status).toBe('stopped');
		expect(next.tunnel.url).toBeNull();
		expect(next.tunnel.pid).toBeNull();
		expect(next.tunnel.metricsPort).toBeNull();
		expect(next.tunnel.warning).toBeNull();
	});

	it('drops an orphaned tunnel when the metrics hostname does not match the recorded url', async () => {
		const initial = createOrphanedTunnelState('running');
		initial.tunnel.pid = 42;
		initial.tunnel.metricsPort = 45000;
		isRunningCommandMock.mockReturnValue(true);
		vi.stubGlobal(
			'fetch',
			vi.fn(() => Promise.resolve({ ok: true, json: () => Promise.resolve({ hostname: 'other.trycloudflare.com' }) }))
		);
		runtimeReadMock.mockReturnValue(initial);
		runtimeMutateMock.mockImplementation((mutator) => Promise.resolve(mutator(structuredClone(initial))));

		const next = await RuntimeStateStore.reconcileOrphanedTunnel(initial);

		expect(terminateCloudflaredMock).toHaveBeenCalledWith(42);
		expect(next.tunnel.url).toBeNull();
		expect(next.tunnel.status).toBe('stopped');
	});

	it('terminates an orphaned cloudflared whose metrics endpoint does not answer', async () => {
		const initial = createOrphanedTunnelState('running');
		initial.tunnel.pid = 42;
		initial.tunnel.metricsPort = 45000;
		isRunningCommandMock.mockReturnValue(true);
		runtimeReadMock.mockReturnValue(initial);
		runtimeMutateMock.mockImplementation((mutator) => Promise.resolve(mutator(structuredClone(initial))));

		const next = await reconcileWithSilentMetrics(initial);

		expect(terminateCloudflaredMock).toHaveBeenCalledWith(42);
		expect(next.tunnel.url).toBeNull();
		expect(next.tunnel.pid).toBeNull();
	});

	it('terminates an orphaned cloudflared aimed at an api port that is no longer current', async () => {
		const initial = createOrphanedTunnelState('running');
		initial.tunnel.pid = 42;
		initial.tunnel.metricsPort = 45000;
		isRunningCommandMock.mockImplementation((_pid, port) => port === null);
		runtimeReadMock.mockReturnValue(initial);
		runtimeMutateMock.mockImplementation((mutator) => Promise.resolve(mutator(structuredClone(initial))));

		const next = await RuntimeStateStore.reconcileOrphanedTunnel(initial);

		expect(isRunningCommandMock).toHaveBeenCalledWith(42, 47821);
		expect(terminateCloudflaredMock).toHaveBeenCalledWith(42);
		expect(fetch).not.toHaveBeenCalled();
		expect(next.tunnel.url).toBeNull();
		expect(next.tunnel.pid).toBeNull();
	});

	it('probes the metrics endpoint outside the lock and keeps a tunnel another window replaced meanwhile', async () => {
		const initial = createOrphanedTunnelState('running');
		initial.tunnel.pid = 42;
		initial.tunnel.metricsPort = 45000;
		const replaced = structuredClone(initial);
		replaced.tunnel.url = 'https://fresh.trycloudflare.com';
		replaced.tunnel.pid = 43;
		isRunningCommandMock.mockReturnValue(true);
		runtimeMutateMock.mockImplementation((mutator) => Promise.resolve(mutator(structuredClone(replaced))));

		const next = await reconcileWithSilentMetrics(initial);

		expect(next.tunnel.url).toBe('https://fresh.trycloudflare.com');
		expect(next.tunnel.pid).toBe(43);
	});

	it('returns live-owned tunnel unchanged without mutate', async () => {
		const state = createOrphanedTunnelState('running');
		state.tunnel.ownerWindowId = 'window-a';
		state.clients = { 'window-a': { lastSeenAt: Date.now() } };

		const next = await RuntimeStateStore.reconcileOrphanedTunnel(state);

		expect(next).toBe(state);
		expect(runtimeMutateMock).not.toHaveBeenCalled();
	});

	it('preserves tunnel when owner becomes live before locked mutation', async () => {
		const orphaned = createOrphanedTunnelState('running');
		orphaned.tunnel.ownerWindowId = 'window-a';

		const claimed = structuredClone(orphaned);
		claimed.clients = { 'window-a': { lastSeenAt: Date.now() } };

		runtimeReadMock.mockReturnValue(orphaned);
		runtimeMutateMock.mockImplementation((mutator) => Promise.resolve(mutator(structuredClone(claimed))));

		const next = await RuntimeStateStore.reconcileOrphanedTunnel();

		expect(runtimeMutateMock).toHaveBeenCalledTimes(1);
		expect(next.tunnel.status).toBe('running');
		expect(next.tunnel.url).toBe(orphaned.tunnel.url);
		expect(next.tunnel.ownerWindowId).toBe('window-a');
	});

	describe('staleRunningApiNeedsRestart', () => {
		const now = 1_000_000;
		const startingTimeoutMs = 10_000;

		function runningApi(overrides: Partial<RuntimeState['api']> = {}): RuntimeState['api'] {
			return {
				...createState('running').api,
				startSuppressed: false,
				lastSeenAt: now,
				...overrides
			};
		}

		it('restarts a running API whose pid is dead', () => {
			expect(
				RuntimeStateStore.staleRunningApiNeedsRestart(runningApi(), {
					now,
					pidAlive: false,
					portHealthy: false,
					startingTimeoutMs
				})
			).toBe(true);
		});

		it('restarts a running API whose IPv4 health check fails', () => {
			expect(
				RuntimeStateStore.staleRunningApiNeedsRestart(runningApi(), {
					now,
					pidAlive: true,
					portHealthy: false,
					startingTimeoutMs
				})
			).toBe(true);
		});

		it('restarts a running API that has no pid', () => {
			expect(
				RuntimeStateStore.staleRunningApiNeedsRestart(runningApi({ pid: null }), {
					now,
					pidAlive: false,
					portHealthy: true,
					startingTimeoutMs
				})
			).toBe(true);
		});

		it('leaves a healthy running API', () => {
			expect(
				RuntimeStateStore.staleRunningApiNeedsRestart(runningApi(), {
					now,
					pidAlive: true,
					portHealthy: true,
					startingTimeoutMs
				})
			).toBe(false);
		});

		it('leaves a fresh starting API alone', () => {
			expect(
				RuntimeStateStore.staleRunningApiNeedsRestart(runningApi({ status: 'starting', ownerWindowId: 'other-window' }), {
					now: now + 1_000,
					pidAlive: false,
					portHealthy: false,
					startingTimeoutMs
				})
			).toBe(false);
		});

		it('restarts a starting API after the startup timeout', () => {
			expect(
				RuntimeStateStore.staleRunningApiNeedsRestart(runningApi({ status: 'starting' }), {
					now: now + startingTimeoutMs,
					pidAlive: false,
					portHealthy: false,
					startingTimeoutMs
				})
			).toBe(true);
		});

		it('does not restart a suppressed API', () => {
			expect(
				RuntimeStateStore.staleRunningApiNeedsRestart(runningApi({ startSuppressed: true, status: 'error' }), {
					now,
					pidAlive: false,
					portHealthy: false,
					startingTimeoutMs
				})
			).toBe(false);
		});

		it('restarts a stopped or error API whose port is down', () => {
			expect(
				RuntimeStateStore.staleRunningApiNeedsRestart(runningApi({ status: 'stopped', port: null }), {
					now,
					pidAlive: false,
					portHealthy: false,
					startingTimeoutMs
				})
			).toBe(true);
			expect(
				RuntimeStateStore.staleRunningApiNeedsRestart(runningApi({ status: 'error', port: 47821 }), {
					now,
					pidAlive: false,
					portHealthy: false,
					startingTimeoutMs
				})
			).toBe(true);
		});

		it('leaves a stopped API whose port is still healthy', () => {
			expect(
				RuntimeStateStore.staleRunningApiNeedsRestart(runningApi({ status: 'stopped' }), {
					now,
					pidAlive: false,
					portHealthy: true,
					startingTimeoutMs
				})
			).toBe(false);
		});
	});
});
