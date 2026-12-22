import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SseKeepalive } from 'src/streaming/sse-keepalive';

describe('SseKeepalive', () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it('does nothing when the interval is zero', () => {
		const emit = vi.fn();
		const keepalive = new SseKeepalive(0, emit);

		keepalive.start();
		const timerCount = vi.getTimerCount();
		keepalive.stop();

		expect(timerCount).toBe(0);
		expect(emit).not.toHaveBeenCalled();
	});

	it('emits once per silent interval', () => {
		const emit = vi.fn();
		const keepalive = new SseKeepalive(100, emit);

		keepalive.start();
		vi.advanceTimersByTime(100);
		expect(emit).toHaveBeenCalledTimes(1);

		vi.advanceTimersByTime(100);
		expect(emit).toHaveBeenCalledTimes(2);

		keepalive.stop();
	});

	it('does not start a second timer when started twice', () => {
		const emit = vi.fn();
		const keepalive = new SseKeepalive(100, emit);

		keepalive.start();
		keepalive.start();

		expect(vi.getTimerCount()).toBe(1);
		vi.advanceTimersByTime(100);
		expect(emit).toHaveBeenCalledTimes(1);

		keepalive.stop();
	});

	it('postpones the keepalive after other output', () => {
		const emit = vi.fn();
		const keepalive = new SseKeepalive(100, emit);

		keepalive.start();
		vi.advanceTimersByTime(60);
		keepalive.touch();
		vi.advanceTimersByTime(40);
		expect(emit).not.toHaveBeenCalled();

		vi.advanceTimersByTime(100);
		expect(emit).toHaveBeenCalledTimes(1);

		keepalive.stop();
	});

	it('stops emitting after stop', () => {
		const emit = vi.fn();
		const keepalive = new SseKeepalive(100, emit);

		keepalive.start();
		keepalive.stop();
		vi.advanceTimersByTime(1_000);

		expect(emit).not.toHaveBeenCalled();
		expect(vi.getTimerCount()).toBe(0);
	});
});
