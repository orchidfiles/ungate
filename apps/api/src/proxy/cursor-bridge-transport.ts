import { EventEmitter } from 'node:events';
import { rmSync } from 'node:fs';
import { chmod, mkdir, rm } from 'node:fs/promises';
import { createServer, type Server, type Socket } from 'node:net';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import { CursorBridgeProtocol } from '@ungate/shared';
import { logger } from 'src/utils/logger';

/** How the API reaches the extension host that owns the Cursor session. */
export interface BridgeTransport {
	/** An extension is on the other end right now. */
	isConnected(): boolean;
	/** Throws when nothing is connected. */
	send(message: unknown): void;
	on(event: 'message', listener: (message: unknown) => void): unknown;
	/** The extension went away; anything it was serving will not finish. */
	on(event: 'disconnect', listener: () => void): unknown;
}

/**
 * A Unix socket for an API no extension spawned, such as a systemd service. The leader window
 * connects when it adopts the API; a newer connection replaces an older one. Messages are one
 * JSON document per line. The socket is created owner-only.
 */
export class SocketBridgeTransport extends EventEmitter implements BridgeTransport {
	private server: Server | null = null;
	private path: string | null = null;
	private socket: Socket | null = null;

	isConnected(): boolean {
		return this.socket !== null;
	}

	send(message: unknown): void {
		if (!this.socket) throw new Error('No extension is connected to the Cursor bridge');
		this.socket.write(`${JSON.stringify(message)}\n`);
	}

	/**
	 * Serves the bridge for an API on `port`, at the path the extension computes too, and removes the
	 * socket file when the process stops. A signal is re-raised after cleanup so whoever stopped the
	 * API still sees it exit by that signal. Returns the path, or null when the socket is unavailable.
	 */
	async serve(port: number): Promise<string | null> {
		const path = join(homedir(), '.ungate', CursorBridgeProtocol.getSocketName(port));

		const listening = await this.tryListen(path);

		if (!listening) {
			return null;
		}

		process.once('exit', () => this.removeSocketFile());

		for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
			process.once(signal, () => {
				void this.close().finally(() => process.kill(process.pid, signal));
			});
		}

		return path;
	}

	/** Listens at `path`, replacing a socket file a previous run left behind. */
	async listen(path: string): Promise<void> {
		await mkdir(dirname(path), { recursive: true, mode: 0o700 });
		await rm(path, { force: true });

		const server = createServer((socket) => this.adopt(socket));
		await new Promise<void>((resolve, reject) => {
			server.once('error', reject);
			server.listen(path, () => {
				server.off('error', reject);
				resolve();
			});
		});
		server.on('error', (error) => logger.warn(`[cursor] bridge socket error: ${error.message}`));
		this.server = server;
		this.path = path;
		await chmod(path, 0o600);
	}

	/**
	 * `listen` for API startup: the bridge is optional, so a socket that cannot be opened (Windows
	 * accepts only named pipes, the directory may be read-only) is logged and never stops the API.
	 */
	async tryListen(path: string): Promise<boolean> {
		try {
			await this.listen(path);

			return true;
		} catch (error) {
			logger.warn(`[cursor] bridge socket ${path} is unavailable: ${String(error)}`);
			await this.close().catch(() => undefined);

			return false;
		}
	}

	/** Stops listening and removes the socket file, so no stale `cursor-bridge-<port>.sock` outlives the API. */
	async close(): Promise<void> {
		this.socket?.destroy();
		const server = this.server;
		this.server = null;
		if (server) await new Promise((resolve) => server.close(resolve));
		this.removeSocketFile();
	}

	/** Synchronous, for `process.on('exit')` where nothing async runs. */
	removeSocketFile(): void {
		const path = this.path;
		this.path = null;
		if (path) rmSync(path, { force: true });
	}

	private adopt(socket: Socket): void {
		// The new extension cannot answer what the previous one was serving, so those calls end
		// as disconnected now, before any call can reach the new socket.
		const previous = this.socket;
		if (previous) {
			this.socket = null;
			previous.destroy();
			this.emit('disconnect');
		}
		this.socket = socket;

		let buffered = '';
		socket.setEncoding('utf8');
		socket.on('data', (chunk: string) => {
			buffered += chunk;
			let newline = buffered.indexOf('\n');
			while (newline !== -1) {
				const line = buffered.slice(0, newline);
				buffered = buffered.slice(newline + 1);
				newline = buffered.indexOf('\n');
				if (line.trim() === '') continue;
				try {
					this.emit('message', JSON.parse(line) as unknown);
				} catch {
					// A line that is not JSON is not a bridge message; the protocol ignores it like any other.
				}
			}
		});
		socket.on('error', () => socket.destroy());
		socket.on('close', () => {
			if (this.socket !== socket) return;
			this.socket = null;
			this.emit('disconnect');
		});
	}
}
