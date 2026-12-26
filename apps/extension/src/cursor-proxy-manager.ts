import * as cp from 'node:child_process';
import * as fs from 'node:fs';
import * as net from 'node:net';

import { RuntimeStateStore } from './runtime-state';
import { CloudflaredProcess } from './runtime-state/cloudflared-process';
import { config } from './runtime-state/config';
import { LogFileFollower } from './utils/log-file-follower';

import type { LogEntry, RuntimeCursorProxyState, RuntimeState } from '@ungate/shared/frontend';

/** Marks our process in the process list; the value changes with every build of the proxy. */
const processMarker = '--ungate-cursor-proxy=';

export interface CursorProxyManagerDeps {
	getScriptPath(): string;
	getRuntime(): string;
	/** Routes Cursor through the proxy. Returns the reason it could not, or null. */
	applySetting(): Promise<string | null>;
	removeSetting(): Promise<void>;
	onLog(entry: LogEntry): void;
	/** Called once when automatic restarts are exhausted. */
	onGaveUp(): void;
}

/**
 * Runs the local proxy between Cursor and its server. The process is detached, so an extension host crash or an API
 * restart does not cut Cursor off; it exits by itself when no Cursor window is left. Only the leader window acts.
 */
export class CursorProxyManager {
	private readonly follower: LogFileFollower;
	private isBusy = false;
	/** Pid this window has verified; other pids from the state file are checked by command line first. */
	private knownPid: number | null = null;
	/** When this window first saw the port of the current process open. */
	private readySince: number | null = null;
	private failures = 0;
	private nextStartAt = 0;
	private hasGivenUp = false;

	constructor(private readonly deps: CursorProxyManagerDeps) {
		this.follower = new LogFileFollower(config.paths.cursorProxyLogPath, config.cursorProxy.logFollowIntervalMs, (line) =>
			this.publishLine(line)
		);
	}

	public async setEnabledByUser(enabled: boolean): Promise<void> {
		this.resetFailures();
		await this.save({ enabled, lastError: null });
	}

	/** Called on every runtime sync tick. */
	public async reconcile(runtimeState: RuntimeState, isLeader: boolean): Promise<void> {
		if (!isLeader) {
			this.follower.stop();
			this.knownPid = null;
			this.readySince = null;

			return;
		}

		if (this.isBusy) {
			return;
		}

		this.isBusy = true;

		try {
			await this.reconcileAsLeader(runtimeState.cursorProxy);
		} finally {
			this.isBusy = false;
		}
	}

	public async restart(): Promise<void> {
		this.resetFailures();
		this.terminate(RuntimeStateStore.read().cursorProxy.pid);
		// Not `stopped`: Cursor still points at the proxy, and turning it off must remove that setting.
		await this.save({ status: 'starting', pid: null, lastError: null });
	}

	/** Stops following the log. The process stays: another window or the next start adopts it. */
	public dispose(): void {
		this.follower.stop();
	}

	private async reconcileAsLeader(state: RuntimeCursorProxyState): Promise<void> {
		if (!state.enabled) {
			// Any window can turn the proxy off and on, but the crash counters live in the leader.
			this.resetFailures();
			await this.shutDown(state);

			return;
		}

		if (this.isCurrentProcess(state.pid)) {
			this.follower.start();
			await this.checkReady(state);

			return;
		}

		await this.replaceProcess(state);
	}

	private async shutDown(state: RuntimeCursorProxyState): Promise<void> {
		if (state.pid === null && state.status === 'stopped') {
			return;
		}

		// Cursor must stop using the proxy before it goes away.
		await this.deps.removeSetting();
		this.terminate(state.pid);
		await this.save({ status: 'stopped', pid: null, lastError: null });
		this.log('info', 'Cursor proxy stopped');
	}

	private async checkReady(state: RuntimeCursorProxyState): Promise<void> {
		const isReady = await this.isPortOpen();

		if (!isReady) {
			return;
		}

		this.readySince ??= Date.now();

		if (Date.now() - this.readySince >= config.cursorProxy.stableAfterMs) {
			this.failures = 0;
		}

		const lastError = await this.deps.applySetting();

		if (state.status === 'running' && state.lastError === lastError) {
			return;
		}

		if (lastError) {
			this.log('warn', lastError);
		}

		await this.save({ status: 'running', lastError });
	}

	private async replaceProcess(state: RuntimeCursorProxyState): Promise<void> {
		if (state.pid !== null) {
			await this.forgetProcess(state.pid);
		}

		if (this.hasGivenUp || Date.now() < this.nextStartAt) {
			return;
		}

		if (this.failures > config.cursorProxy.restartDelaysMs.length) {
			this.hasGivenUp = true;
			await this.save({ status: 'error', lastError: 'The Cursor proxy keeps stopping, see its logs' });
			this.deps.onGaveUp();

			return;
		}

		const isPortTaken = await this.isPortOpen();

		if (isPortTaken) {
			await this.fail(`Port ${config.cursorProxy.port} is used by another process`);

			return;
		}

		await this.spawn();
	}

	private async forgetProcess(pid: number): Promise<void> {
		const hasCrashed = this.knownPid === pid;
		this.terminate(pid);
		await this.save({ status: 'starting', pid: null });

		if (hasCrashed) {
			this.scheduleRestart();
			this.log('warn', 'Cursor proxy exited unexpectedly');
		}
	}

	private async spawn(): Promise<void> {
		let pid: number | undefined;
		const logFile = fs.openSync(config.paths.cursorProxyLogPath, 'w');

		try {
			const child = cp.spawn(this.deps.getRuntime(), [this.deps.getScriptPath(), this.getMarker()], {
				detached: true,
				stdio: ['ignore', logFile, logFile],
				windowsHide: true
			});
			child.on('error', (error) => this.log('error', `Cursor proxy failed to start: ${error.message}`));
			child.unref();
			pid = child.pid;
		} catch (error) {
			await this.fail(`Cursor proxy failed to start: ${String(error)}`);

			return;
		} finally {
			fs.closeSync(logFile);
		}

		if (pid === undefined) {
			await this.fail('Cursor proxy failed to start');

			return;
		}

		this.knownPid = pid;
		this.follower.start(0);
		await this.save({ status: 'starting', pid, lastError: null });
		this.log('info', `Cursor proxy started, pid ${pid}`);
	}

	private async fail(message: string): Promise<void> {
		this.scheduleRestart();
		this.log('error', message);
		await this.save({ status: 'error', pid: null, lastError: message });
	}

	private scheduleRestart(): void {
		const { restartDelaysMs } = config.cursorProxy;
		this.nextStartAt = Date.now() + (restartDelaysMs[this.failures] ?? 0);
		this.failures += 1;
	}

	private resetFailures(): void {
		this.failures = 0;
		this.nextStartAt = 0;
		this.hasGivenUp = false;
	}

	/** False for a dead process, a reused pid and a proxy left by another build of the extension. */
	private isCurrentProcess(pid: number | null): boolean {
		if (pid === null || !CloudflaredProcess.isAlive(pid)) {
			return false;
		}

		if (pid === this.knownPid) {
			return true;
		}

		if (!CloudflaredProcess.commandOf(pid)?.includes(this.getMarker())) {
			return false;
		}

		this.knownPid = pid;

		return true;
	}

	private terminate(pid: number | null): void {
		this.follower.stop();
		this.knownPid = null;
		this.readySince = null;

		if (pid !== null && CloudflaredProcess.commandOf(pid)?.includes(processMarker)) {
			CloudflaredProcess.terminate(pid);
		}
	}

	private getMarker(): string {
		const modifiedAt = fs.statSync(this.deps.getScriptPath(), { throwIfNoEntry: false })?.mtimeMs ?? 0;

		return `${processMarker}${Math.round(modifiedAt)}`;
	}

	private isPortOpen(): Promise<boolean> {
		return new Promise((resolve) => {
			const socket = net.connect(config.cursorProxy.port, '127.0.0.1');
			socket.once('connect', () => {
				socket.destroy();
				resolve(true);
			});
			socket.once('error', () => resolve(false));
		});
	}

	private publishLine(line: string): void {
		try {
			const { level, message } = JSON.parse(line) as Pick<LogEntry, 'level' | 'message'>;
			this.log(level, message);
		} catch {
			// Node itself prints plain text, for example warnings and crash traces.
			this.log('warn', line);
		}
	}

	private log(level: LogEntry['level'], message: string): void {
		this.deps.onLog({ timestamp: Date.now(), level, message });
	}

	private async save(changes: Partial<RuntimeCursorProxyState>): Promise<void> {
		await RuntimeStateStore.mutate((current) => {
			current.cursorProxy = { ...current.cursorProxy, ...changes };

			return current;
		});
	}
}
