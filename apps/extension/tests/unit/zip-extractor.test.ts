import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ZipExtractor } from 'src/utils/zip-extractor';

import { ZipFixture, type ZipFixtureEntry } from './helpers/zip-fixture';

const mocks = vi.hoisted(() => ({ execFile: vi.fn() }));

vi.mock('node:child_process', async (importOriginal) => {
	const actual = await importOriginal<typeof import('node:child_process')>();

	return {
		...actual,
		execFile: (file: string, args: string[], callback: (error: Error | null) => void) => {
			mocks.execFile(file, args);
			callback(null);
		}
	};
});

const hasZipCli = (() => {
	try {
		execFileSync('zip', ['-v'], { stdio: 'ignore' });

		return true;
	} catch {
		return false;
	}
})();

describe('ZipExtractor', () => {
	const platform = process.platform;
	let directory: string;

	beforeEach(() => {
		directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ungate-zip-'));
	});

	afterEach(() => {
		Object.defineProperty(process, 'platform', { value: platform });
		mocks.execFile.mockReset();
		fs.rmSync(directory, { recursive: true, force: true });
	});

	function writeZip(entries: ZipFixtureEntry[]): string {
		const zipPath = path.join(directory, 'archive.zip');
		fs.writeFileSync(zipPath, ZipFixture.build(entries));

		return zipPath;
	}

	function writeArchive(archive: Buffer): string {
		const zipPath = path.join(directory, 'patched.zip');
		fs.writeFileSync(zipPath, archive);

		return zipPath;
	}

	function centralDirectoryStart(archive: Buffer): number {
		return archive.readUInt32LE(archive.length - 6);
	}

	async function extractOnLinux(zipPath: string): Promise<string> {
		Object.defineProperty(process, 'platform', { value: 'linux' });
		const destDir = path.join(directory, 'out');
		await ZipExtractor.extract(zipPath, destDir);

		return destDir;
	}

	it('uses Expand-Archive on Windows, which has no unzip', async () => {
		Object.defineProperty(process, 'platform', { value: 'win32' });

		await ZipExtractor.extract('C:\\stage\\a.zip', 'C:\\stage\\out');

		expect(mocks.execFile).toHaveBeenCalledWith('powershell', [
			'-NoProfile',
			'-Command',
			'Expand-Archive -LiteralPath "C:\\\\stage\\\\a.zip" -DestinationPath "C:\\\\stage\\\\out" -Force'
		]);
	});

	it('extracts stored and deflated entries without the unzip program', async () => {
		const destDir = await extractOnLinux(
			writeZip([
				{ name: 'sqlite-tools/sqlite3', data: Buffer.from('sqlite-binary') },
				{ name: 'note.txt', data: Buffer.from('hello'), method: 8 }
			])
		);

		expect(mocks.execFile).not.toHaveBeenCalled();
		expect(fs.readFileSync(path.join(destDir, 'sqlite-tools', 'sqlite3'), 'utf8')).toBe('sqlite-binary');
		expect(fs.readFileSync(path.join(destDir, 'note.txt'), 'utf8')).toBe('hello');
	});

	it('creates directory entries and honours data descriptors and extra fields', async () => {
		const destDir = await extractOnLinux(
			writeZip([
				{ name: 'empty-dir/' },
				{ name: 'tools/' },
				{
					name: 'tools/sqlite3',
					data: Buffer.from('streamed'.repeat(100)),
					method: 8,
					flags: 0x8,
					extra: Buffer.from([0x55, 0x54, 0x05, 0x00, 0x03, 0x00, 0x00, 0x00, 0x00])
				}
			])
		);

		expect(fs.statSync(path.join(destDir, 'empty-dir')).isDirectory()).toBe(true);
		expect(fs.readFileSync(path.join(destDir, 'tools', 'sqlite3'), 'utf8')).toBe('streamed'.repeat(100));
	});

	it.each(['../outside.txt', '/etc/outside.txt', 'a/../../outside.txt', 'C:/outside.txt', '..\\outside.txt'])(
		'refuses the entry %s that climbs out of the destination',
		async (name) => {
			const zipPath = writeZip([{ name, data: Buffer.from('no') }]);

			await expect(extractOnLinux(zipPath)).rejects.toThrow(/escapes the destination/);
			expect(fs.existsSync(path.join(directory, 'outside.txt'))).toBe(false);
		}
	);

	it('rejects an encrypted entry', async () => {
		const zipPath = writeZip([{ name: 'secret', data: Buffer.from('x'), flags: 0x1 }]);

		await expect(extractOnLinux(zipPath)).rejects.toThrow(/encrypted/);
	});

	it('rejects an unsupported compression method', async () => {
		const zipPath = writeZip([{ name: 'bzip', data: Buffer.from('x'), method: 12 }]);

		await expect(extractOnLinux(zipPath)).rejects.toThrow(/compression method 12/);
	});

	it('rejects a ZIP64 archive', async () => {
		const archive = ZipFixture.build([{ name: 'a', data: Buffer.from('x') }]);
		archive.writeUInt32LE(0xffffffff, archive.length - 6);
		const zipPath = path.join(directory, 'zip64.zip');
		fs.writeFileSync(zipPath, archive);

		await expect(extractOnLinux(zipPath)).rejects.toThrow(/ZIP64/);
	});

	it('rejects a CRC-32 mismatch', async () => {
		const zipPath = writeZip([{ name: 'a', data: Buffer.from('payload'), crc: 0x12345678 }]);

		await expect(extractOnLinux(zipPath)).rejects.toThrow(/CRC-32/);
	});

	it('rejects a deflated entry larger than its recorded size', async () => {
		const zipPath = writeZip([{ name: 'bomb', data: Buffer.alloc(4096), method: 8, uncompressedSize: 16 }]);

		await expect(extractOnLinux(zipPath)).rejects.toThrow(/size does not match/);
	});

	it('rejects entry data cut short by a truncated archive', async () => {
		const archive = ZipFixture.build([{ name: 'a', data: Buffer.from('0123456789') }]);
		archive.writeUInt32LE(archive.length, centralDirectoryStart(archive) + 20);

		await expect(extractOnLinux(writeArchive(archive))).rejects.toThrow(/entry data is truncated: a/);
	});

	it('rejects a central directory that lists more entries than it holds', async () => {
		const archive = ZipFixture.build([{ name: 'a', data: Buffer.from('x') }]);
		archive.writeUInt16LE(2, archive.length - 12);

		await expect(extractOnLinux(writeArchive(archive))).rejects.toThrow(/central directory is truncated/);
	});

	it('rejects a central directory entry whose name runs past the archive', async () => {
		const archive = ZipFixture.build([{ name: 'a', data: Buffer.from('x') }]);
		archive.writeUInt16LE(0xffff, centralDirectoryStart(archive) + 28);

		await expect(extractOnLinux(writeArchive(archive))).rejects.toThrow(/central directory is truncated/);
	});

	it('rejects an entry whose local header is missing', async () => {
		const archive = ZipFixture.build([{ name: 'a', data: Buffer.from('x') }]);
		archive.writeUInt32LE(1, centralDirectoryStart(archive) + 42);

		await expect(extractOnLinux(writeArchive(archive))).rejects.toThrow(/local header is missing for a/);
	});

	it('rejects an entry that records a ZIP64 size', async () => {
		const zipPath = writeZip([{ name: 'a', data: Buffer.from('x'), uncompressedSize: 0xffffffff }]);

		await expect(extractOnLinux(zipPath)).rejects.toThrow(/ZIP64/);
	});

	it.each([
		['stored', 0],
		['deflated', 8]
	])('rejects a %s entry smaller than its recorded size', async (_label, method) => {
		const zipPath = writeZip([{ name: 'a', data: Buffer.from('abc'), method, uncompressedSize: 5 }]);

		await expect(extractOnLinux(zipPath)).rejects.toThrow(/size does not match its header: a/);
	});

	it('rejects a corrupt deflate stream', async () => {
		const archive = ZipFixture.build([{ name: 'a', data: Buffer.from('payload'.repeat(10)), method: 8 }]);
		const dataStart = 30 + 'a'.length;
		archive.fill(0xff, dataStart, centralDirectoryStart(archive));

		await expect(extractOnLinux(writeArchive(archive))).rejects.toThrow(/cannot be inflated: a/);
	});

	it('extracts an empty deflated entry', async () => {
		const destDir = await extractOnLinux(writeZip([{ name: 'empty', data: Buffer.alloc(0), method: 8 }]));

		expect(fs.readFileSync(path.join(destDir, 'empty')).length).toBe(0);
	});

	it('rejects a file without an end of central directory', async () => {
		const zipPath = path.join(directory, 'garbage.zip');
		fs.writeFileSync(zipPath, Buffer.alloc(64));

		await expect(extractOnLinux(zipPath)).rejects.toThrow(/end of central directory/);
	});

	it.skipIf(!hasZipCli).each([
		['a regular archive', ['-qr'], false],
		['a stored archive', ['-qr0'], false],
		['a streamed archive with data descriptors', ['-qr'], true]
	])('extracts %s written by the zip program', async (_label, flags, streamed) => {
		const source = path.join(directory, 'src');
		const binary = Buffer.alloc(200_000);

		for (let index = 0; index < binary.length; index++) {
			binary[index] = (index * 2654435761) >>> 24;
		}

		fs.mkdirSync(path.join(source, 'sqlite-tools'), { recursive: true });
		fs.writeFileSync(path.join(source, 'sqlite-tools', 'sqlite3'), binary);
		fs.writeFileSync(path.join(source, 'sqlite-tools', 'notes.txt'), 'hello\n'.repeat(10_000));

		const zipPath = path.join(directory, 'tool.zip');

		if (streamed) {
			// Writing to stdout makes zip emit data descriptors instead of seeking back to the headers.
			fs.writeFileSync(zipPath, execFileSync('zip', [...flags, '-', 'sqlite-tools'], { cwd: source }));
		} else {
			execFileSync('zip', [...flags, zipPath, 'sqlite-tools'], { cwd: source });
		}

		const destDir = await extractOnLinux(zipPath);

		expect(fs.readFileSync(path.join(destDir, 'sqlite-tools', 'sqlite3')).equals(binary)).toBe(true);
		expect(fs.readFileSync(path.join(destDir, 'sqlite-tools', 'notes.txt'), 'utf8')).toBe('hello\n'.repeat(10_000));
	});
});
