import * as fs from 'node:fs';
import * as path from 'node:path';

import * as vscode from 'vscode';

import {
	CursorBridgeProtocol,
	DEFAULT_AUTO_TUNNEL_ENABLED,
	DEFAULT_KEY_FIX_ENABLED,
	type ApiStatus as ApiLifecycleStatus,
	type DashboardPlacement,
	NgrokDomain,
	type LogEntry,
	type LogSource,
	type RuntimeCommandAction,
	type RuntimeState,
	type TunnelState
} from '@ungate/shared/frontend';

import { ApiServer } from './api-server';
import { AutoTunnel } from './auto-tunnel';
import { BridgeSocketConnector } from './cursor/bridge-socket-connector';
import { CursorBridge } from './cursor/cursor-bridge';
import { CursorDiskSession } from './cursor/cursor-disk-session';
import { CursorSession } from './cursor/cursor-session';
import { CursorTokenDecryptor } from './cursor/cursor-token-decryptor';
import { StateDbItemReader } from './cursor/state-db-item-reader';
import { CursorProxyManager } from './cursor-proxy-manager';
import { CursorProxySetting } from './cursor-proxy-setting';
import { Dashboard, type Msg } from './dashboard';
import { extensionCommands } from './extension-commands';
import { ExtensionStatusBar } from './extension-status-bar';
import { NgrokTokenStore } from './ngrok-token-store';
import { OpenAiKeyFix } from './openai-key-fix';
import { RuntimeStateStore } from './runtime-state';
import { config } from './runtime-state/config';
import { TunnelManager } from './tunnel-manager';
import { NodeResolver } from './utils/node-resolver';

import type { BridgeSocket } from './cursor/bridge-socket';

export class ExtensionController {
	private outputChannel!: vscode.OutputChannel;
	private statusBar!: vscode.StatusBarItem;
	private dashboard!: Dashboard;
	private tunnelManager!: TunnelManager;
	private apiServer!: ApiServer;
	private keyFix!: OpenAiKeyFix;
	private autoTunnel!: AutoTunnel;
	private ngrokToken!: NgrokTokenStore;
	private cursorBridge!: CursorBridge;
	private cursorProxy!: CursorProxyManager;
	/** The bridge socket of an API this window adopted; null while it serves a spawned child or nothing. */
	private adoptedBridge: { port: number; socket: BridgeSocket } | null = null;
	private adoptingBridge = false;
	private lastBridgeSocketError: string | null = null;
	private currentPort: number | null = null;
	private lastApiStatus: ApiLifecycleStatus | null = null;
	private currentTunnelState: TunnelState = { status: 'stopped', url: null, error: null };
	private readonly windowId = `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
	private heartbeatTimer: NodeJS.Timeout | null = null;
	private syncTimer: NodeJS.Timeout | null = null;
	private runtimeStateWatcher: vscode.FileSystemWatcher | null = null;
	private runtimeStateSyncDebounce: NodeJS.Timeout | null = null;
	private lastCommandId: string | null = null;
	private extensionHostActive = false;

	constructor(private readonly context: vscode.ExtensionContext) {}

	public activate(): void {
		this.extensionHostActive = true;
		this.outputChannel = vscode.window.createOutputChannel('Ungate');
		this.context.subscriptions.push(this.outputChannel);

		this.statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
		this.statusBar.command = extensionCommands.openDashboard;
		this.context.subscriptions.push(this.statusBar);

		this.ngrokToken = new NgrokTokenStore(this.context.secrets);
		this.dashboard = new Dashboard(this.context, (message) => {
			this.handleDashboardMessage(message);
		});
		this.context.subscriptions.push(
			vscode.window.registerWebviewViewProvider('ungate.dashboard', this.dashboard, {
				webviewOptions: { retainContextWhenHidden: true }
			})
		);
		this.keyFix = new OpenAiKeyFix(
			this.context,
			(enabled) => {
				this.dashboard.sendKeyFixState(enabled);
				this.updateStatusBar();
			},
			(message) => {
				this.log(message);
			},
			() => {
				return this.isLeaderWindow();
			}
		);

		this.autoTunnel = new AutoTunnel({
			startTunnel: (port) => {
				void this.tunnelManager.start(port).catch((err: unknown) => {
					const message = this.formatError(err);
					this.reportTunnelError(`[auto-tunnel] start failed: ${message}`, `Start failed: ${message}`);
				});
			},
			enableKeyIfAutoFixOn: () => this.keyFix.enableKeyIfAutoFixOn(),
			onStateChange: (enabled) => {
				this.dashboard.sendAutoTunnelState(enabled);
				this.updateStatusBar();
			},
			log: (message) => {
				this.log(message);
			}
		});

		this.tunnelManager = new TunnelManager(
			this.windowId,
			() => this.extensionHostActive,
			(state) => {
				this.currentTunnelState = state;
				this.dashboard.sendTunnelState(state);
				this.updateStatusBar();

				if (state.status === 'running' && state.url && !state.warning) {
					void this.autoTunnel.onTunnelUrl(state.url).catch((error: unknown) => {
						this.log(`[auto-tunnel] announce failed: ${this.formatError(error)}`);
					});
				}
			},
			(entry) => {
				this.log(`[tunnel] ${entry.message}`);
				this.dashboard.pushLog('tunnel', entry);
			},
			this.ngrokToken
		);

		this.cursorBridge = new CursorBridge({
			session: new CursorSession((vscode as unknown as { cursor?: unknown }).cursor, this.createCursorDiskSession()),
			isEnabled: () => RuntimeStateStore.read().cursorProvider.enabled,
			isBillingGuardOn: () => RuntimeStateStore.read().cursorProvider.billingGuard,
			onLog: (level, message) => {
				this.log(message);
				this.dashboard.pushLog('api', { timestamp: Date.now(), level, message });
			}
		});

		this.cursorProxy = this.createCursorProxy();

		this.apiServer = new ApiServer(this.context, {
			onChildSpawned: (child) => {
				this.cursorBridge.attach(child);
			},
			onLog: (level: LogEntry['level'], message: string) => {
				this.log(message);
				this.dashboard.pushLog('api', { timestamp: Date.now(), level, message });
			},
			onPortDetected: (port: number) => {
				this.handleApiServerPortDetected(port);
			},
			onStatusChange: (status) => {
				this.handleApiServerStatusChange(status);
			},
			isLeaderWindow: () => {
				return this.isLeaderWindow();
			},
			isExtensionHostActive: () => {
				return this.extensionHostActive;
			},
			getWindowId: () => {
				return this.windowId;
			}
		});

		const openDashboard = vscode.commands.registerCommand(extensionCommands.openDashboard, () => {
			this.dashboard.show();
		});

		const copyTunnelUrl = vscode.commands.registerCommand(extensionCommands.copyTunnelUrl, () => {
			void this.copyTunnelUrlFromCommand();
		});

		const restartTunnel = vscode.commands.registerCommand(extensionCommands.restartTunnel, () => {
			void this.restartTunnelFromStatusBar();
		});
		const toggleKeyFix = vscode.commands.registerCommand(extensionCommands.toggleKeyFix, () => {
			void this.setKeyFixByUser(!this.keyFix.isEnabled());
		});
		const toggleAutoTunnel = vscode.commands.registerCommand(extensionCommands.toggleAutoTunnel, () => {
			void this.setAutoTunnelByUser(!this.autoTunnel.isEnabled());
		});

		this.context.subscriptions.push(openDashboard, copyTunnelUrl, restartTunnel, toggleKeyFix, toggleAutoTunnel);

		this.startHeartbeat();
		this.startRuntimeSync();
		this.startRuntimeStateWatch();
		void this.bootstrapRuntime()
			.then(() => this.keyFix.activate())
			.catch((error: unknown) => {
				this.log(`[openai-key-fix] activation failed: ${this.formatError(error)}`);
			});

		this.context.subscriptions.push({
			dispose: () => {
				this.stopBackendServices();
			}
		});
	}

	public stopBackendServices(): void {
		this.extensionHostActive = false;
		void RuntimeStateStore.removeClient(this.windowId).catch(() => {});

		const disposeState = RuntimeStateStore.read();
		if (this.isLeaderWindow(disposeState)) {
			void this.apiServer.stop().catch(() => {});
		}

		if (this.heartbeatTimer) {
			clearInterval(this.heartbeatTimer);
			this.heartbeatTimer = null;
		}

		if (this.syncTimer) {
			clearInterval(this.syncTimer);
			this.syncTimer = null;
		}

		if (this.runtimeStateSyncDebounce) {
			clearTimeout(this.runtimeStateSyncDebounce);
			this.runtimeStateSyncDebounce = null;
		}

		if (this.runtimeStateWatcher) {
			this.runtimeStateWatcher.dispose();
			this.runtimeStateWatcher = null;
		}

		this.keyFix?.stop();
		this.cursorProxy?.dispose();
		this.cursorBridge?.detach();
		this.adoptedBridge?.socket.close();
		this.adoptedBridge = null;
		const stateAfterStop = RuntimeStateStore.read();
		const hasLiveClients = RuntimeStateStore.hasLiveClients(stateAfterStop);

		if (!hasLiveClients) {
			this.tunnelManager?.stop();
		}
	}

	private log(msg: string): void {
		this.outputChannel.appendLine(`[${new Date().toISOString()}] ${msg}`);
	}

	private createCursorProxy(): CursorProxyManager {
		const setting = new CursorProxySetting();

		return new CursorProxyManager({
			getScriptPath: () => {
				if (this.context.extensionMode === vscode.ExtensionMode.Development) {
					return path.join(this.context.extensionPath, '..', 'cursor-proxy', 'bundle', 'main.cjs');
				}

				return path.join(this.context.extensionPath, 'bundled', 'cursor-proxy', 'main.cjs');
			},
			getRuntime: () => NodeResolver.resolve(process.env.UNGATE_NODE_BIN),
			applySetting: () => setting.apply(),
			removeSetting: () => setting.remove(),
			onLog: (entry) => {
				this.log(`[proxy] ${entry.message}`);
				this.dashboard.pushLog('proxy', entry);
			},
			onGaveUp: () => {
				void this.askAboutBrokenCursorProxy();
			}
		});
	}

	private async askAboutBrokenCursorProxy(): Promise<void> {
		const restart = 'Restart proxy';
		const turnOff = 'Turn proxy off';
		const choice = await vscode.window.showErrorMessage(
			'The Ungate Cursor proxy keeps stopping, so Cursor cannot reach its server.',
			restart,
			turnOff
		);

		if (choice === restart) {
			this.enqueueCommand('restart-cursor-proxy');
		}

		if (choice === turnOff) {
			await this.setCursorProxyByUser(false);
		}
	}

	private async setCursorProxyByUser(enabled: boolean): Promise<void> {
		try {
			await this.cursorProxy.setEnabledByUser(enabled);
		} catch (error: unknown) {
			void vscode.window.showErrorMessage(`Could not change the Cursor proxy: ${this.formatError(error)}`);
		}

		this.dashboard.sendCursorProxyState(RuntimeStateStore.read().cursorProxy);
	}

	private async reconcileCursorProxy(runtimeState: RuntimeState): Promise<void> {
		try {
			await this.cursorProxy.reconcile(runtimeState, this.isLeaderWindow(runtimeState));
		} catch (error: unknown) {
			this.log(`[proxy] reconcile failed: ${this.formatError(error)}`);
		}
	}

	/** Fallback session source for Cursor builds that block `vscode.cursor` for extensions. */
	private createCursorDiskSession(): CursorDiskSession | null {
		const storageUri = this.context.globalStorageUri as vscode.Uri | undefined;
		if (!storageUri) return null;
		const readItem = StateDbItemReader.create();
		if (!readItem) {
			this.log('[cursor] node:sqlite unavailable; Cursor session can only come from vscode.cursor');

			return null;
		}
		const globalStorageDir = path.dirname(storageUri.fsPath);
		const decryptor = new CursorTokenDecryptor();

		return new CursorDiskSession({
			stateDbPath: path.join(globalStorageDir, 'state.vscdb'),
			storageJsonPath: path.join(globalStorageDir, 'storage.json'),
			cursorVersion: this.cursorVersion(),
			decryptToken: (value) => decryptor.decrypt(value),
			readItem
		});
	}

	/** Cursor's own version (product.json), which differs from the VS Code API version. */
	private cursorVersion(): string {
		try {
			const product = JSON.parse(fs.readFileSync(path.join(vscode.env.appRoot, 'product.json'), 'utf8')) as {
				version?: unknown;
			};

			return typeof product.version === 'string' ? product.version : vscode.version;
		} catch {
			return vscode.version;
		}
	}

	private formatError(err: unknown): string {
		if (err instanceof Error) {
			return err.message;
		}

		return String(err);
	}

	private getTunnelBaseUrl(): string | null {
		return this.currentTunnelState.url;
	}

	private getTunnelApiUrl(): string | null {
		const baseUrl = this.getTunnelBaseUrl();

		if (!baseUrl) {
			return null;
		}

		return `${baseUrl}/v1`;
	}

	private updateStatusBar(): void {
		const apiState = this.lastApiStatus ?? 'stopped';
		const tunnel = this.currentTunnelState;
		const tunnelApiUrl = this.getTunnelApiUrl();
		const keyFixEnabled = this.keyFix?.isEnabled() ?? DEFAULT_KEY_FIX_ENABLED;
		const autoTunnelEnabled = this.autoTunnel?.isEnabled() ?? DEFAULT_AUTO_TUNNEL_ENABLED;

		this.statusBar.text = ExtensionStatusBar.barText(apiState, tunnel);
		this.statusBar.tooltip = ExtensionStatusBar.createTooltip(apiState, tunnel, tunnelApiUrl, keyFixEnabled, autoTunnelEnabled);
		this.statusBar.show();
	}

	private applyApiServerStatus(state: ApiLifecycleStatus): void {
		this.lastApiStatus = state;
		this.dashboard.setApiStatus(state);
		this.updateStatusBar();
	}

	private reportTunnelError(logLine: string, dashboardMessage: string): void {
		this.log(logLine);
		this.dashboard.pushLog('tunnel', { timestamp: Date.now(), level: 'error', message: dashboardMessage });
	}

	private handleApiServerPortDetected(port: number): void {
		const isNew = this.currentPort !== port;
		this.currentPort = port;

		if (isNew) {
			this.log(`[port] detected: ${port}`);
			this.dashboard.setPort(port);
		}

		if (this.lastApiStatus === 'running') {
			const tunnelState = this.tunnelManager.getState();

			if (tunnelState.status === 'running') {
				void this.tunnelManager.restart(port).catch((err: unknown) => {
					const message = this.formatError(err);
					this.reportTunnelError(`[tunnel] restart failed after port update: ${message}`, `Restart failed: ${message}`);
				});
			}
		}
	}

	private handleApiServerStatusChange(status: ApiLifecycleStatus): void {
		if (status === 'stopped' && this.lastApiStatus === 'running') {
			this.log(`[health] port ${this.currentPort} unreachable`);
		}

		this.applyApiServerStatus(status);

		if (status === 'running') {
			void this.reconcileAutoTunnel(RuntimeStateStore.read());
		}
	}

	private async reconcileAutoTunnel(runtimeState: RuntimeState): Promise<void> {
		try {
			await this.autoTunnel.reconcile(runtimeState, {
				port: this.currentPort,
				ownsTunnel: this.shouldHandleTunnel(runtimeState)
			});
		} catch (error: unknown) {
			this.log(`[auto-tunnel] reconcile failed: ${this.formatError(error)}`);
		}
	}

	private shouldHandleTunnel(runtimeState: RuntimeState): boolean {
		const tunnelOwner = runtimeState.tunnel.ownerWindowId;
		const ownerIsLive = tunnelOwner !== null && RuntimeStateStore.getLiveClientIds(runtimeState).includes(tunnelOwner);

		return ownerIsLive ? tunnelOwner === this.windowId : this.isLeaderWindow(runtimeState);
	}

	private restartTunnelFromStatusBar(): void {
		const runtimeState = RuntimeStateStore.read();
		const runtimePort = runtimeState.api.port ?? this.currentPort;

		if (!runtimePort) {
			void vscode.window.showWarningMessage('Cannot start tunnel: API is not running yet.');

			return;
		}

		const port = runtimePort;

		this.log(`[tunnel] restart requested from status bar (port ${port})`);
		this.enqueueCommand('restart-tunnel');
	}

	private async copyTunnelUrlFromCommand(): Promise<void> {
		const url = this.getTunnelApiUrl();

		if (!url && this.currentTunnelState.warning === 'offensive-hostname') {
			void vscode.window.showWarningMessage(
				'The tunnel hostname was rejected by the word filter and is hidden. Open the Ungate dashboard for the options.'
			);

			return;
		}

		if (!url) {
			void vscode.window.showWarningMessage('No tunnel URL yet. Start the tunnel from the menu or dashboard.');

			return;
		}

		await vscode.env.clipboard.writeText(url);
		void vscode.window.showInformationMessage('Tunnel URL copied to clipboard.');
	}

	private handleDashboardMessage(message: Msg): void {
		if (message.type === 'open-external-url') {
			void vscode.env.openExternal(vscode.Uri.parse(message.url));

			return;
		}

		if (message.type === 'webview-ready') {
			this.dashboard.sendInitialState(this.tunnelManager.getState());
			this.dashboard.sendKeyFixState(this.keyFix.isEnabled());
			this.dashboard.sendAutoTunnelState(this.autoTunnel.isEnabled());
			void this.sendTunnelConfig();
			this.dashboard.sendPlacementState();
			this.dashboard.sendCursorProviderState(RuntimeStateStore.read().cursorProvider);
			this.dashboard.sendCursorProxyState(RuntimeStateStore.read().cursorProxy);

			return;
		}

		if (message.type === 'set-cursor-proxy-enabled') {
			void this.setCursorProxyByUser(message.enabled);

			return;
		}

		if (message.type === 'restart-cursor-proxy') {
			this.enqueueCommand('restart-cursor-proxy');

			return;
		}

		if (message.type === 'set-tunnel-provider') {
			void this.setTunnelProviderByUser(message.provider);

			return;
		}

		if (message.type === 'set-ngrok-auth-token') {
			void this.setNgrokAuthTokenByUser(message.token);

			return;
		}

		if (message.type === 'set-ngrok-domain') {
			void this.setNgrokDomainByUser(message.domain);

			return;
		}

		if (message.type === 'set-cursor-provider-enabled') {
			void this.setCursorProviderByUser(message.enabled);

			return;
		}

		if (message.type === 'set-cursor-billing-guard') {
			void this.setCursorBillingGuardByUser(message.enabled);

			return;
		}

		if (message.type === 'restart-server') {
			this.enqueueCommand('restart-api');

			return;
		}

		if (message.type === 'start-tunnel') {
			this.enqueueCommand('start-tunnel');

			return;
		}

		if (message.type === 'stop-tunnel') {
			this.enqueueCommand('stop-tunnel');

			return;
		}

		if (message.type === 'restart-tunnel') {
			this.enqueueCommand('restart-tunnel');

			return;
		}

		if (message.type === 'set-key-fix-enabled') {
			void this.setKeyFixByUser(message.enabled);

			return;
		}

		if (message.type === 'set-auto-tunnel-enabled') {
			void this.setAutoTunnelByUser(message.enabled);

			return;
		}

		if (message.type === 'set-dashboard-placement') {
			void this.setDashboardPlacementByUser(message.placement);

			return;
		}

		if (message.type === 'clear-logs') {
			this.dashboard.clearLogs(message.source);
			this.enqueueCommand('clear-logs', { logSource: message.source });
		}
	}

	private async setDashboardPlacementByUser(placement: DashboardPlacement): Promise<void> {
		try {
			await this.dashboard.setPlacement(placement);
		} catch (error: unknown) {
			void vscode.window.showErrorMessage(`Could not change dashboard placement: ${this.formatError(error)}`);
			this.dashboard.sendPlacementState();
		}
	}

	private async setKeyFixByUser(enabled: boolean): Promise<void> {
		try {
			await this.keyFix.setEnabledByUser(enabled);
		} catch (error: unknown) {
			void vscode.window.showErrorMessage(`OpenAI API Key auto-fix unavailable: ${this.formatError(error)}`);
			this.dashboard.sendKeyFixState(false);
			this.updateStatusBar();

			return;
		}

		this.dashboard.sendKeyFixState(enabled);
		this.updateStatusBar();
		let message = 'OpenAI API Key auto-fix disabled.';

		if (enabled) {
			message = 'OpenAI API Key auto-fix enabled.';
		}

		void vscode.window.showInformationMessage(message);
	}

	private async setAutoTunnelByUser(enabled: boolean): Promise<void> {
		try {
			await this.autoTunnel.setEnabledByUser(enabled);
		} catch (error: unknown) {
			void vscode.window.showErrorMessage(`Could not change auto tunnel: ${this.formatError(error)}`);
			this.dashboard.sendAutoTunnelState(this.autoTunnel.isEnabled());

			return;
		}

		this.dashboard.sendAutoTunnelState(enabled);
		this.updateStatusBar();
		await this.reconcileAutoTunnel(RuntimeStateStore.read());
	}

	private async setCursorProviderByUser(enabled: boolean): Promise<void> {
		try {
			await RuntimeStateStore.mutate((current) => {
				current.cursorProvider = { ...current.cursorProvider, enabled };

				return current;
			});
		} catch (error: unknown) {
			void vscode.window.showErrorMessage(`Could not change the Cursor provider: ${this.formatError(error)}`);
		}

		if (!enabled) {
			this.cursorBridge.disconnectProvider();
		}

		this.log(`[cursor] provider ${enabled ? 'connected' : 'disconnected'}`);
		this.dashboard.sendCursorProviderState(RuntimeStateStore.read().cursorProvider);
	}

	private async setCursorBillingGuardByUser(billingGuard: boolean): Promise<void> {
		if (!billingGuard) {
			const confirm = 'Allow Cursor inference';
			const choice = await vscode.window.showWarningMessage(
				'Allow Cursor inference without the billing guard?',
				{
					modal: true,
					detail:
						'Ungate cannot verify that Cursor bills these requests to your subscription only. If usage-based pricing is on for your Cursor account or team, requests may be charged. Check your Cursor billing settings before continuing.'
				},
				confirm
			);

			if (choice !== confirm) {
				this.dashboard.sendCursorProviderState(RuntimeStateStore.read().cursorProvider);

				return;
			}
		}

		try {
			await RuntimeStateStore.mutate((current) => {
				current.cursorProvider = { ...current.cursorProvider, billingGuard };

				return current;
			});
		} catch (error: unknown) {
			void vscode.window.showErrorMessage(`Could not change the Cursor billing guard: ${this.formatError(error)}`);
		}

		if (billingGuard) {
			this.cursorBridge.cancelAll();
		}

		this.log(`[cursor] billing guard ${billingGuard ? 'on' : 'off'}`);
		this.dashboard.sendCursorProviderState(RuntimeStateStore.read().cursorProvider);
	}

	private async sendTunnelConfig(runtimeState: RuntimeState = RuntimeStateStore.read()): Promise<void> {
		this.dashboard.sendTunnelConfig(runtimeState.tunnelProvider, await this.ngrokToken.isSet(), runtimeState.ngrokDomain);
	}

	private async setTunnelProviderByUser(provider: RuntimeState['tunnelProvider']): Promise<void> {
		try {
			await RuntimeStateStore.mutate((current) => {
				current.tunnelProvider = provider;

				return current;
			});
		} catch (error: unknown) {
			void vscode.window.showErrorMessage(`Could not change the tunnel provider: ${this.formatError(error)}`);
		}

		await this.sendTunnelConfig();
	}

	private async setNgrokDomainByUser(domain: string | null): Promise<void> {
		const normalized = domain === null ? null : NgrokDomain.normalize(domain);

		if (domain !== null && normalized === null) {
			void vscode.window.showErrorMessage(
				'The ngrok domain must be a hostname such as api.example.com, without https:// or a path.'
			);
			await this.sendTunnelConfig();

			return;
		}

		try {
			await RuntimeStateStore.mutate((current) => {
				current.ngrokDomain = normalized;

				return current;
			});
		} catch (error: unknown) {
			void vscode.window.showErrorMessage(`Could not save the ngrok domain: ${this.formatError(error)}`);
		}

		await this.sendTunnelConfig();
	}

	private async setNgrokAuthTokenByUser(token: string): Promise<void> {
		try {
			await this.ngrokToken.save(token);
		} catch (error: unknown) {
			void vscode.window.showErrorMessage(`Could not save the ngrok authtoken: ${this.formatError(error)}`);
		}

		await this.sendTunnelConfig();
	}

	private startHeartbeat(): void {
		void RuntimeStateStore.touchClient(this.windowId).catch(() => {});
		this.heartbeatTimer = setInterval(() => {
			void RuntimeStateStore.touchClient(this.windowId).catch(() => {});
		}, config.extensionController.heartbeatIntervalMs);
	}

	private startRuntimeSync(): void {
		this.syncTimer = setInterval(() => {
			void this.syncFromRuntimeState().catch(() => {});
		}, config.extensionController.runtimeSyncIntervalMs);
	}

	private startRuntimeStateWatch(): void {
		const stateFileName = path.basename(config.paths.stateFilePath);

		this.runtimeStateWatcher = vscode.workspace.createFileSystemWatcher(
			new vscode.RelativePattern(vscode.Uri.file(config.baseDir), stateFileName)
		);

		const scheduleSync = (): void => {
			if (this.runtimeStateSyncDebounce) {
				clearTimeout(this.runtimeStateSyncDebounce);
			}

			this.runtimeStateSyncDebounce = setTimeout(() => {
				this.runtimeStateSyncDebounce = null;
				void this.syncFromRuntimeState().catch(() => {});
			}, 100);
		};

		this.runtimeStateWatcher.onDidChange(scheduleSync);
		this.runtimeStateWatcher.onDidCreate(scheduleSync);
	}

	private async bootstrapRuntime(): Promise<void> {
		// Cursor cannot reach its server until the proxy is up, so it goes before the API and the tunnel.
		const touchedState = await RuntimeStateStore.touchClient(this.windowId);
		await this.reconcileCursorProxy(touchedState);
		const runtimeState = await RuntimeStateStore.prepareApiForBootstrap();
		this.startApiAsLeaderIfNeeded(runtimeState);
		await this.syncFromRuntimeState();
	}

	/**
	 * A detached cloudflared outlives a crashed extension host. When its URL survived
	 * reconciliation, the window that now handles tunnel commands takes it over, so Stop and
	 * Restart reach the process instead of leaving it serving the API with no owner.
	 */
	private async adoptOrphanedTunnel(runtimeState: RuntimeState): Promise<void> {
		if (runtimeState.tunnelProvider !== 'quick' || !runtimeState.tunnel.url) {
			return;
		}

		if (!RuntimeStateStore.isOrphanedTunnel(runtimeState) || !this.shouldHandleTunnel(runtimeState)) {
			return;
		}

		const port = runtimeState.api.port ?? this.currentPort;

		if (port == null) {
			return;
		}

		const adopted = await this.tunnelManager.adoptOrphanedTunnel(port);

		if (adopted) {
			this.log(`[tunnel] adopted the running quick tunnel left by a closed window (port ${port})`);
		}
	}

	private async syncFromRuntimeState(): Promise<void> {
		let runtimeState = RuntimeStateStore.read();
		const liveClientIds = RuntimeStateStore.getLiveClientIds(runtimeState);

		if (!liveClientIds.includes(this.windowId)) {
			runtimeState = await RuntimeStateStore.touchClient(this.windowId);
		}

		await this.reconcileCursorProxy(runtimeState);
		runtimeState = await RuntimeStateStore.reconcileOrphanedTunnel(RuntimeStateStore.read());
		await this.adoptOrphanedTunnel(runtimeState);
		runtimeState = await this.recoverDeadApi(runtimeState);

		await this.keyFix.applySharedState(runtimeState.keyFix.enabled);
		this.applyRuntimeState(runtimeState);
		this.apiServer.syncLeaderHealthMonitor(this.isLeaderWindow(runtimeState));
		await this.syncAdoptedBridge(runtimeState);
		this.tryHandleCommand(runtimeState);
		await this.reconcileAutoTunnel(runtimeState);
	}

	/**
	 * Serves the Cursor bridge to a running API this window did not spawn, such as the systemd
	 * service, over the socket it serves. Only the leader serves it; a window that stops leading
	 * lets go so the next leader can connect.
	 */
	private async syncAdoptedBridge(runtimeState: RuntimeState): Promise<void> {
		const port = runtimeState.api.status === 'running' ? runtimeState.api.port : null;
		const wanted = port !== null && this.isLeaderWindow(runtimeState) && !this.apiServer.spawnedApi() ? port : null;

		if (this.adoptedBridge && (this.adoptedBridge.port !== wanted || !this.adoptedBridge.socket.connected)) {
			this.adoptedBridge.socket.close();
			this.adoptedBridge = null;
		}
		if (wanted === null || this.adoptedBridge || this.adoptingBridge) return;

		const socketPath = path.join(config.baseDir, CursorBridgeProtocol.getSocketName(wanted));
		this.adoptingBridge = true;
		try {
			const socket = await BridgeSocketConnector.connect(socketPath);
			this.adoptedBridge = { port: wanted, socket };
			this.cursorBridge.attach(socket);
			this.log(`[cursor] serving the bridge to the API on port ${wanted} over ${socketPath}`);
		} catch (error) {
			// An API another window spawned keeps its bridge on that window's IPC channel and has no socket.
			if (this.lastBridgeSocketError !== socketPath) {
				this.lastBridgeSocketError = socketPath;
				this.log(`[cursor] no bridge socket for the API on port ${wanted}: ${this.formatError(error)}`);
			}
		} finally {
			this.adoptingBridge = false;
		}
	}

	private applyRuntimeState(runtimeState: RuntimeState): void {
		const resolvedPort = runtimeState.api.port ?? this.apiServer.getPort() ?? this.currentPort;

		this.currentPort = resolvedPort;
		this.lastApiStatus = runtimeState.api.status;
		this.currentTunnelState = {
			status: runtimeState.tunnel.status,
			url: runtimeState.tunnel.url,
			error: runtimeState.tunnel.lastError,
			warning: runtimeState.tunnel.warning
		};
		this.dashboard.setPort(this.currentPort);
		this.dashboard.setApiStatus(runtimeState.api.status);
		this.dashboard.sendTunnelState(this.currentTunnelState);
		this.dashboard.sendKeyFixState(this.keyFix.isEnabled());
		this.dashboard.sendAutoTunnelState(runtimeState.autoTunnel.enabled);
		void this.sendTunnelConfig(runtimeState);
		this.dashboard.sendCursorProviderState(runtimeState.cursorProvider);
		this.dashboard.sendCursorProxyState(runtimeState.cursorProxy);
		if (!runtimeState.cursorProvider.enabled) {
			this.cursorBridge?.disconnectProvider();
		} else if (runtimeState.cursorProvider.billingGuard) {
			this.cursorBridge?.cancelAll();
		}
		this.updateStatusBar();
	}

	private enqueueCommand(action: RuntimeCommandAction, payload: { port?: number; logSource?: LogSource } = {}): void {
		void RuntimeStateStore.enqueueCommand({
			id: `${Date.now()}-${Math.random().toString(16).slice(2)}`,
			action,
			createdAt: Date.now(),
			originWindowId: this.windowId,
			payload: {
				port: this.currentPort ?? undefined,
				...payload
			}
		}).catch(() => {});
	}

	private tryHandleCommand(runtimeState: RuntimeState): void {
		const command = RuntimeStateStore.peekCommand();

		if (!command) {
			return;
		}

		if (command.id === this.lastCommandId) {
			return;
		}

		if (command.originWindowId === this.windowId) {
			this.lastCommandId = command.id;
		}

		const shouldHandleTunnelCommand = this.shouldHandleTunnel(runtimeState);

		if (command.action === 'restart-api') {
			if (!this.isLeaderWindow(runtimeState)) {
				return;
			}

			void this.apiServer.restart().catch((err: unknown) => {
				this.log(`[process] restart-api failed: ${this.formatError(err)}`);
			});
			this.ackCommand(command.id);

			return;
		}

		if (command.action === 'restart-cursor-proxy') {
			if (!this.isLeaderWindow(runtimeState)) {
				return;
			}

			void this.cursorProxy.restart().catch((err: unknown) => {
				this.log(`[proxy] restart failed: ${this.formatError(err)}`);
			});
			this.ackCommand(command.id);

			return;
		}

		if (command.action === 'clear-logs') {
			const logSource = command.payload?.logSource;

			if (logSource) {
				this.dashboard.clearLogs(logSource);
			}

			this.ackCommand(command.id);

			return;
		}

		if (!shouldHandleTunnelCommand) {
			return;
		}

		if (command.action === 'start-tunnel') {
			if (this.currentPort) {
				void this.tunnelManager.start(this.currentPort).catch((err: unknown) => {
					const message = this.formatError(err);
					this.reportTunnelError(`[tunnel] start failed: ${message}`, `Start failed: ${message}`);
				});
			}

			this.ackCommand(command.id);

			return;
		}

		if (command.action === 'stop-tunnel') {
			this.tunnelManager.stop();
			this.ackCommand(command.id);

			return;
		}

		if (command.action === 'restart-tunnel') {
			const commandPort = command.payload?.port ?? this.currentPort;
			if (commandPort) {
				void this.tunnelManager.restart(commandPort).catch((err: unknown) => {
					const message = this.formatError(err);
					this.reportTunnelError(`[tunnel] restart failed: ${message}`, `Restart failed: ${message}`);
				});
			}

			this.ackCommand(command.id);
		}
	}

	private ackCommand(commandId: string): void {
		this.lastCommandId = commandId;
		void RuntimeStateStore.removeCommand(commandId).catch(() => {});
	}

	private isLeaderWindow(runtimeState?: RuntimeState): boolean {
		const state = runtimeState ?? RuntimeStateStore.read();
		const leaderWindowId = RuntimeStateStore.getLeaderWindowId(state);

		return leaderWindowId === this.windowId;
	}

	private async recoverDeadApi(runtimeState: RuntimeState): Promise<RuntimeState> {
		if (!this.isLeaderWindow(runtimeState)) {
			return runtimeState;
		}

		if (this.apiServer.getPort() !== null || this.apiServer.isStartupInProgress()) {
			return runtimeState;
		}

		const api = runtimeState.api;
		let portHealthy = false;

		if (api.port != null) {
			portHealthy = await RuntimeStateStore.isApiPortHealthy(api.port);
		}

		const needsRestart = RuntimeStateStore.staleRunningApiNeedsRestart(api, {
			now: Date.now(),
			pidAlive: RuntimeStateStore.isProcessAlive(api.pid),
			portHealthy,
			startingTimeoutMs: config.apiServer.startingStateTimeoutMs
		});

		if (!needsRestart) {
			return runtimeState;
		}

		await RuntimeStateStore.resetApiForRestart();
		const next = RuntimeStateStore.read();
		this.startApiAsLeaderIfNeeded(next);

		return next;
	}

	private startApiAsLeaderIfNeeded(runtimeState: RuntimeState): void {
		if (!this.isLeaderWindow(runtimeState)) {
			return;
		}

		if (this.apiServer.getPort() || this.apiServer.isStartupInProgress()) {
			return;
		}

		if (RuntimeStateStore.isApiStartSuppressed(runtimeState)) {
			return;
		}

		void this.apiServer.start().catch((err: unknown) => {
			const message = this.formatError(err);
			this.log(`[process] leader start failed: ${message}`);
			this.dashboard.pushLog('api', { timestamp: Date.now(), level: 'error', message });
			this.applyApiServerStatus('error');
		});
	}
}
