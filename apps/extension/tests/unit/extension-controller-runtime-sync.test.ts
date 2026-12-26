import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { DEFAULT_KEY_FIX_ENABLED, type RuntimeCommand, type RuntimeState, type TunnelState } from '@ungate/shared/frontend';

import { TestHelper } from './helpers/test-helper';

import type { AutoTunnel } from 'src/auto-tunnel';
import type { ExtensionController as ExtensionControllerType } from 'src/extension-controller';

interface MockApiServer {
	start: ReturnType<typeof vi.fn>;
	stop: ReturnType<typeof vi.fn>;
	restart: ReturnType<typeof vi.fn>;
	getPort: ReturnType<typeof vi.fn>;
	isStartupInProgress: ReturnType<typeof vi.fn>;
	spawnedApi: ReturnType<typeof vi.fn>;
	syncLeaderHealthMonitor: ReturnType<typeof vi.fn>;
}

interface MockTunnelManager {
	start: ReturnType<typeof vi.fn>;
	stop: ReturnType<typeof vi.fn>;
	restart: ReturnType<typeof vi.fn>;
	adoptOrphanedTunnel: ReturnType<typeof vi.fn>;
}

interface MockDashboard {
	setPort: ReturnType<typeof vi.fn>;
	setApiStatus: ReturnType<typeof vi.fn>;
	sendTunnelState: ReturnType<typeof vi.fn>;
	pushLog: ReturnType<typeof vi.fn>;
	sendKeyFixState: ReturnType<typeof vi.fn>;
	sendAutoTunnelState: ReturnType<typeof vi.fn>;
	sendTunnelConfig: ReturnType<typeof vi.fn>;
	sendPlacementState: ReturnType<typeof vi.fn>;
	sendCursorProviderState: ReturnType<typeof vi.fn>;
	sendCursorProxyState: ReturnType<typeof vi.fn>;
	show: ReturnType<typeof vi.fn>;
}

interface ExtensionControllerInternals {
	autoTunnel: AutoTunnel;
	currentPort: number | null;
	bootstrapRuntime(): Promise<void>;
	syncFromRuntimeState(): Promise<void>;
	startApiAsLeaderIfNeeded(runtimeState: RuntimeState): void;
	handleApiServerStatusChange(status: RuntimeState['api']['status']): void;
	setCursorProviderByUser(enabled: boolean): Promise<void>;
}

const createOutputChannelMock = vi.fn(() => {
	return {
		appendLine: vi.fn(),
		dispose: vi.fn()
	};
});
const createStatusBarItemMock = vi.fn(() => {
	return {
		command: '',
		text: '',
		tooltip: '',
		show: vi.fn(),
		dispose: vi.fn()
	};
});
const registerCommandMock = vi.fn(() => {
	return {
		dispose: vi.fn()
	};
});

const runtimeReadMock = vi.fn<() => RuntimeState>();
const runtimeHasLiveClientsMock = vi.fn<(state: RuntimeState) => boolean>();
const runtimeGetLiveClientIdsMock = vi.fn<(state: RuntimeState) => string[]>();
const runtimeTouchClientMock = vi.fn<(windowId: string) => Promise<RuntimeState>>();
const runtimeRemoveClientMock = vi.fn<(windowId: string) => Promise<RuntimeState>>();
const runtimeGetLeaderWindowIdMock = vi.fn<(state: RuntimeState) => string | null>();
const runtimePeekCommandMock = vi.fn<() => RuntimeCommand | null>();
const runtimeReconcileOrphanedTunnelMock = vi.fn<(state?: RuntimeState) => Promise<RuntimeState>>();
const runtimeRemoveCommandMock = vi.fn<(commandId: string) => Promise<RuntimeState>>();
const prepareApiForBootstrapMock = vi.fn((..._args: unknown[]) => Promise.resolve(runtimeReadMock()));
const isProcessAliveMock = vi.fn<(pid: number | null) => boolean>(() => true);
const isApiPortHealthyMock = vi.fn<(port: number) => Promise<boolean>>(() => Promise.resolve(true));
const resetApiForRestartMock = vi.fn<() => Promise<void>>(() => Promise.resolve());

const apiServerStartMock = vi.fn().mockResolvedValue(undefined);
const apiServerStopMock = vi.fn().mockResolvedValue(undefined);
const apiServerRestartMock = vi.fn().mockResolvedValue(undefined);
const apiServerGetPortMock = vi.fn().mockReturnValue(null);
const apiServerIsStartupInProgressMock = vi.fn().mockReturnValue(false);
const apiServerSyncLeaderHealthMonitorMock = vi.fn();
const enableKeyIfAutoFixOnMock = vi.fn<() => Promise<void>>(() => Promise.resolve());

vi.mock('vscode', () => {
	return {
		env: {
			clipboard: { writeText: vi.fn(() => Promise.resolve()) }
		},
		window: {
			showInformationMessage: vi.fn(() => Promise.resolve(undefined)),
			createOutputChannel: createOutputChannelMock,
			createStatusBarItem: createStatusBarItemMock,
			registerWebviewViewProvider: vi.fn(() => ({ dispose: vi.fn() }))
		},
		workspace: {
			createFileSystemWatcher: vi.fn(() => ({
				onDidChange: vi.fn(),
				onDidCreate: vi.fn(),
				dispose: vi.fn()
			}))
		},
		commands: {
			registerCommand: registerCommandMock
		},
		StatusBarAlignment: {
			Right: 1
		},
		Uri: {
			file: (value: string) => ({ fsPath: value })
		},
		RelativePattern: class {
			constructor(
				public readonly base: unknown,
				public readonly pattern: string
			) {}
		},
		MarkdownString: TestHelper.createMarkdownStringClass(),
		cursor: undefined
	};
});

vi.mock('src/runtime-state', async () => {
	const actual = await vi.importActual<typeof import('src/runtime-state/runtime-state-store')>(
		'src/runtime-state/runtime-state-store'
	);

	return {
		RuntimeStateStore: {
			staleRunningApiNeedsRestart: (...args: Parameters<typeof actual.RuntimeStateStore.staleRunningApiNeedsRestart>) =>
				actual.RuntimeStateStore.staleRunningApiNeedsRestart(...args),
			isProcessAlive: (pid: number | null) => isProcessAliveMock(pid),
			isApiPortHealthy: (port: number) => isApiPortHealthyMock(port),
			resetApiForRestart: () => resetApiForRestartMock(),
			read: runtimeReadMock,
			mutate: (change: (state: RuntimeState) => RuntimeState) => Promise.resolve(change(runtimeReadMock())),
			hasLiveClients: runtimeHasLiveClientsMock,
			getLiveClientIds: runtimeGetLiveClientIdsMock,
			touchClient: runtimeTouchClientMock,
			removeClient: runtimeRemoveClientMock,
			getLeaderWindowId: runtimeGetLeaderWindowIdMock,
			peekCommand: runtimePeekCommandMock,
			reconcileOrphanedTunnel: runtimeReconcileOrphanedTunnelMock,
			isOrphanedTunnel: (state: RuntimeState) => actual.RuntimeStateStore.isOrphanedTunnel(state),
			removeCommand: runtimeRemoveCommandMock,
			isApiStartSuppressed: (state?: RuntimeState) => {
				const runtimeState = state ?? runtimeReadMock();

				return runtimeState.api.startSuppressed === true;
			},
			prepareApiForBootstrap: (...args: unknown[]) => prepareApiForBootstrapMock(...args)
		}
	};
});

vi.mock('src/dashboard', () => {
	return {
		Dashboard: class {
			sendKeyFixState = vi.fn();
			sendAutoTunnelState = vi.fn();
			sendTunnelConfig = vi.fn();
			sendPlacementState = vi.fn();
			sendCursorProviderState = vi.fn();
			sendCursorProxyState = vi.fn();
			pushLog = vi.fn();
			setPort = vi.fn();
			setApiStatus = vi.fn();
			sendTunnelState = vi.fn();
			show = vi.fn();
		}
	};
});

vi.mock('src/openai-key-fix', () => {
	return {
		OpenAiKeyFix: class {
			enableKeyIfAutoFixOn(): Promise<void> {
				return enableKeyIfAutoFixOnMock();
			}

			activate(): Promise<void> {
				return Promise.resolve();
			}

			applySharedState(): Promise<void> {
				return Promise.resolve();
			}

			isEnabled(): boolean {
				return true;
			}

			stop(): void {}
		}
	};
});

vi.mock('src/tunnel-manager', () => {
	return {
		TunnelManager: class {
			start = vi.fn();
			stop = vi.fn();
			restart = vi.fn();
			adoptOrphanedTunnel = vi.fn(() => Promise.resolve(false));
		}
	};
});

const bridgeSocketConnectMock = vi.fn<(path: string) => Promise<unknown>>(() => Promise.reject(new Error('ENOENT')));

vi.mock('src/cursor/bridge-socket-connector', () => {
	return {
		BridgeSocketConnector: { connect: (path: string) => bridgeSocketConnectMock(path) }
	};
});

vi.mock('src/api-server', () => {
	return {
		ApiServer: class {
			start = apiServerStartMock;
			stop = apiServerStopMock;
			restart = apiServerRestartMock;
			getPort = apiServerGetPortMock;
			isStartupInProgress = apiServerIsStartupInProgressMock;
			spawnedApi = vi.fn().mockReturnValue(false);
			syncLeaderHealthMonitor = apiServerSyncLeaderHealthMonitorMock;
		}
	};
});

let ExtensionController: typeof import('src/extension-controller').ExtensionController;

function createRuntimeState(windowIds: string[], apiPort: number | null = 4783): RuntimeState {
	const runtimeState = TestHelper.createRuntimeState(windowIds, apiPort);

	return runtimeState;
}

function createContext() {
	return {
		subscriptions: [],
		extensionPath: '/tmp/ungate-extension',
		secrets: {
			get: () => Promise.resolve(undefined),
			store: () => Promise.resolve()
		}
	};
}

function createController(windowId: string): {
	controller: ExtensionControllerType;
	apiServer: MockApiServer;
	tunnelManager: MockTunnelManager;
	dashboard: MockDashboard;
	statusBar: { text: string; tooltip: string; show: ReturnType<typeof vi.fn> };
} {
	const controller = new ExtensionController(createContext() as never);
	const isStartupInProgress = vi.fn().mockReturnValue(false);
	const apiServer: MockApiServer = {
		start: vi.fn().mockImplementation(() => {
			isStartupInProgress.mockReturnValue(true);

			return Promise.resolve();
		}),
		stop: vi.fn().mockResolvedValue(undefined),
		restart: vi.fn().mockResolvedValue(undefined),
		getPort: vi.fn().mockReturnValue(null),
		isStartupInProgress,
		spawnedApi: vi.fn().mockReturnValue(false),
		syncLeaderHealthMonitor: vi.fn()
	};
	const tunnelManager: MockTunnelManager = {
		start: vi.fn().mockResolvedValue(undefined),
		stop: vi.fn(),
		restart: vi.fn().mockResolvedValue(undefined),
		adoptOrphanedTunnel: vi.fn().mockResolvedValue(false)
	};
	const dashboard: MockDashboard = {
		setPort: vi.fn(),
		setApiStatus: vi.fn(),
		sendTunnelState: vi.fn(),
		pushLog: vi.fn(),
		sendKeyFixState: vi.fn(),
		sendAutoTunnelState: vi.fn(),
		sendTunnelConfig: vi.fn(),
		sendPlacementState: vi.fn(),
		sendCursorProviderState: vi.fn(),
		sendCursorProxyState: vi.fn(),
		show: vi.fn()
	};
	const statusBar = {
		text: '',
		tooltip: '',
		show: vi.fn()
	};
	const currentTunnelState: TunnelState = {
		status: 'stopped',
		url: null,
		error: null
	};
	let keyFixEnabled = DEFAULT_KEY_FIX_ENABLED;
	const applySharedStateMock = vi.fn((enabled: boolean) => {
		keyFixEnabled = enabled;
	});

	Object.assign(controller as object, {
		windowId,
		outputChannel: { appendLine: vi.fn() },
		apiServer,
		tunnelManager,
		dashboard,
		statusBar,
		keyFix: {
			isEnabled() {
				return keyFixEnabled;
			},
			applySharedState: applySharedStateMock,
			stop() {}
		},
		autoTunnel: {
			isEnabled: () => false,
			reconcile: vi.fn().mockResolvedValue(undefined),
			onTunnelUrl: vi.fn().mockResolvedValue(undefined)
		},
		cursorProxy: {
			reconcile: vi.fn().mockResolvedValue(undefined),
			dispose: vi.fn()
		},
		ngrokToken: {
			isSet: () => Promise.resolve(false)
		},
		currentTunnelState,
		currentPort: null,
		lastApiStatus: null,
		extensionHostActive: true,
		heartbeatTimer: null,
		syncTimer: null
	});

	return { controller, apiServer, tunnelManager, dashboard, statusBar };
}

function getInternals(controller: ExtensionControllerType): ExtensionControllerInternals {
	return controller as unknown as ExtensionControllerInternals;
}

describe('ExtensionController', () => {
	beforeAll(async () => {
		const module = await import('src/extension-controller');
		ExtensionController = module.ExtensionController;
	});

	beforeEach(() => {
		bridgeSocketConnectMock.mockReset();
		bridgeSocketConnectMock.mockRejectedValue(new Error('ENOENT'));
		createOutputChannelMock.mockClear();
		createStatusBarItemMock.mockClear();
		registerCommandMock.mockClear();
		runtimeReadMock.mockReset();
		runtimeHasLiveClientsMock.mockReset();
		runtimeGetLiveClientIdsMock.mockReset();
		runtimeTouchClientMock.mockReset();
		runtimeRemoveClientMock.mockReset();
		runtimeRemoveClientMock.mockResolvedValue(createRuntimeState([], null));
		runtimeGetLeaderWindowIdMock.mockReset();
		runtimePeekCommandMock.mockReset();
		runtimePeekCommandMock.mockReturnValue(null);
		runtimeReconcileOrphanedTunnelMock.mockReset();
		runtimeReconcileOrphanedTunnelMock.mockImplementation((state) => {
			return Promise.resolve(state ?? runtimeReadMock());
		});
		runtimeRemoveCommandMock.mockReset();
		runtimeRemoveCommandMock.mockResolvedValue(createRuntimeState([], null));
		prepareApiForBootstrapMock.mockReset();
		prepareApiForBootstrapMock.mockImplementation(() => {
			const runtimeState = runtimeReadMock();
			runtimeState.api.startSuppressed = false;
			runtimeState.api.status = 'stopped';
			runtimeState.api.lastError = null;
			runtimeReadMock.mockReturnValue(runtimeState);

			return Promise.resolve(runtimeState);
		});
		apiServerStartMock.mockClear();
		apiServerStopMock.mockClear();
		apiServerRestartMock.mockClear();
		apiServerGetPortMock.mockClear();
		apiServerIsStartupInProgressMock.mockClear();
		apiServerIsStartupInProgressMock.mockReturnValue(false);
		apiServerSyncLeaderHealthMonitorMock.mockClear();
		enableKeyIfAutoFixOnMock.mockClear();
		apiServerGetPortMock.mockReturnValue(null);
		apiServerStartMock.mockImplementation(() => {
			apiServerIsStartupInProgressMock.mockReturnValue(true);

			return Promise.resolve();
		});
		isProcessAliveMock.mockReset();
		isProcessAliveMock.mockReturnValue(true);
		isApiPortHealthyMock.mockReset();
		isApiPortHealthyMock.mockResolvedValue(true);
		resetApiForRestartMock.mockReset();
		resetApiForRestartMock.mockResolvedValue(undefined);
	});

	it('restarts a dead api from leader sync', async () => {
		const { controller, apiServer } = createController('window-a');
		const runtimeState = createRuntimeState(['window-a'], 47821);
		const stoppedState = createRuntimeState(['window-a'], null);
		runtimeReadMock.mockReturnValue(runtimeState);
		runtimeGetLiveClientIdsMock.mockReturnValue(['window-a']);
		runtimeTouchClientMock.mockResolvedValue(runtimeState);
		runtimeGetLeaderWindowIdMock.mockReturnValue('window-a');
		isProcessAliveMock.mockReturnValue(false);
		isApiPortHealthyMock.mockResolvedValue(false);
		resetApiForRestartMock.mockImplementation(() => {
			runtimeReadMock.mockReturnValue(stoppedState);

			return Promise.resolve();
		});

		await getInternals(controller).syncFromRuntimeState();

		expect(resetApiForRestartMock).toHaveBeenCalledTimes(1);
		expect(apiServer.start).toHaveBeenCalledTimes(1);
	});

	describe('orphaned quick tunnel adoption', () => {
		function orphanedState(): RuntimeState {
			const runtimeState = createRuntimeState(['window-a', 'window-b'], 47821);
			runtimeState.tunnel.status = 'running';
			runtimeState.tunnel.url = 'https://kept.trycloudflare.com';
			runtimeState.tunnel.ownerWindowId = 'dead-window';
			runtimeState.tunnel.pid = 42;
			runtimeState.tunnel.metricsPort = 45000;

			return runtimeState;
		}

		function arrange(runtimeState: RuntimeState, leader = 'window-a'): void {
			runtimeReadMock.mockReturnValue(runtimeState);
			runtimeGetLiveClientIdsMock.mockReturnValue(['window-a', 'window-b']);
			runtimeTouchClientMock.mockResolvedValue(runtimeState);
			runtimeGetLeaderWindowIdMock.mockReturnValue(leader);
		}

		it('the leader adopts an orphaned quick tunnel on the api port', async () => {
			const { controller, tunnelManager } = createController('window-a');
			arrange(orphanedState());

			await getInternals(controller).syncFromRuntimeState();

			expect(tunnelManager.adoptOrphanedTunnel).toHaveBeenCalledTimes(1);
			expect(tunnelManager.adoptOrphanedTunnel).toHaveBeenCalledWith(47821);
		});

		it.each([
			{
				name: 'the ngrok provider',
				mutate: (state: RuntimeState) => {
					state.tunnelProvider = 'ngrok';
				}
			},
			{
				name: 'a tunnel without a url',
				mutate: (state: RuntimeState) => {
					state.tunnel.url = null;
				}
			},
			{
				name: 'a tunnel whose owner is live',
				mutate: (state: RuntimeState) => {
					state.tunnel.ownerWindowId = 'window-b';
				}
			}
		])('does not adopt for $name', async ({ mutate }) => {
			const { controller, tunnelManager } = createController('window-a');
			const runtimeState = orphanedState();
			mutate(runtimeState);
			arrange(runtimeState);

			await getInternals(controller).syncFromRuntimeState();

			expect(tunnelManager.adoptOrphanedTunnel).not.toHaveBeenCalled();
		});

		it('the leader does not adopt a tunnel it already owns', async () => {
			const { controller, tunnelManager } = createController('window-a');
			const runtimeState = orphanedState();
			runtimeState.tunnel.ownerWindowId = 'window-a';
			arrange(runtimeState, 'window-a');

			await getInternals(controller).syncFromRuntimeState();

			expect(tunnelManager.adoptOrphanedTunnel).not.toHaveBeenCalled();
		});

		it('does not adopt in a window that is not the leader', async () => {
			const { controller, tunnelManager } = createController('window-b');
			arrange(orphanedState(), 'window-a');

			await getInternals(controller).syncFromRuntimeState();

			expect(tunnelManager.adoptOrphanedTunnel).not.toHaveBeenCalled();
		});
	});

	it('leaves a healthy api alone during leader sync', async () => {
		const { controller, apiServer } = createController('window-a');
		const runtimeState = createRuntimeState(['window-a'], 47821);
		runtimeReadMock.mockReturnValue(runtimeState);
		runtimeGetLiveClientIdsMock.mockReturnValue(['window-a']);
		runtimeTouchClientMock.mockResolvedValue(runtimeState);
		runtimeGetLeaderWindowIdMock.mockReturnValue('window-a');

		await getInternals(controller).syncFromRuntimeState();

		expect(resetApiForRestartMock).not.toHaveBeenCalled();
		expect(apiServer.start).not.toHaveBeenCalled();
	});

	it('serves the cursor bridge over the socket of an api it adopted', async () => {
		const { controller, apiServer } = createController('window-a');
		const runtimeState = createRuntimeState(['window-a'], 47821);
		runtimeReadMock.mockReturnValue(runtimeState);
		runtimeGetLiveClientIdsMock.mockReturnValue(['window-a']);
		runtimeTouchClientMock.mockResolvedValue(runtimeState);
		runtimeGetLeaderWindowIdMock.mockReturnValue('window-a');
		const socket = { connected: true, close: vi.fn() };
		bridgeSocketConnectMock.mockResolvedValueOnce(socket);
		const attach = vi.fn();
		const disconnectProvider = vi.fn();
		Object.assign(controller as object, { cursorBridge: { attach, disconnectProvider } });

		await getInternals(controller).syncFromRuntimeState();
		await getInternals(controller).syncFromRuntimeState();

		expect(disconnectProvider).toHaveBeenCalled();
		expect(bridgeSocketConnectMock).toHaveBeenCalledTimes(1);
		expect(bridgeSocketConnectMock.mock.calls[0][0]).toMatch(/\.ungate\/cursor-bridge-47821\.sock$/);
		expect(attach).toHaveBeenCalledWith(socket);

		runtimeGetLeaderWindowIdMock.mockReturnValue('window-b');
		await getInternals(controller).syncFromRuntimeState();
		expect(socket.close).toHaveBeenCalledTimes(1);
		expect(apiServer.start).not.toHaveBeenCalled();
	});

	it.each([
		{ enabled: false, disconnects: 1 },
		{ enabled: true, disconnects: 0 }
	])(
		'drops the cursor session only when the user turns the provider off (enabled=$enabled)',
		async ({ enabled, disconnects }) => {
			const { controller } = createController('window-a');
			const runtimeState = createRuntimeState(['window-a']);
			runtimeState.cursorProvider.enabled = !enabled;
			runtimeReadMock.mockReturnValue(runtimeState);
			const disconnectProvider = vi.fn();
			Object.assign(controller as object, { cursorBridge: { disconnectProvider } });

			await getInternals(controller).setCursorProviderByUser(enabled);

			expect(runtimeState.cursorProvider.enabled).toBe(enabled);
			expect(disconnectProvider).toHaveBeenCalledTimes(disconnects);
		}
	);

	it.each([
		{ billingGuard: true, cancels: 2 },
		{ billingGuard: false, cancels: 0 }
	])(
		'keeps the cursor session of an enabled provider across syncs (billingGuard=$billingGuard)',
		async ({ billingGuard, cancels }) => {
			const { controller, apiServer, dashboard } = createController('window-a');
			const runtimeState = createRuntimeState(['window-a'], 47821);
			runtimeState.cursorProvider = { enabled: true, billingGuard };
			runtimeReadMock.mockReturnValue(runtimeState);
			runtimeGetLiveClientIdsMock.mockReturnValue(['window-a']);
			runtimeTouchClientMock.mockResolvedValue(runtimeState);
			runtimeGetLeaderWindowIdMock.mockReturnValue('window-a');
			apiServer.spawnedApi.mockReturnValue(true);
			const disconnectProvider = vi.fn();
			const cancelAll = vi.fn();
			Object.assign(controller as object, { cursorBridge: { disconnectProvider, cancelAll } });

			await getInternals(controller).syncFromRuntimeState();
			await getInternals(controller).syncFromRuntimeState();

			expect(dashboard.sendCursorProviderState).toHaveBeenCalledWith({ enabled: true, billingGuard });
			expect(disconnectProvider).not.toHaveBeenCalled();
			expect(cancelAll).toHaveBeenCalledTimes(cancels);
		}
	);

	it('keeps the ipc bridge of an api it spawned', async () => {
		const { controller, apiServer } = createController('window-a');
		const runtimeState = createRuntimeState(['window-a'], 47821);
		runtimeReadMock.mockReturnValue(runtimeState);
		runtimeGetLiveClientIdsMock.mockReturnValue(['window-a']);
		runtimeTouchClientMock.mockResolvedValue(runtimeState);
		runtimeGetLeaderWindowIdMock.mockReturnValue('window-a');
		apiServer.spawnedApi.mockReturnValue(true);

		await getInternals(controller).syncFromRuntimeState();

		expect(bridgeSocketConnectMock).not.toHaveBeenCalled();
	});

	it('starts the api on activate bootstrap when leader has no port', async () => {
		const { controller } = createController('window-a');
		const runtimeState = createRuntimeState(['window-a', 'window-b'], null);
		runtimeReadMock.mockReturnValue(runtimeState);
		runtimeHasLiveClientsMock.mockReturnValue(true);
		runtimeGetLiveClientIdsMock.mockReturnValue(['window-a']);
		runtimeTouchClientMock.mockResolvedValue(runtimeState);
		runtimeGetLeaderWindowIdMock.mockReturnValue('window-a');

		Object.assign(controller as object, {
			startHeartbeat: vi.fn(),
			startRuntimeSync: vi.fn()
		});

		controller.activate();

		await vi.waitFor(() => {
			expect(apiServerStartMock).toHaveBeenCalledTimes(1);
		});
	});

	it('starts a stopped api from leader sync when the port is down', async () => {
		const { controller, apiServer } = createController('window-a');
		const runtimeState = createRuntimeState(['window-a'], null);
		runtimeReadMock.mockReturnValue(runtimeState);
		runtimeGetLiveClientIdsMock.mockReturnValue(['window-a']);
		runtimeTouchClientMock.mockResolvedValue(runtimeState);
		runtimeGetLeaderWindowIdMock.mockReturnValue('window-a');

		await getInternals(controller).syncFromRuntimeState();

		expect(resetApiForRestartMock).toHaveBeenCalledTimes(1);
		expect(apiServer.start).toHaveBeenCalledTimes(1);
	});

	it('does not start api from sync while start is suppressed', async () => {
		const { controller } = createController('window-a');
		const runtimeState = createRuntimeState(['window-a'], null);
		runtimeState.api.startSuppressed = true;
		runtimeReadMock.mockReturnValue(runtimeState);
		runtimeGetLiveClientIdsMock.mockReturnValue(['window-a']);
		runtimeTouchClientMock.mockResolvedValue(runtimeState);
		runtimeGetLeaderWindowIdMock.mockReturnValue('window-a');

		await getInternals(controller).syncFromRuntimeState();

		expect(apiServerStartMock).not.toHaveBeenCalled();
	});

	it('bootstraps runtime sync immediately on activate', async () => {
		const { controller } = createController('window-a');
		const runtimeState = createRuntimeState(['window-a'], null);
		runtimeReadMock.mockReturnValue(runtimeState);
		runtimeGetLiveClientIdsMock.mockReturnValue(['window-a']);
		runtimeTouchClientMock.mockResolvedValue(runtimeState);
		runtimeGetLeaderWindowIdMock.mockReturnValue('window-a');

		Object.assign(controller as object, {
			startHeartbeat: vi.fn(),
			startRuntimeSync: vi.fn()
		});

		controller.activate();

		await vi.waitFor(() => {
			expect(apiServerStartMock).toHaveBeenCalledTimes(1);
			expect(runtimeTouchClientMock).toHaveBeenCalled();
		});
	});

	it('routes a new auto tunnel URL to the key fix', async () => {
		const { controller } = createController('window-a');
		const runtimeState = createRuntimeState(['window-a'], null);
		runtimeReadMock.mockReturnValue(runtimeState);
		runtimeGetLiveClientIdsMock.mockReturnValue(['window-a']);
		runtimeTouchClientMock.mockResolvedValue(runtimeState);
		runtimeGetLeaderWindowIdMock.mockReturnValue('window-a');

		Object.assign(controller as object, {
			startHeartbeat: vi.fn(),
			startRuntimeSync: vi.fn()
		});

		controller.activate();

		await vi.waitFor(() => {
			expect(apiServerStartMock).toHaveBeenCalledTimes(1);
		});

		const { autoTunnel } = getInternals(controller);
		await autoTunnel.setEnabledByUser(true);

		expect(enableKeyIfAutoFixOnMock).not.toHaveBeenCalled();

		await autoTunnel.onTunnelUrl('https://a.trycloudflare.com');

		expect(enableKeyIfAutoFixOnMock).toHaveBeenCalledTimes(1);
	});

	it('does not stop api when current window is not leader', () => {
		const { controller, apiServer, tunnelManager } = createController('window-b');
		const runtimeState = createRuntimeState(['window-a', 'window-b'], null);
		runtimeReadMock.mockReturnValue(runtimeState);
		runtimeHasLiveClientsMock.mockReturnValue(true);
		runtimeGetLeaderWindowIdMock.mockReturnValue('window-a');

		controller.stopBackendServices();

		expect(apiServer.stop).not.toHaveBeenCalled();
		expect(tunnelManager.stop).not.toHaveBeenCalled();
	});

	it('stops api when current window is leader', () => {
		const { controller, apiServer } = createController('window-a');
		const runtimeState = createRuntimeState(['window-a', 'window-b'], null);
		runtimeReadMock.mockReturnValue(runtimeState);
		runtimeHasLiveClientsMock.mockReturnValue(true);
		runtimeGetLeaderWindowIdMock.mockReturnValue('window-a');

		controller.stopBackendServices();

		expect(apiServer.stop).toHaveBeenCalledTimes(1);
	});

	it('stops tunnel when no live clients remain', () => {
		const { controller, tunnelManager } = createController('window-a');
		const runtimeState = createRuntimeState(['window-a'], null);
		runtimeReadMock.mockReturnValue(runtimeState);
		runtimeHasLiveClientsMock.mockReturnValue(false);
		runtimeGetLeaderWindowIdMock.mockReturnValue('window-a');

		controller.stopBackendServices();

		expect(tunnelManager.stop).toHaveBeenCalledTimes(1);
	});

	it('removes the current client from runtime state during shutdown', () => {
		const { controller } = createController('window-a');
		const runtimeState = createRuntimeState(['window-a'], null);
		runtimeReadMock.mockReturnValue(runtimeState);
		runtimeHasLiveClientsMock.mockReturnValue(false);
		runtimeGetLeaderWindowIdMock.mockReturnValue('window-a');
		runtimeRemoveClientMock.mockResolvedValue(createRuntimeState([], null));

		controller.stopBackendServices();

		expect(runtimeRemoveClientMock).toHaveBeenCalledWith('window-a');
	});

	it('touches the current client when it is missing from live clients', async () => {
		const { controller, apiServer } = createController('window-b');
		const internals = getInternals(controller);
		const runtimeState = createRuntimeState(['window-a']);
		const touchedState = createRuntimeState(['window-a', 'window-b']);
		runtimeReadMock.mockReturnValue(runtimeState);
		runtimeGetLiveClientIdsMock.mockImplementation((state) => {
			return Object.keys(state.clients);
		});
		runtimeTouchClientMock.mockResolvedValue(touchedState);
		runtimeGetLeaderWindowIdMock.mockReturnValue('window-a');

		await internals.syncFromRuntimeState();

		expect(runtimeTouchClientMock).toHaveBeenCalledWith('window-b');
		expect(apiServer.syncLeaderHealthMonitor).toHaveBeenCalledWith(false);
	});

	it('starts the api on bootstrap when the current window is the leader', async () => {
		const { controller, apiServer } = createController('window-a');
		const internals = getInternals(controller);
		const runtimeState = createRuntimeState(['window-a'], null);
		runtimeReadMock.mockReturnValue(runtimeState);
		runtimeGetLiveClientIdsMock.mockReturnValue(['window-a']);
		runtimeTouchClientMock.mockResolvedValue(runtimeState);
		runtimeGetLeaderWindowIdMock.mockReturnValue('window-a');
		apiServer.getPort.mockReturnValue(null);

		await internals.bootstrapRuntime();

		expect(apiServer.start).toHaveBeenCalledTimes(1);
	});

	it('does not start the api when the current window is not the leader', async () => {
		const { controller, apiServer } = createController('window-b');
		const internals = getInternals(controller);
		const runtimeState = createRuntimeState(['window-a', 'window-b'], null);
		runtimeReadMock.mockReturnValue(runtimeState);
		runtimeGetLiveClientIdsMock.mockReturnValue(['window-a', 'window-b']);
		runtimeGetLeaderWindowIdMock.mockReturnValue('window-a');
		apiServer.getPort.mockReturnValue(null);

		await internals.syncFromRuntimeState();

		expect(apiServer.start).not.toHaveBeenCalled();
		expect(apiServer.syncLeaderHealthMonitor).toHaveBeenCalledWith(false);
	});

	it('does not start the api when the leader already has a local port', async () => {
		const { controller, apiServer } = createController('window-a');
		const internals = getInternals(controller);
		const runtimeState = createRuntimeState(['window-a'], 4783);
		runtimeReadMock.mockReturnValue(runtimeState);
		runtimeGetLiveClientIdsMock.mockReturnValue(['window-a']);
		runtimeGetLeaderWindowIdMock.mockReturnValue('window-a');
		apiServer.getPort.mockReturnValue(4783);

		await internals.syncFromRuntimeState();

		expect(apiServer.start).not.toHaveBeenCalled();
		expect(apiServer.syncLeaderHealthMonitor).toHaveBeenCalledWith(true);
	});

	it('does not start the api on bootstrap when startup is already in progress locally', async () => {
		const { controller, apiServer } = createController('window-a');
		const internals = getInternals(controller);
		const runtimeState = createRuntimeState(['window-a'], null);
		runtimeReadMock.mockReturnValue(runtimeState);
		runtimeGetLiveClientIdsMock.mockReturnValue(['window-a']);
		runtimeTouchClientMock.mockResolvedValue(runtimeState);
		runtimeGetLeaderWindowIdMock.mockReturnValue('window-a');
		apiServer.getPort.mockReturnValue(null);
		apiServer.isStartupInProgress.mockReturnValue(true);

		await internals.bootstrapRuntime();

		expect(apiServer.start).not.toHaveBeenCalled();
	});

	it('applies shared key-fix state during runtime sync', async () => {
		const { controller, dashboard } = createController('window-a');
		const internals = getInternals(controller);
		const runtimeState = createRuntimeState(['window-a'], null);
		runtimeState.keyFix.enabled = !DEFAULT_KEY_FIX_ENABLED;
		runtimeReadMock.mockReturnValue(runtimeState);
		runtimeGetLiveClientIdsMock.mockReturnValue(['window-a']);
		runtimeGetLeaderWindowIdMock.mockReturnValue('window-a');
		const keyFix = (controller as unknown as { keyFix: { applySharedState: ReturnType<typeof vi.fn> } }).keyFix;

		await internals.syncFromRuntimeState();

		expect(keyFix.applySharedState).toHaveBeenCalledWith(!DEFAULT_KEY_FIX_ENABLED);
		expect(dashboard.sendKeyFixState).toHaveBeenCalledWith(!DEFAULT_KEY_FIX_ENABLED);
	});

	it.each([
		{ enabled: true, tip: '$(check) Key auto-fix: on' },
		{ enabled: false, tip: '$(circle-slash) Key auto-fix: off' }
	])('labels the key-fix toggle in the status bar tooltip (enabled=$enabled)', async ({ enabled, tip }) => {
		const { controller, statusBar } = createController('window-a');
		const runtimeState = createRuntimeState(['window-a'], null);
		runtimeState.keyFix.enabled = enabled;
		runtimeReadMock.mockReturnValue(runtimeState);
		runtimeGetLiveClientIdsMock.mockReturnValue(['window-a']);
		runtimeGetLeaderWindowIdMock.mockReturnValue('window-a');

		await getInternals(controller).syncFromRuntimeState();

		const tooltip = (statusBar.tooltip as unknown as { value: string }).value;

		expect(tooltip).toContain(tip);
		expect(tooltip).not.toContain('OpenAI API Key:');
	});

	it('tells the dashboard of a window that does not lead about the shared api status', async () => {
		const { controller, dashboard } = createController('window-b');
		const runtimeState = createRuntimeState(['window-a', 'window-b'], null);
		runtimeState.api.status = 'stopped';
		runtimeReadMock.mockReturnValue(runtimeState);
		runtimeGetLiveClientIdsMock.mockReturnValue(['window-a', 'window-b']);
		runtimeGetLeaderWindowIdMock.mockReturnValue('window-a');

		await getInternals(controller).syncFromRuntimeState();

		expect(dashboard.setApiStatus).toHaveBeenCalledWith('stopped');
	});

	it('tells the dashboard of the leading window about every api status change at once', () => {
		const { controller, dashboard } = createController('window-a');
		runtimeReadMock.mockReturnValue(createRuntimeState(['window-a']));
		runtimeGetLiveClientIdsMock.mockReturnValue(['window-a']);
		runtimeGetLeaderWindowIdMock.mockReturnValue('window-a');
		const internals = getInternals(controller);

		internals.handleApiServerStatusChange('stopped');
		internals.handleApiServerStatusChange('running');

		expect(dashboard.setApiStatus.mock.calls).toEqual([['stopped'], ['running']]);
	});

	it('keeps the known local port when runtime state regresses to null', async () => {
		const { controller, apiServer, dashboard } = createController('window-a');
		const internals = getInternals(controller);
		const runtimeState = createRuntimeState(['window-a'], null);
		runtimeReadMock.mockReturnValue(runtimeState);
		runtimeGetLiveClientIdsMock.mockReturnValue(['window-a']);
		runtimeGetLeaderWindowIdMock.mockReturnValue('window-a');
		apiServer.getPort.mockReturnValue(4783);

		internals.currentPort = 4783;

		await internals.syncFromRuntimeState();

		expect(dashboard.setPort).toHaveBeenCalledWith(4783);
		expect(internals.currentPort).toBe(4783);
	});

	it('uses reconciled stopped tunnel state without starting the tunnel', async () => {
		const { controller, tunnelManager, dashboard } = createController('window-a');
		const internals = getInternals(controller);
		const runtimeState = createRuntimeState(['window-a']);
		runtimeState.tunnel.status = 'running';
		runtimeState.tunnel.url = 'https://stale.trycloudflare.com';
		runtimeState.tunnel.ownerWindowId = 'dead-window';
		const reconciled = createRuntimeState(['window-a']);
		reconciled.tunnel.status = 'stopped';
		reconciled.tunnel.url = null;
		reconciled.tunnel.ownerWindowId = null;
		runtimeReadMock.mockReturnValue(runtimeState);
		runtimeGetLiveClientIdsMock.mockReturnValue(['window-a']);
		runtimeGetLeaderWindowIdMock.mockReturnValue('window-a');
		runtimeReconcileOrphanedTunnelMock.mockResolvedValue(reconciled);

		await internals.syncFromRuntimeState();

		expect(runtimeReconcileOrphanedTunnelMock).toHaveBeenCalledWith(runtimeState);
		expect(dashboard.sendTunnelState).toHaveBeenCalledWith({
			status: 'stopped',
			url: null,
			error: null,
			warning: null
		});
		expect(tunnelManager.start).not.toHaveBeenCalled();
		expect(tunnelManager.restart).not.toHaveBeenCalled();
	});

	it('shows a flagged tunnel as running with a hidden hostname and sends the ngrok domain to the dashboard', async () => {
		const { controller, dashboard, statusBar } = createController('window-a');
		const internals = getInternals(controller);
		const runtimeState = createRuntimeState(['window-a']);
		runtimeState.tunnelProvider = 'ngrok';
		runtimeState.ngrokDomain = 'api.example.com';
		runtimeState.tunnel.status = 'running';
		runtimeState.tunnel.ownerWindowId = 'window-a';
		runtimeState.tunnel.warning = 'offensive-hostname';

		runtimeReadMock.mockReturnValue(runtimeState);
		runtimeGetLiveClientIdsMock.mockReturnValue(['window-a']);
		runtimeGetLeaderWindowIdMock.mockReturnValue('window-a');

		await internals.syncFromRuntimeState();
		await Promise.resolve();

		expect(dashboard.sendTunnelState).toHaveBeenCalledWith({
			status: 'running',
			url: null,
			error: null,
			warning: 'offensive-hostname'
		});
		expect(dashboard.sendTunnelConfig).toHaveBeenCalledWith('ngrok', false, 'api.example.com');
		expect((statusBar.tooltip as unknown as { value: string }).value).toContain('hostname hidden by the word filter');
		expect((statusBar.tooltip as unknown as { value: string }).value).not.toContain('Copy URL');
	});

	it.each([
		{ windowId: 'window-a', isLeader: true },
		{ windowId: 'window-b', isLeader: false }
	])('handles a stale-owner tunnel command only as leader ($windowId)', async ({ windowId, isLeader }) => {
		const { controller, tunnelManager } = createController(windowId);
		const internals = getInternals(controller);
		const runtimeState = createRuntimeState(['window-a', 'window-b']);
		runtimeState.tunnel.status = 'running';
		runtimeState.tunnel.ownerWindowId = 'dead-window';
		const command: RuntimeCommand = {
			id: 'cmd-stop-tunnel',
			action: 'stop-tunnel',
			createdAt: Date.now(),
			originWindowId: 'window-c'
		};
		runtimeReadMock.mockReturnValue(runtimeState);
		runtimeGetLiveClientIdsMock.mockReturnValue(['window-a', 'window-b']);
		runtimeGetLeaderWindowIdMock.mockReturnValue('window-a');
		runtimePeekCommandMock.mockReturnValue(command);

		await internals.syncFromRuntimeState();

		expect(tunnelManager.stop).toHaveBeenCalledTimes(isLeader ? 1 : 0);
		expect(runtimeRemoveCommandMock.mock.calls).toEqual(isLeader ? [[command.id]] : []);
	});

	it('does not handle a tunnel command when a different live window owns the tunnel', async () => {
		const { controller, tunnelManager } = createController('window-b');
		const internals = getInternals(controller);
		const runtimeState = createRuntimeState(['window-a', 'window-b']);
		runtimeState.tunnel.status = 'running';
		runtimeState.tunnel.ownerWindowId = 'window-a';
		const command: RuntimeCommand = {
			id: 'cmd-stop-tunnel',
			action: 'stop-tunnel',
			createdAt: Date.now(),
			originWindowId: 'window-c'
		};
		runtimeReadMock.mockReturnValue(runtimeState);
		runtimeGetLiveClientIdsMock.mockReturnValue(['window-a', 'window-b']);
		runtimeGetLeaderWindowIdMock.mockReturnValue('window-a');
		runtimePeekCommandMock.mockReturnValue(command);

		await internals.syncFromRuntimeState();

		expect(tunnelManager.stop).not.toHaveBeenCalled();
		expect(runtimeRemoveCommandMock).not.toHaveBeenCalled();
	});
});
