import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CursorProxySetting } from 'src/cursor-proxy-setting';
import { config } from 'src/runtime-state/config';

const mocks = vi.hoisted(() => ({
	setting: undefined as string | undefined,
	isTrusted: true,
	update: vi.fn(),
	execFile: vi.fn()
}));

vi.mock('vscode', () => ({
	ConfigurationTarget: { Global: 1 },
	workspace: {
		getConfiguration: () => ({
			inspect: () => ({ globalValue: mocks.setting }),
			update: mocks.update
		})
	}
}));

vi.mock('node:child_process', () => ({ execFile: mocks.execFile }));

describe('CursorProxySetting', () => {
	const url = `http://127.0.0.1:${config.cursorProxy.port}`;
	const originalBaseDir = config.baseDir;
	const originalPlatform = process.platform;
	let certificatePath = '';

	const setPlatform = (value: NodeJS.Platform): void => {
		Object.defineProperty(process, 'platform', { value });
	};

	beforeEach(() => {
		config.baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-proxy-setting-test-'));
		certificatePath = path.join(config.baseDir, 'cursor-proxy', 'ca.pem');
		fs.mkdirSync(path.dirname(certificatePath));
		fs.writeFileSync(certificatePath, 'certificate');
		setPlatform('darwin');
		mocks.setting = undefined;
		mocks.isTrusted = true;
		mocks.update.mockReset();
		mocks.update.mockImplementation((_name: string, value: string | undefined) => {
			mocks.setting = value;

			return Promise.resolve();
		});
		mocks.execFile.mockReset();
		mocks.execFile.mockImplementation((_file: string, _args: string[], callback: (error: Error | null) => void) => {
			callback(mocks.isTrusted ? null : new Error('CSSMERR_TP_NOT_TRUSTED'));
		});
	});

	afterEach(() => {
		vi.useRealTimers();
		setPlatform(originalPlatform);
		fs.rmSync(config.baseDir, { recursive: true, force: true });
		config.baseDir = originalBaseDir;
	});

	it('points Cursor at the proxy when the certificate is trusted', async () => {
		const problem = await new CursorProxySetting().apply();

		expect(problem).toBeNull();
		expect(mocks.update.mock.calls).toEqual([['proxy', url, 1]]);
		expect(mocks.execFile.mock.calls[0].slice(0, 2)).toEqual([
			'security',
			['verify-cert', '-c', certificatePath, '-p', 'ssl', '-l', '-L']
		]);
	});

	it('does not touch a proxy the user configured', async () => {
		mocks.setting = 'http://corporate.example:8080';
		const setting = new CursorProxySetting();
		const problem = await setting.apply();
		await setting.remove();

		expect(problem).toContain('another http.proxy');
		expect(mocks.update).not.toHaveBeenCalled();
	});

	it('reports an unsupported platform and keeps a value set by hand', async () => {
		setPlatform('linux');
		const problem = await new CursorProxySetting().apply();
		mocks.setting = url;
		const problemWithOwnValue = await new CursorProxySetting().apply();

		expect(problem).toContain('only on macOS');
		expect(problemWithOwnValue).toBeNull();
		expect(mocks.update).not.toHaveBeenCalled();
		expect(mocks.execFile).not.toHaveBeenCalled();
	});

	it('returns the trust command and does not apply an untrusted certificate', async () => {
		mocks.isTrusted = false;
		const problem = await new CursorProxySetting().apply();

		expect(problem).toContain('security add-trusted-cert');
		expect(mocks.update).not.toHaveBeenCalled();
	});

	it('removes its own value when the certificate is no longer trusted', async () => {
		mocks.setting = url;
		mocks.isTrusted = false;
		const problem = await new CursorProxySetting().apply();

		expect(problem).toContain(certificatePath);
		expect(mocks.update.mock.calls).toEqual([['proxy', undefined, 1]]);
	});

	it('checks a trusted certificate again after ten minutes or when the file changes', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		const setting = new CursorProxySetting();

		await setting.apply();
		await setting.apply();
		expect(mocks.execFile).toHaveBeenCalledTimes(1);
		expect(mocks.update).toHaveBeenCalledTimes(1);

		fs.utimesSync(certificatePath, 1, 1);
		await setting.apply();
		expect(mocks.execFile).toHaveBeenCalledTimes(2);

		vi.setSystemTime(Date.now() + 10 * 60 * 1000);
		await setting.apply();
		expect(mocks.execFile).toHaveBeenCalledTimes(3);
	});

	it('removes only its own value', async () => {
		mocks.setting = url;

		await new CursorProxySetting().remove();

		expect(mocks.update.mock.calls).toEqual([['proxy', undefined, 1]]);
	});
});
