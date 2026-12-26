import * as fs from 'node:fs';

/** Emits complete lines appended to a file by a detached process. */
export class LogFileFollower {
	private timer: NodeJS.Timeout | null = null;
	private offset = 0;
	private remainder = '';

	constructor(
		private readonly filePath: string,
		private readonly intervalMs: number,
		private readonly onLine: (line: string) => void
	) {}

	/** Follows from `offset`; the current end of the file skips lines another window already published. */
	public start(offset = this.getSize()): void {
		if (this.timer) {
			return;
		}

		this.offset = offset;
		this.remainder = '';
		this.timer = setInterval(() => this.read(), this.intervalMs);
	}

	public stop(): void {
		if (!this.timer) {
			return;
		}

		clearInterval(this.timer);
		this.timer = null;
		this.read();
	}

	private read(): void {
		const size = this.getSize();

		if (size < this.offset) {
			this.offset = 0;
			this.remainder = '';
		}

		if (size === this.offset) {
			return;
		}

		const buffer = Buffer.alloc(size - this.offset);
		const file = fs.openSync(this.filePath, 'r');

		try {
			fs.readSync(file, buffer, 0, buffer.length, this.offset);
		} finally {
			fs.closeSync(file);
		}

		this.offset = size;
		const lines = (this.remainder + buffer.toString('utf8')).split('\n');
		this.remainder = lines.pop() ?? '';

		for (const line of lines) {
			if (line.trim()) {
				this.onLine(line);
			}
		}
	}

	private getSize(): number {
		return fs.statSync(this.filePath, { throwIfNoEntry: false })?.size ?? 0;
	}
}
