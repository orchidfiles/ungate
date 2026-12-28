import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('src/database/app-settings', () => ({
	Settings: { get: () => ({ extraInstruction: '' }) }
}));

import { OAuthAccounts } from 'src/database/oauth-accounts';
import { Requests } from 'src/database/requests';
import { OpenAiMappedChatHandler } from 'src/orchestration/openai/provider-handlers/openai-mapped-chat-handler';
import { CompletionStreamingGateway } from 'src/orchestration/openai/streaming-gateway';
import { OpenAiClient } from 'src/proxy/openai-client';

function responseFor(events: object[]): Response {
	const bytes = new TextEncoder().encode(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''));

	return new Response(
		new ReadableStream<Uint8Array>({
			start(controller) {
				for (let i = 0; i < bytes.length; i += 11) controller.enqueue(bytes.slice(i, i + 11));
				controller.close();
			}
		})
	);
}

function toolEvents(type: 'function_call' | 'custom_tool_call', args: string): object[] {
	const custom = type === 'custom_tool_call';

	return [
		{ type: 'response.created', response: { id: 'resp_test' } },
		{ type: 'response.output_item.added', output_index: 0, item: { id: 'item_1', call_id: 'call_1', type, name: 'Write' } },
		{
			type: custom ? 'response.custom_tool_call_input.delta' : 'response.function_call_arguments.delta',
			output_index: 0,
			delta: args
		}
	];
}

async function proxy(events: object[]): Promise<string> {
	vi.stubGlobal('fetch', vi.fn().mockResolvedValue(responseFor(events)));
	const result = await OpenAiClient.proxy({ model: 'gpt-test', messages: [], stream: true });
	const reader = result.response.body!.getReader();
	const decoder = new TextDecoder();
	let output = '';
	while (true) {
		const { done, value } = await reader.read();
		if (done) break;
		output += typeof value === 'string' ? value : decoder.decode(value, { stream: true });
	}

	return output + decoder.decode();
}

describe('OpenAiClient streamed responses', () => {
	beforeEach(() => {
		OAuthAccounts.saveLogin(
			'openai',
			{ accessToken: 'fixture-token', refreshToken: 'fixture-refresh', expiresAt: Date.now() + 3_600_000 },
			{ providerUserId: 'fixture-user', providerAccountId: 'fixture-account' },
			[]
		);
	});

	afterEach(() => {
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it('records one successful request with the terminal usage', async () => {
		const record = vi.spyOn(Requests, 'record');
		await proxy([
			{ type: 'response.output_text.delta', delta: 'hello' },
			{ type: 'response.completed', response: { usage: { input_tokens: 3, output_tokens: 4, total_tokens: 7 } } }
		]);

		expect(record).toHaveBeenCalledTimes(1);
		expect(record.mock.calls[0][0]).toMatchObject({
			model: 'gpt-test',
			source: 'openai',
			inputTokens: 3,
			outputTokens: 4,
			stream: true,
			error: null
		});
	});

	it('records one failed request when the stream ends before completion', async () => {
		const record = vi.spyOn(Requests, 'record');
		await proxy([{ type: 'response.output_text.delta', delta: 'cut' }]);

		expect(record).toHaveBeenCalledTimes(1);
		expect(record.mock.calls[0][0]).toMatchObject({ source: 'error', error: 'ChatGPT stream ended before completion' });
	});

	it.each(['function_call', 'custom_tool_call'] as const)(
		'marks an interrupted %s incomplete and withholds its arguments',
		async (type) => {
			const output = await proxy(toolEvents(type, '{"path":"unfinished'));

			expect(output).toContain('"finish_reason":"length"');
			expect(output).not.toContain('"finish_reason":"tool_calls"');
			expect(output).not.toContain('unfinished');
			expect(output.match(/data: \[DONE\]/g)).toHaveLength(1);
		}
	);

	it.each(['function_call', 'custom_tool_call'] as const)(
		'does not release a complete-looking %s when the response ends early',
		async (type) => {
			const output = await proxy(toolEvents(type, '{"path":"valid.json"}'));
			expect(output).toContain('"finish_reason":"length"');
			expect(output).not.toContain('valid.json');
			expect(output.match(/data: \[DONE\]/g)).toHaveLength(1);
		}
	);

	it.each(['function_call', 'custom_tool_call'] as const)(
		'preserves complete %s arguments and emits one completion',
		async (type) => {
			const args = '{"path":"a.txt"}';
			const output = await proxy([
				...toolEvents(type, args),
				{
					type: 'response.output_item.done',
					output_index: 0,
					item: { id: 'item_1', call_id: 'call_1', type, name: 'Write', arguments: args }
				},
				{ type: 'response.completed', response: {} }
			]);

			expect(output).toContain('a.txt');
			expect(output).toContain('"finish_reason":"tool_calls"');
			expect(output.match(/data: \[DONE\]/g)).toHaveLength(1);
		}
	);

	it('keeps normally completed text responses working', async () => {
		const output = await proxy([
			{ type: 'response.output_text.delta', delta: 'hello' },
			{ type: 'response.completed', response: {} }
		]);
		expect(output).toContain('hello');
		expect(output).toContain('"finish_reason":"stop"');
		expect(output.match(/data: \[DONE\]/g)).toHaveLength(1);
	});

	it('returns a byte stream that standard Response consumers can read', async () => {
		vi.stubGlobal(
			'fetch',
			vi.fn().mockResolvedValue(
				responseFor([
					{ type: 'response.output_text.delta', delta: 'hello' },
					{ type: 'response.completed', response: {} }
				])
			)
		);
		const result = await OpenAiClient.proxy({ model: 'gpt-test', messages: [], stream: true });
		const output = await result.response.text();
		expect(output).toContain('hello');
		expect(output).toContain('"finish_reason":"stop"');
	});

	it('delivers an incomplete terminal chunk through the Fastify streaming gateway', async () => {
		vi.stubGlobal('fetch', vi.fn().mockResolvedValue(responseFor(toolEvents('function_call', '{"path":"unfinished'))));
		const app = Fastify();
		app.get('/stream', async (_request, reply) => {
			const result = await OpenAiClient.proxy({ model: 'gpt-test', messages: [], stream: true });

			return CompletionStreamingGateway.sendOpenAiPassthroughStream(reply, result.response);
		});

		try {
			const result = await app.inject({ method: 'GET', url: '/stream' });
			expect(result.statusCode).toBe(200);
			expect(result.body).toContain('"finish_reason":"length"');
			expect(result.body).toContain('data: [DONE]');
			expect(result.body).not.toContain('unfinished');
		} finally {
			await app.close();
		}
	});

	it('records the mapping id of a streamed request', async () => {
		vi.stubGlobal(
			'fetch',
			vi.fn().mockResolvedValue(
				responseFor([
					{ type: 'response.output_text.delta', delta: 'hello' },
					{ type: 'response.completed', response: { usage: { input_tokens: 3, output_tokens: 4, total_tokens: 7 } } }
				])
			)
		);
		const record = vi.spyOn(Requests, 'record');
		const app = Fastify();
		app.get('/stream', (_request, reply) =>
			OpenAiMappedChatHandler.handle(
				{ model: 'gpt-fast', messages: [{ role: 'user', content: 'hi' }], stream: true },
				{
					id: 'gpt-fast',
					label: 'GPT Fast',
					provider: 'openai',
					upstreamModel: 'gpt-test',
					sortOrder: 0,
					reasoningBudget: null,
					serviceTier: null
				},
				reply,
				{ mappingId: 'gpt-fast' }
			)
		);

		try {
			const result = await app.inject({ method: 'GET', url: '/stream' });
			expect(result.statusCode).toBe(200);
			expect(result.body).toContain('data: [DONE]');
			expect(record).toHaveBeenCalledTimes(1);
			expect(record.mock.calls[0][0]).toMatchObject({ mappingId: 'gpt-fast', source: 'openai', stream: true });
		} finally {
			await app.close();
		}
	});

	it('does not release a completed call if a parallel call remains open', async () => {
		const output = await proxy([
			...toolEvents('function_call', '{"path":"first.txt"}'),
			{
				type: 'response.output_item.done',
				output_index: 0,
				item: { id: 'item_1', call_id: 'call_1', type: 'function_call', name: 'Write', arguments: '{"path":"first.txt"}' }
			},
			{
				type: 'response.output_item.added',
				output_index: 1,
				item: { id: 'item_2', call_id: 'call_2', type: 'custom_tool_call', name: 'Write' }
			},
			{ type: 'response.custom_tool_call_input.delta', output_index: 1, delta: '{"path":"second' },
			{ type: 'response.completed', response: {} }
		]);

		expect(output).toContain('"finish_reason":"length"');
		expect(output).not.toContain('first.txt');
		expect(output).not.toContain('second');
		expect(output.match(/data: \[DONE\]/g)).toHaveLength(1);
	});

	it.each(['function_call', 'custom_tool_call'] as const)(
		'marks a completed response with an unfinished %s incomplete',
		async (type) => {
			const output = await proxy([...toolEvents(type, '{"path":"open.txt"}'), { type: 'response.completed', response: {} }]);

			expect(output).toContain('"finish_reason":"length"');
			expect(output).not.toContain('"finish_reason":"tool_calls"');
			expect(output).not.toContain('open.txt');
			expect(output.match(/data: \[DONE\]/g)).toHaveLength(1);
		}
	);

	it('emits keepalive chunks while tool arguments are withheld', async () => {
		const encoder = new TextEncoder();
		const args = '{"path":"slow.txt"}';
		let upstreamController: ReadableStreamDefaultController<Uint8Array> | undefined;
		const upstream = new Response(
			new ReadableStream<Uint8Array>({
				start(controller) {
					upstreamController = controller;
					for (const event of toolEvents('function_call', args)) {
						controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
					}
				}
			})
		);
		vi.stubGlobal('fetch', vi.fn().mockResolvedValue(upstream));
		const previousInterval = OpenAiClient.keepaliveIntervalMs;
		OpenAiClient.keepaliveIntervalMs = 20;
		vi.useFakeTimers();

		try {
			const result = await OpenAiClient.proxy({ model: 'gpt-test', messages: [], stream: true });
			const outputPromise = result.response.text();

			await vi.advanceTimersByTimeAsync(70);
			for (const event of [
				{
					type: 'response.output_item.done',
					output_index: 0,
					item: { id: 'item_1', call_id: 'call_1', type: 'function_call', name: 'Write', arguments: args }
				},
				{ type: 'response.completed', response: {} }
			]) {
				upstreamController!.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
			}
			upstreamController!.close();

			const output = await outputPromise;
			const keepalives = output.split('\n').filter((line) => line.includes('"content":""'));
			expect(keepalives).toHaveLength(3);
			expect(output.match(/"role":"assistant"/g)).toHaveLength(1);
			expect(output).toContain('slow.txt');
			expect(output).toContain('"finish_reason":"tool_calls"');
		} finally {
			vi.useRealTimers();
			OpenAiClient.keepaliveIntervalMs = previousInterval;
		}
	});

	it('skips keepalives while output keeps flowing and clears the timer after completion', async () => {
		const encoder = new TextEncoder();
		const flush = () => new Promise((resolve) => setImmediate(resolve));
		let upstreamController: ReadableStreamDefaultController<Uint8Array> | undefined;
		const upstream = new Response(
			new ReadableStream<Uint8Array>({
				start(controller) {
					upstreamController = controller;
				}
			})
		);
		const enqueue = (event: object) => upstreamController!.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
		vi.stubGlobal('fetch', vi.fn().mockResolvedValue(upstream));
		const previousInterval = OpenAiClient.keepaliveIntervalMs;
		OpenAiClient.keepaliveIntervalMs = 20;
		vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });

		try {
			const result = await OpenAiClient.proxy({ model: 'gpt-test', messages: [], stream: true });
			const outputPromise = result.response.text();

			enqueue({ type: 'response.output_text.delta', delta: 'x' });
			await flush();
			for (let i = 0; i < 5; i++) {
				await vi.advanceTimersByTimeAsync(15);
				enqueue({ type: 'response.output_text.delta', delta: 'x' });
				await flush();
			}
			enqueue({ type: 'response.completed', response: {} });
			upstreamController!.close();

			const output = await outputPromise;
			expect(output).not.toContain('"content":""');
			expect(output).toContain('"finish_reason":"stop"');
			expect(vi.getTimerCount()).toBe(0);
		} finally {
			vi.useRealTimers();
			OpenAiClient.keepaliveIntervalMs = previousInterval;
		}
	});

	it.each([
		{
			stream: true,
			status: 200,
			fragments: ['partial', '"finish_reason":"length"', '[DONE]'],
			recordedErrors: ['ChatGPT stream ended before completion: upstream idle for 0s']
		},
		// The route records a buffered request, so the client itself writes no row.
		{ stream: false, status: 502, fragments: ['upstream idle'], recordedErrors: [] }
	])('cuts a silent upstream (stream: $stream)', async ({ stream, status, fragments, recordedErrors }) => {
		let upstreamCancelled = false;
		const upstream = new Response(
			new ReadableStream<Uint8Array>({
				start(controller) {
					const event = { type: 'response.output_text.delta', delta: 'partial' };
					controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`));
				},
				cancel() {
					upstreamCancelled = true;
				}
			})
		);
		vi.stubGlobal('fetch', vi.fn().mockResolvedValue(upstream));
		const record = vi.spyOn(Requests, 'record');
		const previousTimeout = OpenAiClient.upstreamIdleTimeoutMs;
		OpenAiClient.upstreamIdleTimeoutMs = 20;

		try {
			const result = await OpenAiClient.proxy({ model: 'gpt-test', messages: [], stream });
			const output = await result.response.text();

			expect(upstreamCancelled).toBe(true);
			expect(result.response.status).toBe(status);
			expect(fragments.filter((fragment) => !output.includes(fragment))).toEqual([]);
			expect(record.mock.calls.map(([row]) => row.error)).toEqual(recordedErrors);
		} finally {
			OpenAiClient.upstreamIdleTimeoutMs = previousTimeout;
		}
	});

	it('waits 180 s for a silent upstream by default', async () => {
		let upstreamCancelled = false;
		const upstream = new Response(
			new ReadableStream<Uint8Array>({
				start(controller) {
					const event = { type: 'response.output_text.delta', delta: 'partial' };
					controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`));
				},
				cancel() {
					upstreamCancelled = true;
				}
			})
		);
		vi.stubGlobal('fetch', vi.fn().mockResolvedValue(upstream));
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

		try {
			const result = await OpenAiClient.proxy({ model: 'gpt-test', messages: [], stream: true });
			const outputPromise = result.response.text();

			await vi.advanceTimersByTimeAsync(0);
			await vi.advanceTimersByTimeAsync(179_999);
			expect(upstreamCancelled).toBe(false);
			await vi.advanceTimersByTimeAsync(1);
			expect(upstreamCancelled).toBe(true);
			const output = await outputPromise;
			expect(output).toContain('"finish_reason":"length"');
		} finally {
			vi.useRealTimers();
		}
	});

	it('preserves interleaved function and custom tool arguments independently', async () => {
		const output = await proxy([
			{
				type: 'response.output_item.added',
				output_index: 0,
				item: { id: 'one', call_id: 'call_1', type: 'function_call', name: 'Read' }
			},
			{
				type: 'response.output_item.added',
				output_index: 1,
				item: { id: 'two', call_id: 'call_2', type: 'custom_tool_call', name: 'Write' }
			},
			{ type: 'response.function_call_arguments.delta', output_index: 0, delta: '{"path":' },
			{ type: 'response.custom_tool_call_input.delta', output_index: 1, delta: '{"path":' },
			{ type: 'response.function_call_arguments.delta', output_index: 0, delta: '"a"}' },
			{ type: 'response.custom_tool_call_input.delta', output_index: 1, delta: '"b"}' },
			{
				type: 'response.output_item.done',
				output_index: 1,
				item: { id: 'two', call_id: 'call_2', type: 'custom_tool_call', name: 'Write', input: '{"path":"b"}' }
			},
			{
				type: 'response.output_item.done',
				output_index: 0,
				item: { id: 'one', call_id: 'call_1', type: 'function_call', name: 'Read', arguments: '{"path":"a"}' }
			},
			{ type: 'response.completed', response: {} }
		]);
		interface Delta {
			index: number;
			id?: string;
			function?: { name?: string; arguments?: string };
		}
		const chunks = output
			.split('\n')
			.filter((line) => line.startsWith('data: {'))
			.map((line) => JSON.parse(line.slice(6)) as { choices: { delta?: { role?: string; tool_calls?: Delta[] } }[] });
		const calls = chunks.flatMap((chunk) => chunk.choices[0]?.delta?.tool_calls ?? []);
		const args = (index: number) =>
			calls
				.filter((call) => call.index === index)
				.map((call) => call.function?.arguments ?? '')
				.join('');

		expect(chunks[0]?.choices[0]?.delta?.role).toBe('assistant');
		expect(calls.find((call) => call.index === 0)?.id).toBe('call_1');
		expect(calls.find((call) => call.index === 1)?.id).toBe('call_2');
		expect(args(0)).toBe('{"path":"a"}');
		expect(args(1)).toBe('{"path":"b"}');
		expect(output).toContain('"finish_reason":"tool_calls"');
	});

	it('preserves a tool whose name only arrives in the completed item', async () => {
		const output = await proxy([
			{ type: 'response.output_item.added', output_index: 0, item: { id: 'one', call_id: 'call_1', type: 'function_call' } },
			{ type: 'response.function_call_arguments.delta', output_index: 0, delta: '{"path":"a"}' },
			{
				type: 'response.output_item.done',
				output_index: 0,
				item: { id: 'one', call_id: 'call_1', type: 'function_call', name: 'Read', arguments: '{"path":"a"}' }
			},
			{ type: 'response.completed', response: {} }
		]);
		expect(output).toContain('"name":"Read"');
		expect(output).toContain('a');
		expect(output).toContain('"finish_reason":"tool_calls"');
		expect(output).toContain('"role":"assistant"');
	});

	it.each(['function_call', 'custom_tool_call'] as const)(
		'preserves role and arguments when a completed %s has no preceding added event',
		async (type) => {
			const output = await proxy([
				{
					type: 'response.output_item.done',
					output_index: 0,
					item: { id: 'item_1', call_id: 'call_1', type, name: 'Write', arguments: '{"path":"a.txt"}' }
				},
				{ type: 'response.completed', response: {} }
			]);
			const chunks = output
				.split('\n')
				.filter((line) => line.startsWith('data: {'))
				.map((line) => JSON.parse(line.slice(6)) as { choices: { delta: { role?: string } }[] });

			expect(chunks[0]?.choices[0]?.delta.role).toBe('assistant');
			expect(chunks.filter((chunk) => chunk.choices[0]?.delta.role === 'assistant')).toHaveLength(1);
			expect(output).toContain('a.txt');
			expect(output).toContain('"finish_reason":"tool_calls"');
		}
	);

	it('does not repeat the assistant role when text precedes a completed tool', async () => {
		const args = '{"path":"a.txt"}';
		const output = await proxy([
			{ type: 'response.created', response: { id: 'resp_test' } },
			{ type: 'response.output_text.delta', delta: 'hello' },
			...toolEvents('function_call', args).slice(1),
			{
				type: 'response.output_item.done',
				output_index: 0,
				item: { id: 'item_1', call_id: 'call_1', type: 'function_call', name: 'Write', arguments: args }
			},
			{ type: 'response.completed', response: {} }
		]);
		const chunks = output
			.split('\n')
			.filter((line) => line.startsWith('data: {'))
			.map((line) => JSON.parse(line.slice(6)) as { choices: { delta: { role?: string; content?: string } }[] });

		expect(chunks[0]?.choices[0]?.delta).toMatchObject({ role: 'assistant', content: 'hello' });
		expect(chunks.filter((chunk) => chunk.choices[0]?.delta.role === 'assistant')).toHaveLength(1);
		expect(output).toContain('a.txt');
		expect(output).toContain('"finish_reason":"tool_calls"');
	});

	it('emits one terminal marker and ignores events after completion', async () => {
		const output = await proxy([
			{ type: 'response.output_text.delta', delta: 'before' },
			{ type: 'response.completed', response: {} },
			{ type: 'response.output_text.delta', delta: 'after' },
			{ type: 'response.completed', response: {} }
		]);

		expect(output).toContain('before');
		expect(output).not.toContain('after');
		expect(output.match(/"finish_reason":"stop"/g)).toHaveLength(1);
		expect(output.match(/data: \[DONE\]/g)).toHaveLength(1);
	});

	it('closes the completed response while upstream cancellation is still pending', async () => {
		let finishCancellation: (() => void) | undefined;
		let signalCancellation: (() => void) | undefined;
		const cancellationStarted = new Promise<void>((resolve) => {
			signalCancellation = resolve;
		});
		const cancellation = new Promise<void>((resolve) => {
			finishCancellation = resolve;
		});
		const upstream = new Response(
			new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(
						new TextEncoder().encode(
							'data: {"type":"response.output_text.delta","delta":"hello"}\n\ndata: {"type":"response.completed","response":{}}\n\n'
						)
					);
				},
				cancel() {
					signalCancellation?.();

					return cancellation;
				}
			})
		);
		vi.stubGlobal('fetch', vi.fn().mockResolvedValue(upstream));
		const result = await OpenAiClient.proxy({ model: 'gpt-test', messages: [], stream: true });
		const text = result.response.text();

		try {
			await cancellationStarted;
			const output = await Promise.race([text, new Promise<null>((resolve) => setImmediate(() => resolve(null)))]);
			expect(output).not.toBeNull();
			expect(output).toContain('data: [DONE]');
		} finally {
			finishCancellation?.();
			await text;
		}
	});

	it('forwards terminal read failures instead of reporting success', async () => {
		const upstream = new Response(
			new ReadableStream<Uint8Array>({
				start(controller) {
					controller.error(new Error('upstream failed'));
				}
			})
		);
		vi.stubGlobal('fetch', vi.fn().mockResolvedValue(upstream));
		const result = await OpenAiClient.proxy({ model: 'gpt-test', messages: [], stream: true });
		await expect(result.response.body!.getReader().read()).rejects.toThrow('upstream failed');
	});

	it('cancels the upstream reader when the downstream client cancels', async () => {
		const upstreamCancel = vi.fn();
		const upstream = new Response(
			new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(new TextEncoder().encode('data: {"type":"response.output_text.delta","delta":"hello"}\n\n'));
				},
				cancel: upstreamCancel
			})
		);
		vi.stubGlobal('fetch', vi.fn().mockResolvedValue(upstream));
		const result = await OpenAiClient.proxy({ model: 'gpt-test', messages: [], stream: true });
		const record = vi.spyOn(Requests, 'record');
		const reader = result.response.body!.getReader();
		await reader.read();
		await reader.cancel('client abort');

		expect(upstreamCancel).toHaveBeenCalledWith('client abort');
		expect(record).toHaveBeenCalledTimes(1);
		expect(record.mock.calls[0][0]).toMatchObject({
			source: 'openai',
			stopReason: 'aborted',
			error: 'Client cancelled stream'
		});
	});

	it('allows downstream cancellation after upstream completion without cancelling a released reader', async () => {
		let onUpstreamCancel: (() => void) | undefined;
		const upstreamCancelled = new Promise<void>((resolve) => {
			onUpstreamCancel = resolve;
		});
		const upstream = new Response(
			new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(
						new TextEncoder().encode(
							'data: {"type":"response.output_text.delta","delta":"hello"}\n\ndata: {"type":"response.completed","response":{}}\n\n'
						)
					);
				},
				cancel() {
					onUpstreamCancel?.();
				}
			})
		);
		vi.stubGlobal('fetch', vi.fn().mockResolvedValue(upstream));
		const record = vi.spyOn(Requests, 'record');
		const result = await OpenAiClient.proxy({ model: 'gpt-test', messages: [], stream: true });
		await upstreamCancelled;
		const reader = result.response.body!.getReader();
		await reader.read();
		await expect(reader.cancel('client closed after completion')).resolves.toBeUndefined();
		// The late cancel must not add a second, failed row to an already recorded success.
		expect(record).toHaveBeenCalledTimes(1);
		expect(record.mock.calls[0][0]).toMatchObject({ source: 'openai', error: null });
	});
});
