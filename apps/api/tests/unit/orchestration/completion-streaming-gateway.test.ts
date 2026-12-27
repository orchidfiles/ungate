import { EventEmitter } from 'node:events';

import { describe, expect, it, vi } from 'vitest';

import { CompletionStreamingGateway } from 'src/orchestration/openai';

function signalAfterClose(state: { writableEnded: boolean; writableFinished: boolean }): AbortSignal {
	const raw = Object.assign(new EventEmitter(), state);
	const signal = CompletionStreamingGateway.clientAbortSignal({ raw } as never);
	expect(signal.aborted).toBe(false);
	raw.emit('close');

	return signal;
}

describe('CompletionStreamingGateway', () => {
	it('clientAbortSignal aborts when the client closes before the reply finished', () => {
		const signal = signalAfterClose({ writableEnded: false, writableFinished: false });

		expect(signal.aborted).toBe(true);
		expect(signal.reason).toMatchObject({ message: 'Client closed request' });
	});

	it.each([
		{ writableEnded: true, writableFinished: false },
		{ writableEnded: false, writableFinished: true }
	])('clientAbortSignal ignores a normal close: %o', (state) => {
		expect(signalAfterClose(state).aborted).toBe(false);
	});

	it('copyUpstreamHeaders forwards headers but skips the encoding and length of the compressed body', () => {
		const header = vi.fn();
		const reply = { header } as { header: typeof header };
		const res = new Response(null, {
			status: 200,
			headers: {
				'content-type': 'text/plain',
				'content-encoding': 'gzip',
				'content-length': '81',
				'x-custom': '1'
			}
		});

		CompletionStreamingGateway.copyUpstreamHeaders(reply as never, res);

		const keys = header.mock.calls.map((c) => String(c[0]).toLowerCase());

		expect(keys).toContain('content-type');
		expect(keys).toContain('x-custom');
		expect(keys).not.toContain('content-encoding');
		expect(keys).not.toContain('content-length');
	});
});
