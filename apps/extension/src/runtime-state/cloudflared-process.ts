import * as cp from 'node:child_process';
import * as fs from 'node:fs';

import { localApiBaseUrl } from '@ungate/shared';

export interface ServingCloudflared {
	pid: number;
	command: string;
}

export class CloudflaredProcess {
	/** True when a process command is cloudflared pointed at the IPv4 API origin. */
	public static servesApiPort(command: string, port: number | null): boolean {
		if (!command.includes('cloudflared')) {
			return false;
		}

		if (port != null) {
			const origin = localApiBaseUrl(port);

			return command.split(/\s+/).some((argument) => argument === origin || argument === `--url=${origin}`);
		}

		return /http:\/\/127\.0\.0\.1:\d+/.test(command);
	}

	/**
	 * A quick tunnel already proxying the local API. `port` null matches any IPv4 origin,
	 * which is how a live tunnel is recognized after the API port has been cleared.
	 */
	public static findServing(port: number | null): ServingCloudflared | null {
		for (const candidate of this.listCommands()) {
			if (this.servesApiPort(candidate.command, port)) {
				return candidate;
			}
		}

		return null;
	}

	/**
	 * Pids of every quick tunnel Ungate started, recognized by its log file argument, so a
	 * cloudflared the user runs on their own never matches.
	 */
	public static findByLogPath(logPath: string): number[] {
		const pids: number[] = [];

		for (const { pid, command } of this.listCommands()) {
			const hasLogPath = command.includes(`--logfile ${logPath}`) || command.includes(`--logfile "${logPath}"`);

			if (hasLogPath && command.includes('cloudflared') && command.includes(' tunnel ')) {
				pids.push(pid);
			}
		}

		return pids;
	}

	public static terminate(pid: number): void {
		try {
			process.kill(pid);
		} catch {
			// The process already exited.
		}
	}

	/** Command line of one pid, or null when it has gone or the pid cannot be read. */
	public static commandOf(pid: number): string | null {
		if (!Number.isInteger(pid) || pid <= 0) {
			return null;
		}

		return this.readCommand(pid);
	}

	/** True when `pid` is still cloudflared aimed at `port` (any IPv4 origin when `port` is null). */
	public static isRunningCommand(pid: number, port: number | null): boolean {
		if (!this.isAlive(pid)) {
			return false;
		}

		const command = this.commandOf(pid);

		if (!command) {
			return false;
		}

		return this.servesApiPort(command, port);
	}

	/** Cheap liveness check by signal 0; works on every platform without spawning a process. */
	public static isAlive(pid: number): boolean {
		if (!Number.isInteger(pid) || pid <= 0) {
			return false;
		}

		try {
			process.kill(pid, 0);

			return true;
		} catch (error) {
			return typeof error === 'object' && error !== null && 'code' in error && error.code === 'EPERM';
		}
	}

	private static listCommands(): ServingCloudflared[] {
		if (process.platform === 'linux') {
			return this.listLinuxCommands();
		}

		if (process.platform === 'win32') {
			return this.listWindowsCommands();
		}

		return this.listPsCommands();
	}

	private static listWindowsCommands(): ServingCloudflared[] {
		const query =
			'Get-CimInstance Win32_Process -Filter "Name=\'cloudflared.exe\'" | ForEach-Object { "$($_.ProcessId) $($_.CommandLine)" }';
		const listed = cp.spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', query], {
			encoding: 'utf8',
			windowsHide: true
		});

		if (listed.status !== 0 || !listed.stdout) {
			return [];
		}

		return this.parseCommands(listed.stdout);
	}

	private static listLinuxCommands(): ServingCloudflared[] {
		let entries: string[];

		try {
			entries = fs.readdirSync('/proc');
		} catch {
			return [];
		}

		const commands: ServingCloudflared[] = [];

		for (const entry of entries) {
			if (!/^\d+$/.test(entry)) {
				continue;
			}

			const command = this.readCommand(Number(entry));

			if (command) {
				const serving: ServingCloudflared = { pid: Number(entry), command };
				commands.push(serving);
			}
		}

		return commands;
	}

	private static listPsCommands(): ServingCloudflared[] {
		const listed = cp.spawnSync('ps', ['-axww', '-o', 'pid=,command='], { encoding: 'utf8' });

		if (listed.status !== 0 || !listed.stdout) {
			return [];
		}

		return this.parseCommands(listed.stdout);
	}

	/** Parses lines of `<pid> <command line>`. */
	private static parseCommands(output: string): ServingCloudflared[] {
		const commands: ServingCloudflared[] = [];

		for (const line of output.split(/\r?\n/)) {
			const match = /^\s*(\d+)\s+(.*)$/.exec(line);

			if (!match) {
				continue;
			}

			const serving: ServingCloudflared = { pid: Number(match[1]), command: match[2] };
			commands.push(serving);
		}

		return commands;
	}

	private static readCommand(pid: number): string | null {
		if (process.platform === 'win32') {
			return this.readWindowsCommand(pid);
		}

		if (process.platform === 'linux') {
			try {
				const command = fs.readFileSync(`/proc/${pid}/cmdline`).toString('utf8').replaceAll('\0', ' ').trim();

				return command || null;
			} catch {
				return null;
			}
		}

		const listed = cp.spawnSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8' });

		if (listed.status !== 0 || !listed.stdout) {
			return null;
		}

		return listed.stdout.trim() || null;
	}

	/** Windows has no `ps`; the command line comes from CIM through PowerShell. */
	private static readWindowsCommand(pid: number): string | null {
		const query = `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`;
		const listed = cp.spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', query], {
			encoding: 'utf8',
			windowsHide: true
		});

		if (listed.status !== 0 || !listed.stdout) {
			return null;
		}

		return listed.stdout.trim() || null;
	}
}
