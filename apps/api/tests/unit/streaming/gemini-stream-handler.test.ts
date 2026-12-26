import { describe, expect, it, vi } from 'vitest';

import { OpenAiToGemini, SYNTHETIC_THOUGHT_SIGNATURE } from 'src/adapter/openai-to-gemini';
import { Requests } from 'src/database/requests';
import { GeminiStreamConverter, GeminiStreamHandler } from 'src/streaming/gemini-stream-handler';

import type { OpenAIChatRequest } from 'src/types/openai';
import type { RequestContext } from 'src/types/proxy';

vi.mock('src/database/requests', () => ({ Requests: { record: vi.fn() } }));

const sse = (payload: unknown) => `data: ${JSON.stringify(payload)}\n\n`;
const event = (parts: unknown[], extra: Record<string, unknown> = {}) =>
	sse({ response: { candidates: [{ content: { role: 'model', parts }, ...extra }] } });

function deltas(chunks: { type: string; data: Record<string, unknown> }[]) {
	return chunks.map((chunk) => (chunk.data.choices as { delta: Record<string, unknown> }[])[0].delta);
}

function body(text: string): Response {
	return new Response(
		new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new TextEncoder().encode(text));
				controller.close();
			}
		})
	);
}

describe('GeminiStreamConverter', () => {
	it('maps thought, text, and functionCall parts to reasoning, content, and tool_calls deltas', () => {
		const converter = new GeminiStreamConverter('gemini-4-carbon');
		const chunks = [
			...converter.push(event([{ thought: true, text: 'Planning.' }])),
			...converter.push(event([{ text: 'Reading ' }, { text: 'the file.' }])),
			...converter.push(
				event(
					[{ functionCall: { id: 'fc-1', name: 'Read', args: { path: 'a.ts' } } }, { functionCall: { name: 'Grep', args: {} } }],
					{
						finishReason: 'STOP'
					}
				)
			)
		];

		expect(deltas(chunks)).toEqual([
			{ role: 'assistant', reasoning_content: 'Planning.' },
			{ content: 'Reading ' },
			{ content: 'the file.' },
			{ tool_calls: [{ index: 0, id: 'fc-1', type: 'function', function: { name: 'Read', arguments: '{"path":"a.ts"}' } }] },
			{
				tool_calls: [
					{ index: 1, id: expect.stringMatching(/^call_/), type: 'function', function: { name: 'Grep', arguments: '{}' } }
				]
			}
		]);
		expect(converter.text).toBe('Reading the file.');
		expect(converter.reasoningChars).toBe('Planning.'.length);
		expect(converter.finishReason).toBe('tool_calls');
		expect(converter.telemetry()).toMatchObject({ stopReason: 'tool_use', toolCallCount: 2, toolNames: ['Read', 'Grep'] });
	});

	it('reassembles events split across reads and reports the last usage totals', () => {
		const converter = new GeminiStreamConverter('m');
		const raw =
			event([{ text: 'hi' }]) +
			sse({
				response: {
					candidates: [{ content: { parts: [] }, finishReason: 'MAX_TOKENS' }],
					usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 4, thoughtsTokenCount: 6, cachedContentTokenCount: 3 }
				}
			});
		const half = Math.floor(raw.length / 2) + 3;

		const chunks = [...converter.push(raw.slice(0, half)), ...converter.push(raw.slice(half)), ...converter.flush()];

		expect(deltas(chunks)).toEqual([{ role: 'assistant', content: 'hi' }]);
		expect(converter.finishReason).toBe('length');
		expect(converter.openAiUsage()).toEqual({
			prompt_tokens: 10,
			completion_tokens: 10,
			total_tokens: 20,
			prompt_tokens_details: { cached_tokens: 3 },
			completion_tokens_details: { reasoning_tokens: 6 }
		});
		expect(converter.telemetry()).toMatchObject({ stopReason: 'max_tokens', reasoningTokens: 6, cacheReadTokens: 3 });
	});

	it('turns an in-stream google.rpc error into an OpenAI error event', () => {
		const converter = new GeminiStreamConverter('m');
		const [result] = converter.push(sse({ error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'quota' } }));

		expect(result).toMatchObject({
			type: 'error',
			data: { error: { message: 'quota', type: 'rate_limit_error', code: 'resource_exhausted' } },
			upstreamError: { code: 429 }
		});
		expect(converter.telemetry().stopReason).toBe('error');
	});
});

describe('GeminiStreamHandler', () => {
	const context = (): RequestContext => ({ startTime: Date.now(), model: 'gemini-4-carbon', source: 'gemini' }) as RequestContext;

	it('streams OpenAI chunks, a final usage chunk, and [DONE]', async () => {
		const converter = new GeminiStreamConverter('gemini-4-carbon');
		const upstream = body(
			event([{ text: 'ok' }], { finishReason: 'STOP' }) +
				sse({ response: { usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 } } })
		);

		const text = await GeminiStreamHandler.createStreamResponse(upstream, converter, context(), vi.fn()).text();
		const payloads = text
			.split('\n\n')
			.filter(Boolean)
			.map((line) => line.replace(/^data: /, ''));

		expect(payloads.at(-1)).toBe('[DONE]');
		const final = JSON.parse(payloads.at(-2)!) as { choices: { finish_reason: string }[]; usage: unknown };
		expect(final.choices[0].finish_reason).toBe('stop');
		expect(final.usage).toMatchObject({ prompt_tokens: 1, completion_tokens: 1 });
	});

	it('forwards a post-commit error without [DONE] and reports it for account cooldown', async () => {
		const converter = new GeminiStreamConverter('m');
		const onStreamError = vi.fn();
		const upstream = body(
			event([{ text: 'partial' }]) + sse({ error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'quota' } })
		);

		const text = await GeminiStreamHandler.createStreamResponse(upstream, converter, context(), onStreamError).text();

		expect(text).not.toContain('[DONE]');
		expect(text).toContain('"rate_limit_error"');
		expect(onStreamError).toHaveBeenCalledWith(expect.objectContaining({ status: 'RESOURCE_EXHAUSTED' }));
	});

	it('flags a stream that ends without a finishReason as incomplete', async () => {
		const text = await GeminiStreamHandler.createStreamResponse(
			body(event([{ text: 'cut' }])),
			new GeminiStreamConverter('m'),
			context(),
			vi.fn()
		).text();

		expect(text).toContain('stream_incomplete');
		expect(text).not.toContain('[DONE]');
	});

	it('sends empty chunks while the upstream is silent', async () => {
		vi.useFakeTimers();

		try {
			let upstreamController!: ReadableStreamDefaultController<Uint8Array>;
			const upstream = new Response(
				new ReadableStream<Uint8Array>({
					start(controller) {
						upstreamController = controller;
					}
				})
			);
			const response = GeminiStreamHandler.createStreamResponse(upstream, new GeminiStreamConverter('m'), context(), vi.fn());
			const text = response.text();

			await vi.advanceTimersByTimeAsync(31_000);
			upstreamController.enqueue(new TextEncoder().encode(event([{ text: 'late' }], { finishReason: 'STOP' })));
			upstreamController.close();

			const body = await text;
			expect(body.match(/"content":""/g)).toHaveLength(2);
			expect(body.match(/"role":"assistant"/g)).toHaveLength(1);
			expect(body).toContain('"content":"late"');
			expect(body).toContain('[DONE]');
		} finally {
			vi.useRealTimers();
		}
	});

	it('neither cuts off nor pads a long stream that keeps sending', async () => {
		vi.useFakeTimers();

		try {
			let upstreamController!: ReadableStreamDefaultController<Uint8Array>;
			const upstream = new Response(
				new ReadableStream<Uint8Array>({
					start(controller) {
						upstreamController = controller;
					}
				})
			);
			const response = GeminiStreamHandler.createStreamResponse(upstream, new GeminiStreamConverter('m'), context(), vi.fn());
			const text = response.text();
			const encoder = new TextEncoder();

			// Chunks arrive every 10 s, out of phase with the 15 s keepalive, for longer than the idle timeout.
			for (let sent = 0; sent < 25; sent++) {
				await vi.advanceTimersByTimeAsync(10_000);
				upstreamController.enqueue(encoder.encode(event([{ text: 'x' }])));
			}

			await vi.advanceTimersByTimeAsync(1);
			upstreamController.enqueue(encoder.encode(event([], { finishReason: 'STOP' })));
			upstreamController.close();

			const body = await text;
			expect(body.match(/"content":"x"/g)).toHaveLength(25);
			expect(body).not.toContain('"content":""');
			expect(body).toContain('[DONE]');
		} finally {
			vi.useRealTimers();
		}
	});

	it('records a broken upstream read as an error when the client did not abort', async () => {
		vi.mocked(Requests.record).mockClear();
		let reads = 0;
		const upstream = new Response(
			new ReadableStream<Uint8Array>({
				pull(controller) {
					if (reads++ === 0) {
						controller.enqueue(new TextEncoder().encode(event([{ text: 'partial' }])));
					} else {
						controller.error(new Error('socket hang up'));
					}
				}
			})
		);
		const response = GeminiStreamHandler.createStreamResponse(
			upstream,
			new GeminiStreamConverter('m'),
			context(),
			vi.fn(),
			new AbortController().signal
		);

		await expect(response.text()).rejects.toThrow('socket hang up');
		expect(Requests.record).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				source: 'error',
				stopReason: 'error',
				error: expect.stringContaining('socket hang up')
			})
		);
	});

	it('leaves no timers running after the stream ends', async () => {
		vi.useFakeTimers();

		try {
			const upstream = body(event([{ text: 'ok' }], { finishReason: 'STOP' }));
			await GeminiStreamHandler.createStreamResponse(upstream, new GeminiStreamConverter('m'), context(), vi.fn()).text();

			expect(vi.getTimerCount()).toBe(0);
		} finally {
			vi.useRealTimers();
		}
	});

	it('stops its timers as soon as the client cancels', async () => {
		vi.useFakeTimers();

		try {
			const upstream = new Response(new ReadableStream<Uint8Array>());
			const response = GeminiStreamHandler.createStreamResponse(upstream, new GeminiStreamConverter('m'), context(), vi.fn());
			expect(vi.getTimerCount()).toBe(2);

			const cancelled = response.body!.cancel('closed');
			expect(vi.getTimerCount()).toBe(0);
			await cancelled;
		} finally {
			vi.useRealTimers();
		}
	});

	it('reports a signature under the generated id when Gemini sends a call without one', () => {
		const onSignature = vi.fn();
		const converter = new GeminiStreamConverter('m', onSignature);
		converter.push(event([{ functionCall: { name: 'Read', args: { path: 'a' } }, thoughtSignature: 'real' }]));

		const [{ id }] = converter.toolCalls;
		expect(id).toMatch(/^call_/);
		expect(onSignature).toHaveBeenCalledExactlyOnceWith({ id, name: 'Read', args: { path: 'a' } }, 'real');
	});

	it('finishes a response stopped by a safety filter with content_filter, not an error', async () => {
		const raw = event([{ text: 'partial' }]) + event([], { finishReason: 'SAFETY' });
		const converter = new GeminiStreamConverter('m');
		const text = await GeminiStreamHandler.createStreamResponse(body(raw), converter, context(), vi.fn()).text();

		expect(text).toContain('"finish_reason":"content_filter"');
		expect(text).toContain('[DONE]');
		expect(text).not.toContain('"error"');
		expect(converter.failure).toBeNull();
		expect(await GeminiStreamHandler.drain(body(raw), new GeminiStreamConverter('m'), vi.fn())).toBe(true);
	});

	it('includes the upstream finishMessage in the error', () => {
		const converter = new GeminiStreamConverter('m');
		converter.push(event([], { finishReason: 'MALFORMED_FUNCTION_CALL', finishMessage: 'bad call: Read(' }));

		expect(converter.failure?.message).toContain('MALFORMED_FUNCTION_CALL');
		expect(converter.failure?.message).toContain('bad call: Read(');
	});

	it('cancels a stalled upstream and reports the stream as incomplete', async () => {
		vi.useFakeTimers();

		try {
			const cancel = vi.fn();
			const upstream = new Response(new ReadableStream<Uint8Array>({ cancel }));
			const response = GeminiStreamHandler.createStreamResponse(upstream, new GeminiStreamConverter('m'), context(), vi.fn());
			const text = response.text();

			await vi.advanceTimersByTimeAsync(200_000);

			expect(cancel).toHaveBeenCalled();
			expect(await text).toContain('stream_incomplete');
		} finally {
			vi.useRealTimers();
		}
	});

	it('records a client cancel under the provider, not as an error', async () => {
		vi.mocked(Requests.record).mockClear();
		const upstream = new Response(new ReadableStream<Uint8Array>());
		const response = GeminiStreamHandler.createStreamResponse(upstream, new GeminiStreamConverter('m'), context(), vi.fn());

		await response.body!.cancel('closed');

		expect(Requests.record).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ source: 'gemini', stopReason: 'aborted' })
		);
	});

	it.each(['error', 'close'] as const)('records a client abort that ends the upstream read with %s before the cancel', async (end) => {
		vi.mocked(Requests.record).mockClear();
		const abort = new AbortController();
		const upstream = new Response(
			new ReadableStream<Uint8Array>({
				start(controller) {
					abort.signal.addEventListener('abort', () => {
						if (end === 'error') {
							controller.error(abort.signal.reason);
						} else {
							controller.close();
						}
					});
				}
			})
		);
		const response = GeminiStreamHandler.createStreamResponse(
			upstream,
			new GeminiStreamConverter('m'),
			context(),
			vi.fn(),
			abort.signal
		);
		abort.abort(new Error('Client closed request'));
		await response.text().catch(() => undefined);

		expect(Requests.record).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ source: 'gemini', stopReason: 'aborted' })
		);
	});

	it('keeps events apart when a read ends inside a CRLF separator', () => {
		const first = event([{ text: 'one' }]).replaceAll('\n', '\r\n');
		const second = event([{ text: 'two' }], { finishReason: 'STOP' }).replaceAll('\n', '\r\n');

		for (const cut of [1, 2, 3]) {
			const converter = new GeminiStreamConverter('m');
			const raw = first + second;
			const at = first.length - cut;
			converter.push(raw.slice(0, at));
			converter.push(raw.slice(at));
			converter.flush();

			expect(converter.text, `cut ${cut} before the end of the separator`).toBe('onetwo');
			expect(converter.upstreamFinish).toBe('STOP');
		}
	});

	it.each(['MALFORMED_FUNCTION_CALL', 'UNEXPECTED_TOOL_CALL', 'OTHER'])(
		'reports finishReason %s as an error instead of a normal stop',
		async (finishReason) => {
			vi.mocked(Requests.record).mockClear();
			const text = await GeminiStreamHandler.createStreamResponse(
				body(event([], { finishReason })),
				new GeminiStreamConverter('m'),
				context(),
				vi.fn()
			).text();

			expect(text).toContain(finishReason);
			expect(text).toContain('"error"');
			expect(text).not.toContain('[DONE]');
			expect(Requests.record).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({ source: 'error', stopReason: 'error' })
			);

			const drained = new GeminiStreamConverter('m');
			expect(await GeminiStreamHandler.drain(body(event([], { finishReason })), drained, vi.fn())).toBe(false);
			expect(drained.failure?.message).toContain(finishReason);
		}
	);

	it('drains a buffered response into a chat.completion', async () => {
		const converter = new GeminiStreamConverter('m');
		const ok = await GeminiStreamHandler.drain(
			body(event([{ text: 'all ' }, { text: 'done' }], { finishReason: 'STOP' })),
			converter,
			vi.fn()
		);

		expect(ok).toBe(true);
		expect(converter.completion()).toMatchObject({
			object: 'chat.completion',
			choices: [{ message: { role: 'assistant', content: 'all done' }, finish_reason: 'stop' }]
		});
	});
});

describe('openai-to-gemini', () => {
	it('alternates roles, signs the first replayed functionCall, and names functionResponses after their call', () => {
		const { contents, systemInstruction } = OpenAiToGemini.convertMessages([
			{ role: 'system', content: 'Be brief.' },
			{ role: 'user', content: 'Read two files' },
			{
				role: 'assistant',
				content: null,
				tool_calls: [
					{ id: 'c1', type: 'function', function: { name: 'Read', arguments: '{"path":"a"}' } },
					{ id: 'c2', type: 'function', function: { name: 'Read', arguments: '{"path":"b"}' } }
				]
			},
			{ role: 'tool', tool_call_id: 'c1', content: 'A' },
			{ role: 'tool', tool_call_id: 'c2', content: '{"text":"B"}' }
		] as never);

		expect(systemInstruction).toEqual({ role: 'user', parts: [{ text: 'Be brief.' }] });
		expect(contents.map((content) => content.role)).toEqual(['user', 'model', 'user']);
		expect(contents[1].parts).toEqual([
			{ functionCall: { id: 'c1', name: 'Read', args: { path: 'a' } }, thoughtSignature: SYNTHETIC_THOUGHT_SIGNATURE },
			{ functionCall: { id: 'c2', name: 'Read', args: { path: 'b' } } }
		]);
		expect(contents[2].parts).toEqual([
			{ functionResponse: { id: 'c1', name: 'Read', response: { output: 'A' } } },
			{ functionResponse: { id: 'c2', name: 'Read', response: { text: 'B' } } }
		]);
	});

	it('maps tools to parametersJsonSchema and the reasoning tier to thinkingLevel', () => {
		const request = OpenAiToGemini.build(
			{
				model: 'ungate-gemini-4-carbon-high',
				messages: [{ role: 'user', content: 'hi' }],
				tools: [{ type: 'function', function: { name: 'Shell', description: 'run', parameters: { type: 'object' } } }],
				max_tokens: 100
			} as OpenAIChatRequest,
			{ reasoningBudget: 'high' }
		);

		expect(request.tools).toEqual([
			{ functionDeclarations: [{ name: 'Shell', description: 'run', parametersJsonSchema: { type: 'object' } }] }
		]);
		expect(request.generationConfig).toEqual({
			maxOutputTokens: 100,
			thinkingConfig: { includeThoughts: true, thinkingLevel: 'high' }
		});
		expect(
			OpenAiToGemini.build({ model: 'x', messages: [] } as never, { reasoningBudget: null }).generationConfig.thinkingConfig
				.thinkingLevel
		).toBe('low');
	});
});
