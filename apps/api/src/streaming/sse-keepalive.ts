export class SseKeepalive {
	private timer: ReturnType<typeof setInterval> | null = null;
	private lastEmitAt = Date.now();

	constructor(
		private readonly intervalMs: number,
		private readonly emit: () => void
	) {}

	start(): void {
		if (this.intervalMs <= 0 || this.timer) {
			return;
		}

		this.lastEmitAt = Date.now();
		this.timer = setInterval(() => {
			if (Date.now() - this.lastEmitAt < this.intervalMs) {
				return;
			}

			this.emit();
			this.lastEmitAt = Date.now();
		}, this.intervalMs);
	}

	touch(): void {
		this.lastEmitAt = Date.now();
	}

	stop(): void {
		if (this.timer) {
			clearInterval(this.timer);
			this.timer = null;
		}
	}
}
