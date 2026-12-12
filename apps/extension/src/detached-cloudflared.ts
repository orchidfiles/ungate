import * as cp from 'node:child_process';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as path from 'node:path';

import { QuickTunnelMetrics } from './quick-tunnel-metrics';
import { CloudflaredProcess } from './runtime-state/cloudflared-process';
import { config } from './runtime-state/config';

export interface DetachedCloudflaredExit {
	reason: string;
}

export interface DetachedCloudflaredListener {
	onLog(line: string): void;
	onUrl(url: string): void;
	onExit(exit: DetachedCloudflaredExit): void;
}

export interface DetachedCloudflaredSpawn {
	binaryPath: string;
	origin: string;
	originPort: number;
	configArg: string;
	logPath: string;
	metricsPort?: number;
}

export interface DetachedCloudflaredAttach {
	pid: number;
	metricsPort: number;
	originPort: number;
	logPath: string;
}

const QUICK_TUNNEL_API_HOSTNAME = 'api.trycloudflare.com';

export class DetachedCloudflared {
	private currentPid: number | null = null;
	private currentMetricsPort: number | null = null;
	private originPort: number | null = null;
	private logPath: string | null = null;
	private logOffset = 0;
	private logRemainder = '';
	private urlPublished = false;
	private closed = false;
	private urlTimer: NodeJS.Timeout | null = null;
	private logTimer: NodeJS.Timeout | null = null;
	private livenessTimer: NodeJS.Timeout | null = null;
	private livenessTicks = 0;
	private urlPollStartedAt = 0;

	constructor(private readonly listener: DetachedCloudflaredListener) {}

	public getPid(): number | null {
		return this.currentPid;
	}

	public getMetricsPort(): number | null {
		return this.currentMetricsPort;
	}

	public async start(spec: DetachedCloudflaredSpawn): Promise<void> {
		let metricsPort = spec.metricsPort;
		metricsPort ??= await this.reserveLoopbackPort();

		this.currentMetricsPort = metricsPort;
		this.originPort = spec.originPort;
		this.logPath = spec.logPath;
		this.prepareLog(spec.logPath);
		this.spawnProcess(spec, metricsPort);

		if (this.closed) {
			return;
		}

		this.followLog();
		this.watchLiveness();
		this.watchUrl();
	}

	public attach(spec: DetachedCloudflaredAttach): void {
		this.currentPid = spec.pid;
		this.currentMetricsPort = spec.metricsPort;
		this.originPort = spec.originPort;
		this.logPath = spec.logPath;
		this.logOffset = this.fileSize(spec.logPath);
		this.urlPublished = true;
		this.followLog();
		this.watchLiveness();
	}

	public stop(): void {
		if (this.closed) {
			this.killPid();

			return;
		}

		this.closed = true;
		this.clearTimers();
		this.killPid();
	}

	private spawnProcess(spec: DetachedCloudflaredSpawn, metricsPort: number): void {
		let child: cp.ChildProcess;

		try {
			child = cp.spawn(
				spec.binaryPath,
				[
					'tunnel',
					'--url',
					spec.origin,
					'--config',
					spec.configArg,
					'--edge-ip-version',
					'4',
					'--metrics',
					`127.0.0.1:${metricsPort}`,
					'--logfile',
					spec.logPath
				],
				{ detached: true, stdio: 'ignore', windowsHide: true }
			);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			this.fail(`Failed to start cloudflared: ${message}`);

			return;
		}

		child.unref();
		child.on('error', (error: Error) => {
			this.fail(`Failed to start cloudflared: ${error.message}`);
		});

		if (child.pid == null) {
			this.fail('Failed to start cloudflared: no pid');

			return;
		}

		this.currentPid = child.pid;
	}

	private prepareLog(logPath: string): void {
		fs.mkdirSync(path.dirname(logPath), { recursive: true });
		fs.writeFileSync(logPath, '');
		this.logOffset = 0;
		this.logRemainder = '';
	}

	private followLog(): void {
		this.readNewLog();
		this.logTimer = setInterval(() => {
			this.readNewLog();
		}, config.tunnelManager.logFollowIntervalMs);
	}

	private watchLiveness(): void {
		this.livenessTicks = 0;
		this.livenessTimer = setInterval(() => {
			this.checkLiveness();
		}, config.tunnelManager.livenessIntervalMs);
	}

	private watchUrl(): void {
		this.urlPollStartedAt = Date.now();
		this.pollUrl();
		this.urlTimer = setInterval(() => {
			this.pollUrl();
		}, config.tunnelManager.quickTunnelPollIntervalMs);
	}

	private pollUrl(): void {
		if (this.closed || this.urlPublished || this.currentMetricsPort == null) {
			return;
		}

		if (Date.now() - this.urlPollStartedAt >= config.tunnelManager.quickTunnelReadyTimeoutMs) {
			this.fail('Timed out waiting for the quick tunnel URL');

			return;
		}

		const metricsPort = this.currentMetricsPort;

		void QuickTunnelMetrics.readHostname(metricsPort).then((hostname) => {
			if (this.closed || this.urlPublished || !hostname) {
				return;
			}

			const url = QuickTunnelMetrics.urlForHostname(hostname);

			if (QuickTunnelMetrics.hostnameOf(url) === QUICK_TUNNEL_API_HOSTNAME) {
				return;
			}

			this.urlPublished = true;

			if (this.urlTimer) {
				clearInterval(this.urlTimer);
				this.urlTimer = null;
			}

			this.listener.onUrl(url);
		});
	}

	private checkLiveness(): void {
		if (this.closed) {
			return;
		}

		if (this.processIsAlive()) {
			return;
		}

		const reason = this.urlPublished ? 'Tunnel exited unexpectedly' : 'Process exited before tunnel was ready';
		this.fail(reason);
	}

	/**
	 * Signal 0 every tick; the command line, which needs `ps` or PowerShell, only every
	 * `livenessCommandCheckEvery` ticks to catch a pid that was reused by another process.
	 */
	private processIsAlive(): boolean {
		if (this.currentPid == null || this.originPort == null) {
			return false;
		}

		if (!CloudflaredProcess.isAlive(this.currentPid)) {
			return false;
		}

		this.livenessTicks += 1;

		if (this.livenessTicks % config.tunnelManager.livenessCommandCheckEvery !== 0) {
			return true;
		}

		return CloudflaredProcess.isRunningCommand(this.currentPid, this.originPort);
	}

	private readNewLog(): void {
		if (this.closed || !this.logPath) {
			return;
		}

		let size: number;

		try {
			size = fs.statSync(this.logPath).size;
		} catch {
			return;
		}

		if (size < this.logOffset) {
			this.logOffset = 0;
			this.logRemainder = '';
		}

		if (size === this.logOffset) {
			return;
		}

		let fd: number | null = null;

		try {
			fd = fs.openSync(this.logPath, 'r');
			const length = size - this.logOffset;
			const buffer = Buffer.alloc(length);
			fs.readSync(fd, buffer, 0, length, this.logOffset);
			this.logOffset = size;
			this.emitLogText(buffer.toString('utf8'));
		} catch {
			return;
		} finally {
			if (fd != null) {
				fs.closeSync(fd);
			}
		}
	}

	private emitLogText(chunk: string): void {
		const text = this.logRemainder + chunk;
		const lines = text.split('\n');
		this.logRemainder = lines.pop() ?? '';

		for (const line of lines) {
			if (!line.trim() || this.closed) {
				continue;
			}

			this.listener.onLog(line);
		}
	}

	private fail(reason: string): void {
		if (this.closed) {
			return;
		}

		this.closed = true;
		this.clearTimers();
		this.killPid();
		this.listener.onExit({ reason });
	}

	private killPid(): void {
		if (this.currentPid == null) {
			return;
		}

		CloudflaredProcess.terminate(this.currentPid);
	}

	private clearTimers(): void {
		if (this.urlTimer) {
			clearInterval(this.urlTimer);
			this.urlTimer = null;
		}

		if (this.logTimer) {
			clearInterval(this.logTimer);
			this.logTimer = null;
		}

		if (this.livenessTimer) {
			clearInterval(this.livenessTimer);
			this.livenessTimer = null;
		}
	}

	private fileSize(logPath: string): number {
		try {
			return fs.statSync(logPath).size;
		} catch {
			return 0;
		}
	}

	/**
	 * The port is released before cloudflared binds it, so another process can take it in
	 * between. cloudflared then exits, and the retry in TunnelManager reserves a fresh port.
	 */
	private reserveLoopbackPort(): Promise<number> {
		return new Promise((resolve, reject) => {
			const server = net.createServer();

			server.once('error', reject);
			server.listen(0, '127.0.0.1', () => {
				const address = server.address();
				const port = typeof address === 'object' && address ? address.port : 0;

				server.close((error) => {
					if (error) {
						reject(error);

						return;
					}

					if (port <= 0) {
						reject(new Error('Could not reserve a metrics port'));

						return;
					}

					resolve(port);
				});
			});
		});
	}
}
