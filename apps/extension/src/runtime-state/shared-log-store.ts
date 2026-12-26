import * as fs from 'node:fs';

import { LOG_SOURCES, type LogEntry, type LogSource } from '@ungate/shared/frontend';

import { config } from './config';

const MAX_LOG_ENTRIES_PER_SOURCE = 500;
const sharedLogPath = config.paths.sharedLogPath;

interface SharedLogRecord {
	source: LogSource;
	entry: LogEntry;
}

export class SharedLogStore {
	public static append(source: LogSource, entry: LogEntry): void {
		this.ensureDirectory();
		const record: SharedLogRecord = { source, entry };
		fs.appendFileSync(sharedLogPath, `${JSON.stringify(record)}\n`, 'utf8');
		this.trimIfNeeded();
	}

	public static clear(source: LogSource): void {
		this.ensureDirectory();

		if (!fs.existsSync(sharedLogPath)) {
			return;
		}

		const records = this.readAllRecords();
		const kept = records.filter((record) => record.source !== source);

		this.writeRecords(kept);
	}

	public static readAll(source: LogSource): LogEntry[] {
		return this.readFromDisk(source);
	}

	public static getFileSize(): number {
		this.ensureDirectory();

		if (!fs.existsSync(sharedLogPath)) {
			return 0;
		}

		return fs.statSync(sharedLogPath).size;
	}

	public static readSince(source: LogSource, byteOffset: number): { entries: LogEntry[]; nextOffset: number } {
		this.ensureDirectory();

		if (!fs.existsSync(sharedLogPath)) {
			return { entries: [], nextOffset: byteOffset };
		}

		const stat = fs.statSync(sharedLogPath);
		const nextOffset = stat.size;

		if (stat.size <= byteOffset) {
			return { entries: [], nextOffset: byteOffset };
		}

		const length = nextOffset - byteOffset;
		const buffer = Buffer.alloc(length);
		const fd = fs.openSync(sharedLogPath, 'r');

		try {
			fs.readSync(fd, buffer, 0, length, byteOffset);
		} finally {
			fs.closeSync(fd);
		}

		const entries = this.parseContent(source, buffer.toString('utf8'));

		return { entries, nextOffset };
	}

	private static readFromDisk(source: LogSource): LogEntry[] {
		this.ensureDirectory();

		if (!fs.existsSync(sharedLogPath)) {
			return [];
		}

		const content = fs.readFileSync(sharedLogPath, 'utf8');

		return this.parseContent(source, content);
	}

	private static parseContent(source: LogSource, content: string): LogEntry[] {
		const entries: LogEntry[] = [];
		const lines = content.split('\n').filter((line) => line.trim());

		for (const line of lines) {
			try {
				const record = JSON.parse(line) as SharedLogRecord;

				if (record.source === source) {
					entries.push(record.entry);
				}
			} catch {}
		}

		return entries;
	}

	private static readAllRecords(): SharedLogRecord[] {
		this.ensureDirectory();

		if (!fs.existsSync(sharedLogPath)) {
			return [];
		}

		const content = fs.readFileSync(sharedLogPath, 'utf8');
		const records: SharedLogRecord[] = [];
		const lines = content.split('\n').filter((line) => line.trim());

		for (const line of lines) {
			try {
				records.push(JSON.parse(line) as SharedLogRecord);
			} catch {}
		}

		return records;
	}

	private static writeRecords(records: SharedLogRecord[]): void {
		const content = records.map((record) => JSON.stringify(record)).join('\n');

		fs.writeFileSync(sharedLogPath, content ? `${content}\n` : '', 'utf8');
	}

	private static trimIfNeeded(): void {
		const records = this.readAllRecords();
		const kept = LOG_SOURCES.flatMap((source) =>
			records.filter((record) => record.source === source).slice(-MAX_LOG_ENTRIES_PER_SOURCE)
		);

		if (kept.length === records.length) {
			return;
		}

		this.writeRecords(kept.sort((left, right) => left.entry.timestamp - right.entry.timestamp));
	}

	private static ensureDirectory(): void {
		fs.mkdirSync(config.baseDir, { recursive: true });
	}
}
