import { afterEach, describe, expect, it, vi } from 'vitest';

import { MiniMaxStreamHandler } from 'src/streaming/minimax-stream-handler';

const recordMock = vi.fn();

vi.mock('src/database/requests', () => ({
	Requests: {
		record: (...args: unknown[]) => recordMock(...args)
	}
}));

function createResponseWithSse(lines: string[]): Response {
	const stream = new ReadableStream<Uint8Array>({
		start(controller) {
			const encoder = new TextEncoder();
			controller.enqueue(encoder.encode(lines.join('\n') + '\n'));
			controller.close();
		}
	});

	return new Response(stream);
}

async function readStream(stream: ReadableStream): Promise<string> {
	const reader = stream.getReader();
	const decoder = new TextDecoder();
	let out = '';

	while (true) {
		const { done, value } = await reader.read();
		if (done) {
			break;
		}

		out += decoder.decode(value, { stream: true });
	}

	out += decoder.decode();

	return out;
}

describe('streaming-minimax-stream-handler', () => {
	afterEach(() => {
		recordMock.mockReset();
	});

	it('streams content, reasoning, usage and done', async () => {
		const response = createResponseWithSse([
			'data: {"choices":[{"delta":{"role":"assistant","content":"a <think>reason</think> b"},"finish_reason":null}]}',
			'data: {"choices":[{"delta":{"content":" end"},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":3,"total_tokens":13}}',
			'data: [DONE]'
		]);

		const { stream, headers } = MiniMaxStreamHandler.createStreamResponse(response, 'mm1', 'minimax-model', {
			model: 'minimax-model',
			source: 'minimax',
			startTime: Date.now(),
			reverseToolMapping: {}
		});

		expect(headers['Content-Type']).toBe('text/event-stream');
		expect(headers['x-request-id']).toBe('req_mm1');

		const output = await readStream(stream);
		expect(output).toContain('"role":"assistant"');
		expect(output).toContain('"content":"a "');
		expect(output).toContain('"reasoning_content":"reason"');
		expect(output).toContain('"finish_reason":"stop"');
		expect(output).toContain('"usage"');
		expect(output).toContain('data: [DONE]');
		expect(recordMock).toHaveBeenCalledTimes(1);
	});

	it('streams tool call deltas', async () => {
		const response = createResponseWithSse([
			'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"Read","arguments":"{\\"path\\":\\"a.ts\\"}"}}]},"finish_reason":"tool_calls"}]}',
			'data: [DONE]'
		]);

		const { stream } = MiniMaxStreamHandler.createStreamResponse(response, 'mm2', 'minimax-model', {
			model: 'minimax-model',
			source: 'minimax',
			startTime: Date.now(),
			reverseToolMapping: {}
		});

		const output = await readStream(stream);
		expect(output).toContain('"tool_calls"');
		expect(output).toContain('"id":"call_1"');
		expect(output).toContain('"finish_reason":"tool_calls"');
	});

	it.each(['{"path":"unfinished', '{"path":"complete.json"}'])(
		'marks an unexpected EOF incomplete and withholds tool arguments: %s',
		async (argumentsText) => {
			const response = createResponseWithSse([
				`data: ${JSON.stringify({
					choices: [
						{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'Write', arguments: argumentsText } }] } }
					]
				})}`
			]);
			const { stream } = MiniMaxStreamHandler.createStreamResponse(response, 'incomplete', 'minimax-model', {
				model: 'minimax-model',
				source: 'minimax',
				startTime: Date.now(),
				reverseToolMapping: {}
			});

			const output = await readStream(stream);

			expect(output).toContain('"finish_reason":"length"');
			expect(output).not.toContain('"finish_reason":"stop"');
			expect(output).not.toContain('unfinished');
			expect(output).not.toContain('complete.json');
			expect(output.match(/data: \[DONE\]/g)).toHaveLength(1);
		}
	);

	it('does not release tool arguments when the provider stops for length', async () => {
		const response = createResponseWithSse([
			'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"Write","arguments":"secret-fragment"}}]}}]}',
			'data: {"choices":[{"delta":{},"finish_reason":"length"}]}',
			'data: [DONE]'
		]);
		const { stream } = MiniMaxStreamHandler.createStreamResponse(response, 'length', 'minimax-model', {
			model: 'minimax-model',
			source: 'minimax',
			startTime: Date.now(),
			reverseToolMapping: {}
		});
		const output = await readStream(stream);

		expect(output).toContain('"finish_reason":"length"');
		expect(output).not.toContain('secret-fragment');
	});

	it('marks a stop with pending tool fragments incomplete', async () => {
		const response = createResponseWithSse([
			`data: ${JSON.stringify({
				choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'Write', arguments: '{"path":' } }] } }]
			})}`,
			'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}',
			'data: [DONE]'
		]);
		const { stream } = MiniMaxStreamHandler.createStreamResponse(response, 'stop-with-tool', 'minimax-model', {
			model: 'minimax-model',
			source: 'minimax',
			startTime: Date.now(),
			reverseToolMapping: {}
		});
		const output = await readStream(stream);
		expect(output).toContain('"finish_reason":"length"');
		expect(output).not.toContain('"finish_reason":"stop"');
		expect(output).not.toContain('tool_calls');
	});

	it('preserves fragments for parallel completed calls in order', async () => {
		const response = createResponseWithSse([
			`data: ${JSON.stringify({
				choices: [
					{
						delta: {
							tool_calls: [
								{ index: 0, id: 'a', function: { name: 'Read', arguments: '{"path":' } },
								{ index: 1, id: 'b', function: { name: 'Write', arguments: '{"path":' } }
							]
						}
					}
				]
			})}`,
			`data: ${JSON.stringify({
				choices: [
					{
						delta: {
							tool_calls: [
								{ index: 0, function: { arguments: '"a"}' } },
								{ index: 1, function: { arguments: '"b"}' } }
							]
						},
						finish_reason: 'tool_calls'
					}
				]
			})}`,
			'data: [DONE]'
		]);
		const { stream } = MiniMaxStreamHandler.createStreamResponse(response, 'parallel', 'minimax-model', {
			model: 'minimax-model',
			source: 'minimax',
			startTime: Date.now(),
			reverseToolMapping: {}
		});
		const output = await readStream(stream);

		expect(output).toContain('"id":"a"');
		expect(output).toContain('"id":"b"');
		interface ToolDelta {
			index: number;
			function?: { arguments?: string };
		}
		const chunks = output
			.split('\n')
			.filter((line) => line.startsWith('data: {'))
			.map((line) => JSON.parse(line.slice(6)) as { choices: { delta?: { tool_calls?: ToolDelta[] } }[] });
		const calls = chunks.flatMap((chunk) => chunk.choices[0]?.delta?.tool_calls ?? []);
		const args = (index: number) =>
			calls
				.filter((call) => call.index === index)
				.map((call) => call.function?.arguments ?? '')
				.join('');
		expect(args(0)).toBe('{"path":"a"}');
		expect(args(1)).toBe('{"path":"b"}');
		expect(output).toContain('"finish_reason":"tool_calls"');
	});

	it('treats a DONE marker without a finish reason as a normal stop for text', async () => {
		const response = createResponseWithSse(['data: {"choices":[{"delta":{"content":"partial"}}]}', 'data: [DONE]']);
		const { stream } = MiniMaxStreamHandler.createStreamResponse(response, 'partial', 'minimax-model', {
			model: 'minimax-model',
			source: 'minimax',
			startTime: Date.now(),
			reverseToolMapping: {}
		});
		const output = await readStream(stream);
		expect(output).toContain('partial');
		expect(output).toContain('"finish_reason":"stop"');
		expect(output.match(/data: \[DONE\]/g)).toHaveLength(1);
	});

	it('marks text without a finish reason or DONE marker incomplete', async () => {
		const response = createResponseWithSse(['data: {"choices":[{"delta":{"content":"partial"}}]}']);
		const { stream } = MiniMaxStreamHandler.createStreamResponse(response, 'partial-eof', 'minimax-model', {
			model: 'minimax-model',
			source: 'minimax',
			startTime: Date.now(),
			reverseToolMapping: {}
		});
		const output = await readStream(stream);
		expect(output).toContain('"finish_reason":"length"');
		expect(output).not.toContain('"finish_reason":"stop"');
	});

	it('withholds tool calls without a finish reason even after a DONE marker', async () => {
		const response = createResponseWithSse([
			'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"Write","arguments":"{\\"path\\":\\"x\\"}"}}]}}]}',
			'data: [DONE]'
		]);
		const { stream } = MiniMaxStreamHandler.createStreamResponse(response, 'tool-done', 'minimax-model', {
			model: 'minimax-model',
			source: 'minimax',
			startTime: Date.now(),
			reverseToolMapping: {}
		});
		const output = await readStream(stream);
		expect(output).toContain('"finish_reason":"length"');
		expect(output).not.toContain('tool_calls');
	});

	it('starts the stream with one assistant role when the upstream is silent from the start', async () => {
		const encoder = new TextEncoder();
		let upstream: ReadableStreamDefaultController<Uint8Array> | undefined;
		const response = new Response(
			new ReadableStream<Uint8Array>({
				start(controller) {
					upstream = controller;
				}
			})
		);
		const { stream } = MiniMaxStreamHandler.createStreamResponse(
			response,
			'silent-start',
			'minimax-model',
			{ model: 'minimax-model', source: 'minimax', startTime: Date.now(), reverseToolMapping: {} },
			20
		);
		const outputPromise = readStream(stream);

		await new Promise((resolve) => setTimeout(resolve, 70));
		upstream!.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"hi"},"finish_reason":"stop"}]}\ndata: [DONE]\n'));
		upstream!.close();

		const output = await outputPromise;
		expect(output.match(/"role":"assistant"/g)).toHaveLength(1);
		expect(output).toContain('"delta":{"content":""}');
		expect(output).toContain('"finish_reason":"stop"');
	});

	it('emits keepalive chunks while tool arguments are withheld', async () => {
		const encoder = new TextEncoder();
		let upstream: ReadableStreamDefaultController<Uint8Array> | undefined;
		const response = new Response(
			new ReadableStream<Uint8Array>({
				start(controller) {
					upstream = controller;
					controller.enqueue(
						encoder.encode(
							'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"Write","arguments":"{"}}]}}]}\n'
						)
					);
				}
			})
		);
		const { stream } = MiniMaxStreamHandler.createStreamResponse(
			response,
			'keepalive',
			'minimax-model',
			{ model: 'minimax-model', source: 'minimax', startTime: Date.now(), reverseToolMapping: {} },
			20
		);
		const outputPromise = readStream(stream);

		await new Promise((resolve) => setTimeout(resolve, 70));
		upstream!.enqueue(
			encoder.encode(
				'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"}"}}]},"finish_reason":"tool_calls"}]}\ndata: [DONE]\n'
			)
		);
		upstream!.close();

		const output = await outputPromise;
		const keepalives = output.split('\n').filter((line) => line.includes('"delta":{"content":""}'));
		expect(keepalives.length).toBeGreaterThanOrEqual(1);
		expect(output).toContain('"finish_reason":"tool_calls"');
	});

	it('skips keepalives while output keeps flowing and clears the timer after completion', async () => {
		const encoder = new TextEncoder();
		const flush = () => new Promise((resolve) => setImmediate(resolve));
		let upstream: ReadableStreamDefaultController<Uint8Array> | undefined;
		const response = new Response(
			new ReadableStream<Uint8Array>({
				start(controller) {
					upstream = controller;
				}
			})
		);
		const textLine = 'data: {"choices":[{"delta":{"content":"x"}}]}\n';
		vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });

		try {
			const { stream } = MiniMaxStreamHandler.createStreamResponse(
				response,
				'flowing',
				'minimax-model',
				{ model: 'minimax-model', source: 'minimax', startTime: Date.now(), reverseToolMapping: {} },
				20
			);
			const outputPromise = readStream(stream);

			upstream!.enqueue(encoder.encode(textLine));
			await flush();
			for (let i = 0; i < 5; i++) {
				await vi.advanceTimersByTimeAsync(15);
				upstream!.enqueue(encoder.encode(textLine));
				await flush();
			}
			upstream!.enqueue(encoder.encode('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\ndata: [DONE]\n'));
			upstream!.close();

			const output = await outputPromise;
			expect(output).not.toContain('"delta":{"content":""}');
			expect(output).toContain('"finish_reason":"stop"');
			expect(vi.getTimerCount()).toBe(0);
		} finally {
			vi.useRealTimers();
		}
	});

	it('finishes and cancels the upstream when DONE arrives before the connection closes', async () => {
		const upstreamCancel = vi.fn();
		const response = new Response(
			new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(
						new TextEncoder().encode('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\ndata: [DONE]\n')
					);
				},
				cancel: upstreamCancel
			})
		);
		const { stream } = MiniMaxStreamHandler.createStreamResponse(response, 'done', 'minimax-model', {
			model: 'minimax-model',
			source: 'minimax',
			startTime: Date.now(),
			reverseToolMapping: {}
		});
		const output = await readStream(stream);
		expect(output).toContain('"finish_reason":"stop"');
		expect(output.match(/data: \[DONE\]/g)).toHaveLength(1);
		expect(upstreamCancel).toHaveBeenCalledTimes(1);
	});

	it('cancels the upstream reader and does not record a cancelled request as complete', async () => {
		const upstreamCancel = vi.fn();
		const response = new Response(
			new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"hello"}}]}\n'));
				},
				cancel: upstreamCancel
			})
		);
		const { stream } = MiniMaxStreamHandler.createStreamResponse(response, 'cancel', 'minimax-model', {
			model: 'minimax-model',
			source: 'minimax',
			startTime: Date.now(),
			reverseToolMapping: {}
		});
		const reader = stream.getReader();
		await reader.read();
		await reader.cancel('client abort');

		expect(upstreamCancel).toHaveBeenCalledWith('client abort');
		expect(recordMock).not.toHaveBeenCalled();
	});

	it('allows downstream cancellation after upstream DONE without cancelling a released reader', async () => {
		let onUpstreamCancel: (() => void) | undefined;
		const upstreamCancelled = new Promise<void>((resolve) => {
			onUpstreamCancel = resolve;
		});
		const response = new Response(
			new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(
						new TextEncoder().encode('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\ndata: [DONE]\n')
					);
				},
				cancel() {
					onUpstreamCancel?.();
				}
			})
		);
		const { stream } = MiniMaxStreamHandler.createStreamResponse(response, 'done-cancel', 'minimax-model', {
			model: 'minimax-model',
			source: 'minimax',
			startTime: Date.now(),
			reverseToolMapping: {}
		});
		await upstreamCancelled;
		const reader = stream.getReader();
		await reader.read();
		await expect(reader.cancel('client closed after completion')).resolves.toBeUndefined();
	});

	it('throws when upstream response has no body', () => {
		expect(() =>
			MiniMaxStreamHandler.createStreamResponse(new Response(null), 'mm3', 'minimax-model', {
				model: 'minimax-model',
				source: 'minimax',
				startTime: Date.now(),
				reverseToolMapping: {}
			})
		).toThrowError('No response body');
	});
});
