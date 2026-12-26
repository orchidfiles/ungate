import { describe, expect, it, vi } from 'vitest';

import { AnthropicSseTap } from 'src/streaming/anthropic-sse-tap';

function streamOf(chunks: string[], failure?: Error): ReadableStream<Uint8Array> {
	const encoder = new TextEncoder();
	const pending = [...chunks];

	return new ReadableStream<Uint8Array>({
		pull(controller) {
			const chunk = pending.shift();

			if (chunk !== undefined) {
				controller.enqueue(encoder.encode(chunk));
			} else if (failure) {
				controller.error(failure);
			} else {
				controller.close();
			}
		}
	});
}

describe('AnthropicSseTap', () => {
	it('passes bytes through and reports only the first error, split across chunks', async () => {
		const chunks = [
			'data: {"type":"content_block_delta","delta":{"text":"say \\"error\\" héllo"}}\n\ndata: not json "error"\n\n',
			'event: error\ndata: {"type":"error","err',
			'or":{"type":"rate_limit_error","message":"first"}}\n\n',
			'data: {"type":"error","error":{"type":"overloaded_error","message":"second"}}\n\n'
		];
		const onError = vi.fn();
		const onEnd = vi.fn();

		const output = await new Response(new AnthropicSseTap({ onError, onEnd }).observe(streamOf(chunks))).text();

		expect(output).toBe(chunks.join(''));
		expect(onError).toHaveBeenCalledTimes(1);
		expect(onError).toHaveBeenCalledWith({ type: 'rate_limit_error', message: 'first' });
		expect(onEnd).toHaveBeenCalledTimes(1);
		expect(onEnd).toHaveBeenCalledWith(expect.objectContaining({ stopReason: 'error', error: 'first' }));
	});

	it('forwards the whole stream when the error and end hooks throw', async () => {
		const chunks = ['data: {"type":"error","error":{"message":"first"}}\n\n', 'data: {"type":"message_stop"}\n\n'];
		const fail = () => {
			throw new Error('database is locked');
		};

		const output = await new Response(new AnthropicSseTap({ onError: fail, onEnd: fail }).observe(streamOf(chunks))).text();

		expect(output).toBe(chunks.join(''));
	});

	it('cancels the upstream body on downstream cancel and ends once as aborted', async () => {
		const cancel = vi.fn();
		const onEnd = vi.fn();
		const body = new ReadableStream<Uint8Array>({ cancel });

		await new AnthropicSseTap({ onEnd }).observe(body).cancel('client gone');

		expect(cancel).toHaveBeenCalledWith('client gone');
		expect(onEnd).toHaveBeenCalledTimes(1);
		expect(onEnd).toHaveBeenCalledWith(expect.objectContaining({ stopReason: 'aborted' }));
	});

	it.each([
		{ name: 'client abort', aborted: true, stopReason: 'aborted' },
		{ name: 'upstream failure', aborted: false, stopReason: 'error' }
	])('reports a failed upstream read as $stopReason after a $name', async ({ aborted, stopReason }) => {
		const controller = new AbortController();
		const onEnd = vi.fn();

		if (aborted) {
			controller.abort();
		}

		const tap = new AnthropicSseTap({ signal: controller.signal, onEnd });

		await expect(new Response(tap.observe(streamOf([], new Error('socket closed')))).text()).rejects.toThrow();
		expect(onEnd).toHaveBeenCalledTimes(1);
		expect(onEnd).toHaveBeenCalledWith(expect.objectContaining({ stopReason }));
	});

	it('collects tool names and the total length of thinking', async () => {
		const onEnd = vi.fn();
		const body = streamOf([
			'data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"abc"}}\n\n',
			'data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"de"}}\n\n',
			'data: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"t1","name":"Bash"}}\n\n',
			'data: {"type":"message_stop"}\n\n'
		]);

		await new Response(new AnthropicSseTap({ onEnd }).observe(body)).text();

		expect(onEnd).toHaveBeenCalledWith(
			expect.objectContaining({ reasoningChars: 5, toolNames: ['Bash'], firstTokenAt: expect.any(Number) })
		);
	});

	it.each([
		{ name: 'text', event: '{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi"}}' },
		{ name: 'thinking', event: '{"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"hm"}}' },
		{
			name: 'a tool call',
			event: '{"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"t1","name":"Bash"}}'
		}
	])('takes the first token time from $name', async ({ event }) => {
		const onEnd = vi.fn();

		await new Response(new AnthropicSseTap({ onEnd }).observe(streamOf([`data: ${event}\n\n`]))).text();

		expect(onEnd).toHaveBeenCalledWith(expect.objectContaining({ firstTokenAt: expect.any(Number) }));
	});

	it('does not take an opened text block for a tool call or a first token', async () => {
		const onEnd = vi.fn();
		const body = streamOf([
			'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
			'data: {"type":"message_stop"}\n\n'
		]);

		await new Response(new AnthropicSseTap({ onEnd }).observe(body)).text();

		expect(onEnd).toHaveBeenCalledWith(expect.objectContaining({ toolNames: [], firstTokenAt: null }));
	});

	it('drops an overlong line from the summary but forwards it and reads on', async () => {
		const onEnd = vi.fn();
		const chunks = [`data: ${'x'.repeat(300_000)}`, 'data: {"type":"message_stop"}\n\n'];

		const output = await new Response(new AnthropicSseTap({ onEnd }).observe(streamOf(chunks))).text();

		expect(output === chunks.join('')).toBe(true);
		expect(onEnd).toHaveBeenCalledWith(expect.objectContaining({ stopReason: 'unknown', error: null }));
	});

	it('keeps the stop reason when the client cancels after message_stop', async () => {
		const onEnd = vi.fn();
		const encoder = new TextEncoder();
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(
					encoder.encode('data: {"type":"message_delta","delta":{"stop_reason":"tool_use"}}\n\ndata: {"type":"message_stop"}\n\n')
				);
			}
		});
		const reader = new AnthropicSseTap({ onEnd }).observe(body).getReader();

		await reader.read();
		await reader.cancel('client gone');

		expect(onEnd).toHaveBeenCalledTimes(1);
		expect(onEnd).toHaveBeenCalledWith(expect.objectContaining({ stopReason: 'tool_use', error: null }));
	});

	it('reports a stream that ends before message_stop as an error', async () => {
		const onEnd = vi.fn();
		const body = streamOf(['data: {"type":"message_start","message":{"usage":{"input_tokens":3,"output_tokens":1}}}\n\n']);

		await new Response(new AnthropicSseTap({ onEnd }).observe(body)).text();

		expect(onEnd).toHaveBeenCalledWith(
			expect.objectContaining({ inputTokens: 3, stopReason: 'error', error: 'Upstream stream ended before message_stop' })
		);
	});
});
