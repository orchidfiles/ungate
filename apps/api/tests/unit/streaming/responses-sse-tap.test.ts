import { describe, expect, it, vi } from 'vitest';

import { ResponsesSseTap } from 'src/streaming/responses-sse-tap';

const encoder = new TextEncoder();
const event = (data: Record<string, unknown>) => `data: ${JSON.stringify(data)}\n\n`;
const textDelta = event({ type: 'response.output_text.delta', output_index: 0, delta: 'hi' });
const completed = event({ type: 'response.completed', response: { usage: { input_tokens: 3, output_tokens: 4 } } });

function streamOf(chunks: string[], failure?: Error): ReadableStream<Uint8Array> {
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

describe('ResponsesSseTap', () => {
	it.each(['function_call', 'custom_tool_call'])(
		'forwards a %s stream unchanged and reports the tool and usage',
		async (type) => {
			const item = { type, id: 'item', call_id: 'call', name: 'shell' };
			const body = [
				event({ type: 'response.output_item.added', output_index: 0, item }),
				event({ type: 'response.output_item.done', output_index: 0, item: { ...item, arguments: '{}', input: '{}' } }),
				completed
			].join('');
			const onEnd = vi.fn();
			const tap = new ResponsesSseTap('gpt-5.5', { onError: vi.fn(), onEnd });

			const output = await new Response(tap.observe(streamOf([body.slice(0, 50), body.slice(50)]))).text();

			expect(output).toBe(body);
			expect(onEnd).toHaveBeenCalledTimes(1);
			expect(onEnd.mock.calls[0][0]).toMatchObject({
				outcome: 'completed',
				error: null,
				state: { toolNames: ['shell'], usage: { prompt_tokens: 3, completion_tokens: 4 } }
			});
		}
	);

	it('reads a terminal event the upstream left without a blank line', async () => {
		const onEnd = vi.fn();
		const tap = new ResponsesSseTap('gpt-5.5', { onError: vi.fn(), onEnd });

		await new Response(tap.observe(streamOf([completed.trimEnd()]))).text();

		expect(onEnd.mock.calls[0][0]).toMatchObject({ outcome: 'completed', error: null });
	});

	it('cancels the upstream body when the client cancels mid-stream and ends once as aborted', async () => {
		const cancel = vi.fn();
		const onEnd = vi.fn();
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(encoder.encode(textDelta));
			},
			cancel
		});
		const reader = new ResponsesSseTap('gpt-5.5', { onError: vi.fn(), onEnd }).observe(body).getReader();

		await reader.read();
		await reader.cancel('client gone');

		expect(cancel).toHaveBeenCalledWith('client gone');
		expect(onEnd).toHaveBeenCalledTimes(1);
		expect(onEnd.mock.calls[0][0]).toMatchObject({ outcome: 'aborted', error: 'Client cancelled stream' });
	});

	it('keeps the completed outcome and usage when the client cancels after the terminal event', async () => {
		const onEnd = vi.fn();
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(encoder.encode(completed));
			}
		});
		const reader = new ResponsesSseTap('gpt-5.5', { onError: vi.fn(), onEnd }).observe(body).getReader();

		await reader.read();
		await reader.cancel('client gone');

		expect(onEnd).toHaveBeenCalledTimes(1);
		expect(onEnd.mock.calls[0][0]).toMatchObject({
			outcome: 'completed',
			error: null,
			state: { usage: { prompt_tokens: 3, completion_tokens: 4 } }
		});
	});

	it.each([
		{ name: 'client abort', aborted: true, outcome: 'aborted' },
		{ name: 'upstream failure', aborted: false, outcome: 'failed' }
	])('reports a failed upstream read as $outcome after a $name', async ({ aborted, outcome }) => {
		const controller = new AbortController();
		const onEnd = vi.fn();

		if (aborted) {
			controller.abort();
		}

		const tap = new ResponsesSseTap('gpt-5.5', { signal: controller.signal, onError: vi.fn(), onEnd });

		await expect(new Response(tap.observe(streamOf([textDelta], new Error('socket closed')))).text()).rejects.toThrow();
		expect(onEnd).toHaveBeenCalledTimes(1);
		expect(onEnd.mock.calls[0][0]).toMatchObject({ outcome });
	});

	it('reports a stream that ends without a terminal event as failed', async () => {
		const onEnd = vi.fn();
		const tap = new ResponsesSseTap('gpt-5.5', { onError: vi.fn(), onEnd });

		await new Response(tap.observe(streamOf([textDelta]))).text();

		expect(onEnd.mock.calls[0][0]).toMatchObject({ outcome: 'failed', error: 'ChatGPT stream ended before completion' });
	});

	it('forwards the whole stream when the error and end hooks throw', async () => {
		const chunks = [textDelta, event({ type: 'error', error: { message: 'boom' } })];
		const fail = () => {
			throw new Error('database is locked');
		};
		const tap = new ResponsesSseTap('gpt-5.5', { onError: fail, onEnd: fail });

		const output = await new Response(tap.observe(streamOf(chunks))).text();

		expect(output).toBe(chunks.join(''));
	});
});
