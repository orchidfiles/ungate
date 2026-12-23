import { EventEmitter } from 'node:events';

import { describe, expect, it, vi } from 'vitest';

import { CompletionStreamingGateway } from 'src/orchestration/openai';

function streamOf(chunks: string[]): ReadableStream<Uint8Array> {
	const encoder = new TextEncoder();

	return new ReadableStream<Uint8Array>({
		start(controller) {
			for (const chunk of chunks) {
				controller.enqueue(encoder.encode(chunk));
			}

			controller.close();
		}
	});
}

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

	it('observeStreamErrors passes bytes through and reports only the first error, split across chunks', async () => {
		const chunks = [
			'data: {"type":"content_block_delta","delta":{"text":"say \\"error\\" héllo"}}\n\ndata: not json "error"\n\n',
			'event: error\ndata: {"type":"error","err',
			'or":{"type":"rate_limit_error","message":"first"}}\n\n',
			'data: {"type":"error","error":{"type":"overloaded_error","message":"second"}}\n\n'
		];
		const onError = vi.fn();

		const observed = CompletionStreamingGateway.observeStreamErrors(streamOf(chunks), onError);
		const output = await new Response(observed).text();

		expect(output).toBe(chunks.join(''));
		expect(onError).toHaveBeenCalledTimes(1);
		expect(onError).toHaveBeenCalledWith({ type: 'rate_limit_error', message: 'first' });
	});

	it('observeStreamErrors reports only the first of two errors in one chunk', async () => {
		const onError = vi.fn();
		const body = streamOf([
			'data: {"type":"error","error":{"message":"first"}}\n\ndata: {"type":"error","error":{"message":"second"}}\n\n'
		]);

		await new Response(CompletionStreamingGateway.observeStreamErrors(body, onError)).text();

		expect(onError).toHaveBeenCalledTimes(1);
		expect(onError).toHaveBeenCalledWith({ message: 'first' });
	});

	it('observeStreamErrors cancels the upstream body on downstream cancel', async () => {
		const cancel = vi.fn();
		const body = new ReadableStream<Uint8Array>({ cancel });

		await CompletionStreamingGateway.observeStreamErrors(body, vi.fn()).cancel('client gone');

		expect(cancel).toHaveBeenCalledWith('client gone');
	});

	it('copyUpstreamHeaders forwards headers but skips content-encoding', () => {
		const header = vi.fn();
		const reply = { header } as { header: typeof header };
		const res = new Response(null, {
			status: 200,
			headers: {
				'content-type': 'text/plain',
				'content-encoding': 'gzip',
				'x-custom': '1'
			}
		});

		CompletionStreamingGateway.copyUpstreamHeaders(reply as never, res);

		const keys = header.mock.calls.map((c) => String(c[0]).toLowerCase());

		expect(keys).toContain('content-type');
		expect(keys).toContain('x-custom');
		expect(keys).not.toContain('content-encoding');
	});
});
