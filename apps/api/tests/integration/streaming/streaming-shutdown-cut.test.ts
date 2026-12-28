import { beforeEach, describe, expect, it, vi } from 'vitest';

import { OAuthAccounts } from 'src/database/oauth-accounts';
import { CompletionRequestTelemetry } from 'src/metrics/completion-request-telemetry';
import { OpenAiClient } from 'src/proxy/openai-client';
import { AnthropicSseTap } from 'src/streaming/anthropic-sse-tap';
import { CursorStreamHandler } from 'src/streaming/cursor-stream-handler';
import { MiniMaxStreamHandler } from 'src/streaming/minimax-stream-handler';
import { OpenStreams } from 'src/streaming/open-streams';
import { OpenAIStreamHandler } from 'src/streaming/openai-stream-handler';
import { ResponsesSseTap } from 'src/streaming/responses-sse-tap';

import type { CursorBridgeEventBody, RequestRecord } from '@ungate/shared';
import type { RequestContext } from 'src/types/proxy';

const { recordMock } = vi.hoisted(() => ({ recordMock: vi.fn<(record: RequestRecord) => number>(() => 1) }));

vi.mock('src/database/requests', () => ({ Requests: { record: recordMock } }));

/** Sends `events` in one chunk, then stays silent. */
function hanging(...events: object[]): ReadableStream<Uint8Array> {
	return new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(new TextEncoder().encode(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('')));
		}
	});
}

async function* hangingCursorEvents(): AsyncGenerator<CursorBridgeEventBody> {
	yield { kind: 'text', text: 'partial' };
	await new Promise(() => undefined);
}

function context(source: 'claude' | 'minimax' | 'openai'): RequestContext {
	return { model: 'm', source, startTime: Date.now(), reverseToolMapping: {} } as unknown as RequestContext;
}

/** Reads until `partial` arrives; the stream is then open and registered. */
async function readFirstOutput(reader: ReadableStreamDefaultReader<Uint8Array>, decoder: TextDecoder): Promise<string> {
	let out = '';

	while (!out.includes('partial')) {
		const { done, value } = await reader.read();
		if (done) throw new Error(`stream ended early: ${out}`);
		out += decoder.decode(value, { stream: true });
	}

	expect(OpenStreams.count()).toBe(1);

	return out;
}

/** Cuts every open stream after the first output, returns the whole output. */
async function cutAfterFirstOutput(stream: ReadableStream<Uint8Array>): Promise<string> {
	const reader = stream.getReader();
	const decoder = new TextDecoder();
	let out = await readFirstOutput(reader, decoder);

	expect(OpenStreams.cutAll()).toBe(1);

	for (;;) {
		const { done, value } = await reader.read();
		if (done) return out;
		out += decoder.decode(value, { stream: true });
	}
}

function expectChatCut(out: string, source: string): void {
	const last = out.trim().split('\n\n').at(-1) ?? '';
	expect(JSON.parse(last.replace(/^data: /, ''))).toEqual({
		error: { message: 'Ungate is restarting; retry the request', type: 'api_error', code: 'server_restarting' }
	});
	expect(recordMock).toHaveBeenCalledTimes(1);
	expect(recordMock.mock.calls[0][0]).toMatchObject({
		source,
		stopReason: 'aborted',
		error: 'Ungate shut down before the stream finished'
	});
	expect(OpenStreams.count()).toBe(0);
}

async function chatGptStream(): Promise<ReadableStream<Uint8Array>> {
	OAuthAccounts.saveLogin(
		'openai',
		{ accessToken: 'fixture-token', refreshToken: 'fixture-refresh', expiresAt: Date.now() + 3_600_000 },
		{ providerUserId: 'fixture-user', providerAccountId: 'fixture-account' },
		[]
	);
	vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(hanging(CODEX_TEXT))));
	const { response } = await OpenAiClient.proxy({ model: 'gpt-test', messages: [], stream: true });

	return response.body!;
}

function cursorStream(): ReadableStream<Uint8Array> {
	return CursorStreamHandler.createStreamResponse({
		events: hangingCursorEvents(),
		streamId: 's',
		modelName: 'm',
		upstreamModel: 'm',
		tools: undefined,
		startTime: Date.now(),
		telemetry: {}
	}).stream;
}

const ANTHROPIC_TEXT = { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'partial' } };
const CODEX_TEXT = { type: 'response.output_text.delta', output_index: 0, delta: 'partial' };

describe('streams cut by a stopping server', () => {
	beforeEach(() => {
		recordMock.mockClear();
		vi.unstubAllGlobals();
	});

	it('ends a Claude chat stream with an error event', async () => {
		const { stream } = OpenAIStreamHandler.createStreamResponse(
			new Response(hanging(ANTHROPIC_TEXT)),
			's',
			'm',
			context('claude')
		);

		expectChatCut(await cutAfterFirstOutput(stream), 'claude');
	});

	it('ends a MiniMax chat stream with an error event', async () => {
		const upstream = new Response(hanging({ choices: [{ delta: { content: 'partial' } }] }));
		const { stream } = MiniMaxStreamHandler.createStreamResponse(upstream, 's', 'm', context('minimax'));

		expectChatCut(await cutAfterFirstOutput(stream), 'minimax');
	});

	it('adds no error to a Claude chat answer that is already complete', async () => {
		const upstream = hanging(
			ANTHROPIC_TEXT,
			{ type: 'message_delta', delta: { stop_reason: 'end_turn' } },
			{ type: 'message_stop' }
		);
		const { stream } = OpenAIStreamHandler.createStreamResponse(new Response(upstream), 's', 'm', context('claude'));

		const out = await cutAfterFirstOutput(stream);

		expect(out.trim().endsWith('data: [DONE]')).toBe(true);
		expect(out).not.toContain('server_restarting');
		expect(recordMock).toHaveBeenCalledTimes(1);
		expect(recordMock.mock.calls[0][0]).toMatchObject({ stopReason: 'end_turn' });
	});

	it('finishes a MiniMax chat answer that only lacks [DONE]', async () => {
		const upstream = hanging({ choices: [{ delta: { content: 'partial' }, finish_reason: 'stop' }] });
		const { stream } = MiniMaxStreamHandler.createStreamResponse(new Response(upstream), 's', 'm', context('minimax'));

		const out = await cutAfterFirstOutput(stream);

		expect(out).toContain('"finish_reason":"stop"');
		expect(out.trim().endsWith('data: [DONE]')).toBe(true);
		expect(out).not.toContain('server_restarting');
		expect(recordMock.mock.calls[0][0]).toMatchObject({ stopReason: 'end_turn' });
	});

	it('ends a ChatGPT chat stream with an error event', async () => {
		const stream = await chatGptStream();

		expectChatCut(await cutAfterFirstOutput(stream), 'openai');
	});

	it('ends a Cursor chat stream with an error event', async () => {
		expectChatCut(await cutAfterFirstOutput(cursorStream()), 'cursor');
	});

	it.each<[string, () => ReadableStream<Uint8Array> | Promise<ReadableStream<Uint8Array>>]>([
		['Cursor chat', cursorStream],
		[
			'Claude chat',
			() => OpenAIStreamHandler.createStreamResponse(new Response(hanging(ANTHROPIC_TEXT)), 's', 'm', context('claude')).stream
		],
		[
			'MiniMax chat',
			() => {
				const upstream = new Response(hanging({ choices: [{ delta: { content: 'partial' } }] }));

				return MiniMaxStreamHandler.createStreamResponse(upstream, 's', 'm', context('minimax')).stream;
			}
		],
		['ChatGPT chat', chatGptStream],
		[
			'/v1/messages',
			() =>
				new AnthropicSseTap({
					onEnd: (summary) => CompletionRequestTelemetry.recordMessagesStream(context('claude'), summary)
				}).observe(hanging(ANTHROPIC_TEXT))
		]
	])('forgets a %s stream the client cancelled', async (_name, create) => {
		const stream = await create();
		const reader = stream.getReader();
		await readFirstOutput(reader, new TextDecoder());

		await reader.cancel();

		await vi.waitFor(() => expect(OpenStreams.count()).toBe(0));
		expect(recordMock).toHaveBeenCalledTimes(1);
		expect(recordMock.mock.calls[0][0]).toMatchObject({ stopReason: 'aborted' });
	});

	it('ends /v1/messages with event: error and does not blame the provider', async () => {
		const tap = new AnthropicSseTap({
			onEnd: (summary) => CompletionRequestTelemetry.recordMessagesStream(context('claude'), summary)
		});

		const out = await cutAfterFirstOutput(tap.observe(hanging(ANTHROPIC_TEXT)));

		expect(out).toContain('event: error');
		expect(recordMock.mock.calls[0][0]).toMatchObject({
			source: 'claude',
			stopReason: 'aborted',
			error: 'Ungate shut down before the stream finished'
		});
	});

	it('adds no error to a /v1/messages answer that is already complete', async () => {
		const tap = new AnthropicSseTap({
			onEnd: (summary) => CompletionRequestTelemetry.recordMessagesStream(context('claude'), summary)
		});
		const upstream = hanging(
			ANTHROPIC_TEXT,
			{ type: 'message_delta', delta: { stop_reason: 'end_turn' } },
			{ type: 'message_stop' }
		);

		const out = await cutAfterFirstOutput(tap.observe(upstream));

		expect(out).toContain('message_stop');
		expect(out).not.toContain('event: error');
		expect(recordMock).toHaveBeenCalledTimes(1);
		expect(recordMock.mock.calls[0][0]).toMatchObject({ source: 'claude', stopReason: 'end_turn', error: null });
	});

	it('adds no second error to a /v1/messages answer the provider already failed', async () => {
		const tap = new AnthropicSseTap({
			onEnd: (summary) => CompletionRequestTelemetry.recordMessagesStream(context('claude'), summary)
		});
		const upstream = hanging(ANTHROPIC_TEXT, { type: 'error', error: { type: 'api_error', message: 'provider broke' } });

		const out = await cutAfterFirstOutput(tap.observe(upstream));

		expect(out).toContain('provider broke');
		expect(out).not.toContain('Ungate is restarting');
		expect(recordMock.mock.calls[0][0]).toMatchObject({ source: 'error', error: 'provider broke' });
	});

	it('adds no error to a /v1/responses answer that is already complete', async () => {
		const tap = new ResponsesSseTap('m', {
			onError: () => undefined,
			onEnd: (summary) => CompletionRequestTelemetry.recordCodexStream(context('openai'), summary)
		});
		const upstream = hanging(CODEX_TEXT, {
			type: 'response.completed',
			response: { usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } }
		});

		const out = await cutAfterFirstOutput(tap.observe(upstream));

		expect(out).toContain('response.completed');
		expect(out).not.toContain('response.failed');
		expect(recordMock).toHaveBeenCalledTimes(1);
		expect(recordMock.mock.calls[0][0]).toMatchObject({ source: 'openai', stopReason: 'end_turn', error: null });
	});

	it('ends /v1/responses with response.failed and does not blame the provider', async () => {
		const tap = new ResponsesSseTap('m', {
			onError: () => undefined,
			onEnd: (summary) => CompletionRequestTelemetry.recordCodexStream(context('openai'), summary)
		});

		const out = await cutAfterFirstOutput(tap.observe(hanging(CODEX_TEXT)));

		expect(out).toContain('event: response.failed');
		expect(recordMock.mock.calls[0][0]).toMatchObject({
			source: 'openai',
			stopReason: 'aborted',
			error: 'Ungate shut down before the stream finished'
		});
	});
});
