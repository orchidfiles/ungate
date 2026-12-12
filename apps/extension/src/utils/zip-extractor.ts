import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { crc32, inflateRawSync } from 'node:zlib';

const LOCAL_FILE_HEADER = 0x04034b50;
const CENTRAL_DIRECTORY = 0x02014b50;
const END_OF_CENTRAL_DIRECTORY = 0x06054b50;
const ZIP64_MARKER = 0xffffffff;
const LOCAL_HEADER_SIZE = 30;
const CENTRAL_HEADER_SIZE = 46;
const END_OF_CENTRAL_DIRECTORY_SIZE = 22;
const MAX_COMMENT_LENGTH = 0xffff;
const FLAG_ENCRYPTED = 0x1;
const METHOD_STORED = 0;
const METHOD_DEFLATE = 8;

interface ZipEntry {
	readonly name: string;
	readonly flags: number;
	readonly method: number;
	readonly crc: number;
	readonly compressedSize: number;
	readonly uncompressedSize: number;
	readonly localOffset: number;
}

/**
 * Extracts a verified zip. Windows uses Expand-Archive; every other host reads the archive
 * in Node, so `unzip` is not required. The Node path supports stored and deflated entries,
 * checks each entry's size and CRC-32, and rejects ZIP64, encryption and paths that leave
 * `destDir`. `zlib.crc32` needs Node 22.2, which every supported Cursor (3.7+) ships. It reads and inflates synchronously, which suits the few-megabyte archives
 * Ungate installs but would block the extension host on large ones.
 */
export class ZipExtractor {
	static async extract(zipPath: string, destDir: string): Promise<void> {
		if (process.platform === 'win32') {
			const run = promisify(execFile);

			await run('powershell', [
				'-NoProfile',
				'-Command',
				`Expand-Archive -LiteralPath ${JSON.stringify(zipPath)} -DestinationPath ${JSON.stringify(destDir)} -Force`
			]);

			return;
		}

		this.extractWithNode(zipPath, destDir);
	}

	private static extractWithNode(zipPath: string, destDir: string): void {
		const archive = fs.readFileSync(zipPath);
		const root = path.resolve(destDir);

		fs.mkdirSync(root, { recursive: true });

		for (const entry of this.readEntries(archive)) {
			if (entry.name.endsWith('/')) {
				fs.mkdirSync(this.outputPath(root, entry.name), { recursive: true });
				continue;
			}

			const output = this.outputPath(root, entry.name);

			fs.mkdirSync(path.dirname(output), { recursive: true });
			fs.writeFileSync(output, this.readEntryData(archive, entry));
		}
	}

	private static readEntries(archive: Buffer): ZipEntry[] {
		const eocd = this.findEndOfCentralDirectory(archive);
		const entryCount = archive.readUInt16LE(eocd + 10);
		const directorySize = archive.readUInt32LE(eocd + 12);
		let cursor = archive.readUInt32LE(eocd + 16);

		if (directorySize === ZIP64_MARKER || cursor === ZIP64_MARKER) {
			throw new Error('ZIP64 archives are not supported');
		}

		const entries: ZipEntry[] = [];

		for (let index = 0; index < entryCount; index++) {
			if (cursor + CENTRAL_HEADER_SIZE > archive.length || archive.readUInt32LE(cursor) !== CENTRAL_DIRECTORY) {
				throw new Error('ZIP central directory is truncated');
			}

			const nameLength = archive.readUInt16LE(cursor + 28);
			const extraLength = archive.readUInt16LE(cursor + 30);
			const commentLength = archive.readUInt16LE(cursor + 32);
			const nameEnd = cursor + CENTRAL_HEADER_SIZE + nameLength;

			if (nameEnd > archive.length) {
				throw new Error('ZIP central directory is truncated');
			}

			entries.push({
				name: archive.subarray(cursor + CENTRAL_HEADER_SIZE, nameEnd).toString('utf8'),
				flags: archive.readUInt16LE(cursor + 8),
				method: archive.readUInt16LE(cursor + 10),
				crc: archive.readUInt32LE(cursor + 16),
				compressedSize: archive.readUInt32LE(cursor + 20),
				uncompressedSize: archive.readUInt32LE(cursor + 24),
				localOffset: archive.readUInt32LE(cursor + 42)
			});
			cursor = nameEnd + extraLength + commentLength;
		}

		return entries;
	}

	private static readEntryData(archive: Buffer, entry: ZipEntry): Buffer {
		const { name, compressedSize, uncompressedSize, localOffset } = entry;

		if ((entry.flags & FLAG_ENCRYPTED) !== 0) {
			throw new Error(`ZIP entry is encrypted: ${name}`);
		}

		if ([compressedSize, uncompressedSize, localOffset].includes(ZIP64_MARKER)) {
			throw new Error('ZIP64 archives are not supported');
		}

		if (localOffset + LOCAL_HEADER_SIZE > archive.length || archive.readUInt32LE(localOffset) !== LOCAL_FILE_HEADER) {
			throw new Error(`ZIP local header is missing for ${name}`);
		}

		const localNameLength = archive.readUInt16LE(localOffset + 26);
		const localExtraLength = archive.readUInt16LE(localOffset + 28);
		const dataStart = localOffset + LOCAL_HEADER_SIZE + localNameLength + localExtraLength;
		const dataEnd = dataStart + compressedSize;

		if (dataEnd > archive.length) {
			throw new Error(`ZIP entry data is truncated: ${name}`);
		}

		const bytes = this.inflate(entry, archive.subarray(dataStart, dataEnd));

		if (bytes.length !== uncompressedSize) {
			throw new Error(`ZIP entry size does not match its header: ${name}`);
		}

		if (crc32(bytes) !== entry.crc) {
			throw new Error(`ZIP entry CRC-32 does not match: ${name}`);
		}

		return bytes;
	}

	private static inflate(entry: ZipEntry, compressed: Buffer): Buffer {
		if (entry.method === METHOD_STORED) {
			return compressed;
		}

		if (entry.method === METHOD_DEFLATE) {
			try {
				// Caps memory at the recorded size; an entry that inflates beyond it is rejected, not truncated.
				return inflateRawSync(compressed, { maxOutputLength: Math.max(entry.uncompressedSize, 1) });
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE') {
					throw new Error(`ZIP entry size does not match its header: ${entry.name}`);
				}

				throw new Error(`ZIP entry cannot be inflated: ${entry.name}: ${String(error)}`);
			}
		}

		throw new Error(`ZIP compression method ${entry.method} is not supported: ${entry.name}`);
	}

	private static outputPath(root: string, name: string): string {
		const normalized = name.replaceAll('\\', '/');
		const segments = normalized.split('/');

		if (normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized) || segments.includes('..')) {
			throw new Error(`ZIP entry escapes the destination: ${name}`);
		}

		const output = path.resolve(root, ...segments.filter((segment) => segment.length > 0 && segment !== '.'));

		if (output !== root && !output.startsWith(`${root}${path.sep}`)) {
			throw new Error(`ZIP entry escapes the destination: ${name}`);
		}

		return output;
	}

	private static findEndOfCentralDirectory(archive: Buffer): number {
		const minimum = Math.max(0, archive.length - END_OF_CENTRAL_DIRECTORY_SIZE - MAX_COMMENT_LENGTH);

		for (let offset = archive.length - END_OF_CENTRAL_DIRECTORY_SIZE; offset >= minimum; offset--) {
			if (archive.readUInt32LE(offset) === END_OF_CENTRAL_DIRECTORY) {
				return offset;
			}
		}

		throw new Error('ZIP end of central directory was not found');
	}
}
