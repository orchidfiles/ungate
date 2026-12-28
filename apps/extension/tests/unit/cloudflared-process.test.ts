import * as cp from 'node:child_process';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { CloudflaredProcess } from 'src/runtime-state/cloudflared-process';

vi.mock('node:child_process', async (importOriginal) => {
	const original = await importOriginal<typeof import('node:child_process')>();

	return { ...original, spawnSync: vi.fn(original.spawnSync) };
});

function errorWithCode(code: string): NodeJS.ErrnoException {
	const error: NodeJS.ErrnoException = new Error(code);
	error.code = code;

	return error;
}

describe('CloudflaredProcess', () => {
	const originalPlatform = process.platform;

	afterEach(() => {
		Object.defineProperty(process, 'platform', { value: originalPlatform });
		vi.restoreAllMocks();
		vi.mocked(cp.spawnSync).mockClear();
	});

	it('treats EPERM as alive and ESRCH as gone', () => {
		const kill = vi.spyOn(process, 'kill');

		kill.mockImplementationOnce(() => {
			throw errorWithCode('EPERM');
		});
		expect(CloudflaredProcess.isAlive(42)).toBe(true);

		kill.mockImplementationOnce(() => {
			throw errorWithCode('ESRCH');
		});
		expect(CloudflaredProcess.isAlive(42)).toBe(false);

		kill.mockImplementationOnce(() => true);
		expect(CloudflaredProcess.isAlive(42)).toBe(true);
		expect(kill).toHaveBeenCalledWith(42, 0);
	});

	it('rejects non-positive pids without signalling', () => {
		const kill = vi.spyOn(process, 'kill');

		expect(CloudflaredProcess.isAlive(0)).toBe(false);
		expect(CloudflaredProcess.isAlive(-1)).toBe(false);
		expect(CloudflaredProcess.isAlive(1.5)).toBe(false);
		expect(kill).not.toHaveBeenCalled();
	});

	it('does not read the command line of a dead pid', () => {
		vi.spyOn(process, 'kill').mockImplementation(() => {
			throw errorWithCode('ESRCH');
		});
		const commandOf = vi.spyOn(CloudflaredProcess, 'commandOf');

		expect(CloudflaredProcess.isRunningCommand(42, 47821)).toBe(false);
		expect(commandOf).not.toHaveBeenCalled();
	});

	it('reads a Windows command line through PowerShell CIM with a hidden window', () => {
		Object.defineProperty(process, 'platform', { value: 'win32' });
		vi.mocked(cp.spawnSync).mockReturnValueOnce({
			pid: 0,
			output: [],
			stdout: 'cloudflared.exe tunnel --url http://127.0.0.1:47821\r\n',
			stderr: '',
			status: 0,
			signal: null
		});

		expect(CloudflaredProcess.commandOf(42)).toBe('cloudflared.exe tunnel --url http://127.0.0.1:47821');
		expect(cp.spawnSync).toHaveBeenCalledWith(
			'powershell.exe',
			['-NoProfile', '-NonInteractive', '-Command', '(Get-CimInstance Win32_Process -Filter "ProcessId=42").CommandLine'],
			{ encoding: 'utf8', windowsHide: true }
		);
	});

	it('returns null when PowerShell finds no Windows process', () => {
		Object.defineProperty(process, 'platform', { value: 'win32' });
		vi.mocked(cp.spawnSync).mockReturnValueOnce({
			pid: 0,
			output: [],
			stdout: '',
			stderr: '',
			status: 0,
			signal: null
		});

		expect(CloudflaredProcess.commandOf(42)).toBeNull();
	});

	it('matches cloudflared pointed at the IPv4 origin', () => {
		const command = 'cloudflared tunnel --url http://127.0.0.1:47821 --config /dev/null';

		expect(CloudflaredProcess.servesApiPort(command, 47821)).toBe(true);
		expect(CloudflaredProcess.servesApiPort(command, 47822)).toBe(false);
	});

	it('does not match a port that is only a prefix of the tunnel port', () => {
		const command = 'cloudflared tunnel --url http://127.0.0.1:47821 --config /dev/null';

		expect(CloudflaredProcess.servesApiPort(command, 4782)).toBe(false);
		expect(CloudflaredProcess.servesApiPort(command, 47)).toBe(false);
		expect(CloudflaredProcess.servesApiPort('cloudflared tunnel --url=http://127.0.0.1:4782', 4782)).toBe(true);
	});

	it('matches any IPv4 origin when the api port has been cleared', () => {
		expect(CloudflaredProcess.servesApiPort('cloudflared tunnel --url http://127.0.0.1:47821', null)).toBe(true);
	});

	it('ignores a tunnel still aimed at localhost', () => {
		expect(CloudflaredProcess.servesApiPort('cloudflared tunnel --url http://localhost:47821', 47821)).toBe(false);
	});

	it.each(['darwin', 'win32'])('finds only the tunnels Ungate started on %s', (platform) => {
		Object.defineProperty(process, 'platform', { value: platform });
		const logPath = '/home/some user/.ungate/cloudflared.log';
		const args = 'tunnel --url http://127.0.0.1:47821 --config /dev/null --metrics 127.0.0.1:5000';
		vi.mocked(cp.spawnSync).mockReturnValueOnce({
			pid: 0,
			output: [],
			stdout: [
				`  11 /home/some user/.ungate/bin/cloudflared ${args} --logfile ${logPath}`,
				`12 "C:\\bin\\cloudflared.exe" ${args} --logfile "${logPath}"`,
				`13 cloudflared ${args}`,
				`14 cloudflared ${args} --logfile /other/cloudflared.log`,
				`15 tail -f ${logPath}`,
				''
			].join('\r\n'),
			stderr: '',
			status: 0,
			signal: null
		});

		expect(CloudflaredProcess.findByLogPath(logPath)).toEqual([11, 12]);
	});

	it('finds the tunnel serving a port on Windows through PowerShell, not ps', () => {
		Object.defineProperty(process, 'platform', { value: 'win32' });
		const command = '"C:\\bin\\cloudflared.exe" tunnel --url http://127.0.0.1:47821 --config NUL';
		vi.mocked(cp.spawnSync).mockReturnValueOnce({
			pid: 0,
			output: [],
			stdout: `11 cloudflared.exe tunnel --url http://127.0.0.1:47822\r\n12 ${command}\r\n`,
			stderr: '',
			status: 0,
			signal: null
		});

		expect(CloudflaredProcess.findServing(47821)).toEqual({ pid: 12, command });
		expect(vi.mocked(cp.spawnSync).mock.calls.map(([file]) => file)).toEqual(['powershell.exe']);
	});

	it('reads a live process command line and rejects a pid that is not cloudflared', () => {
		const command = CloudflaredProcess.commandOf(process.pid);

		expect(command && command.length > 0).toBe(true);
		expect(CloudflaredProcess.isRunningCommand(process.pid, 47821)).toBe(false);
		expect(CloudflaredProcess.commandOf(0)).toBeNull();
	});
});
