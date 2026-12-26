import { afterEach, describe, expect, it, vi } from 'vitest';

import { RequestHeuristics } from 'src/metrics/request-heuristics';
import openaiPlugin from 'src/routes/openai';

import { withPlugin } from '../test-harness';

const resolveForChatCompletionMock = vi.fn();
const proxyMiniMaxRequestMock = vi.fn();
const proxyOpenAIRequestMock = vi.fn();
const proxyRequestMock = vi.fn();
const geminiProxyMock = vi.fn();
const requestsRecordMock = vi.fn();
const lastStopReasonMock = vi.fn();
const cursorInvokeMock = vi.fn();

vi.mock('src/proxy/cursor-bridge-client', () => ({
	cursorBridgeClient: {
		invoke: (...args: unknown[]) => cursorInvokeMock(...args)
	}
}));

vi.mock('src/proxy/gemini-client', () => ({
	GeminiClient: {
		proxy: (...args: unknown[]) => geminiProxyMock(...args)
	}
}));

vi.mock('src/database/model-mappings', () => ({
	ModelMappings: {
		resolveForChatCompletion: (...args: unknown[]) => resolveForChatCompletionMock(...args)
	}
}));

vi.mock('src/proxy/minimax-client', () => ({
	proxyMiniMaxRequest: (...args: unknown[]) => proxyMiniMaxRequestMock(...args)
}));

vi.mock('src/proxy/proxy-client', () => ({
	proxyOpenAIRequest: (...args: unknown[]) => proxyOpenAIRequestMock(...args)
}));

vi.mock('src/proxy/anthropic-client', () => ({
	proxyRequest: (...args: unknown[]) => proxyRequestMock(...args)
}));

vi.mock('src/database/requests', () => ({
	Requests: {
		record: (...args: unknown[]) => requestsRecordMock(...args),
		lastStopReasonForSession: (...args: unknown[]) => lastStopReasonMock(...args)
	}
}));

vi.mock('src/adapter/openai-to-anthropic', () => ({
	openaiToAnthropic: vi.fn((body: Record<string, unknown>) => ({
		model: 'claude-sonnet-4-6',
		max_tokens: 1024,
		messages: body.messages ?? [],
		stream: body.stream ?? false
	}))
}));

function anthropicSseResponse(lines: string[]): Response {
	const stream = new ReadableStream<Uint8Array>({
		start(controller) {
			const encoder = new TextEncoder();
			controller.enqueue(encoder.encode(`${lines.join('\n')}\n`));
			controller.close();
		}
	});

	return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

describe('routes-openai', () => {
	afterEach(() => {
		vi.clearAllMocks();
	});

	it.each([
		['ungate-grok-4.7-high', true],
		['grok-4.7-high', false],
		['my-custom-cursor-model', true],
		['ungate-grok-4.7', false]
	] as const)('returns terminal billing denial for %s (stream=%s) without fallback', async (model, stream) => {
		resolveForChatCompletionMock.mockReturnValueOnce({
			provider: 'cursor',
			upstreamModel: 'grok-4.7-high',
			toolMode: null
		});
		cursorInvokeMock.mockImplementationOnce(async function* () {
			await Promise.resolve();
			yield { kind: 'end', error: { kind: 'billing_blocked', message: 'Subscription-only billing cannot be guaranteed.' } };
		});
		const app = await withPlugin(openaiPlugin, { apiKey: 'secret' });
		const response = await app.inject({
			method: 'POST',
			url: '/v1/chat/completions',
			headers: { 'x-api-key': 'secret' },
			payload: { model, messages: [{ role: 'user', content: 'hi' }], stream }
		});
		expect(response.statusCode).toBe(403);
		expect(response.json()).toMatchObject({ error: { code: 'billing_blocked' } });
		expect(cursorInvokeMock).toHaveBeenCalledTimes(1);
		expect(proxyRequestMock).not.toHaveBeenCalled();
		expect(proxyOpenAIRequestMock).not.toHaveBeenCalled();
		expect(proxyMiniMaxRequestMock).not.toHaveBeenCalled();
		await app.close();
	});

	it('routes to minimax and returns non-stream response with headers', async () => {
		resolveForChatCompletionMock.mockReturnValueOnce({ provider: 'minimax', upstreamModel: 'mini-up' });
		proxyMiniMaxRequestMock.mockResolvedValueOnce({
			response: new Response(JSON.stringify({ id: 'minimax-ok' }), {
				status: 200,
				headers: { 'content-type': 'application/json' }
			}),
			context: {
				startTime: Date.now(),
				model: 'mini-up',
				source: 'minimax',
				reverseToolMapping: {},
				inputTokens: 1,
				outputTokens: 2,
				bodyJson: null
			}
		});

		const app = await withPlugin(openaiPlugin, { apiKey: 'secret' });
		const response = await app.inject({
			method: 'POST',
			url: '/v1/chat/completions',
			headers: { 'x-api-key': 'secret' },
			payload: { model: 'minimax-chat', messages: [{ role: 'user', content: 'hi' }], stream: false }
		});

		expect(response.statusCode).toBe(200);
		expect(response.json()).toEqual({ id: 'minimax-ok' });
		expect(response.headers['x-request-id']).toBeTruthy();
		expect(response.headers['openai-processing-ms']).toBeTruthy();
		expect(response.headers['openai-version']).toBe('2020-10-01');
		expect(requestsRecordMock).toHaveBeenCalledWith(expect.objectContaining({ clientId: 'cursor' }));
		await app.close();
	});

	it('routes to openai provider and handles upstream error payload', async () => {
		resolveForChatCompletionMock.mockReturnValueOnce({
			provider: 'openai',
			upstreamModel: 'gpt-up',
			reasoningBudget: null,
			serviceTier: null
		});
		proxyOpenAIRequestMock.mockResolvedValueOnce({
			response: new Response(JSON.stringify({ error: { message: 'upstream failed' } }), { status: 429 }),
			context: { startTime: Date.now(), model: 'gpt-up', source: 'openai', reverseToolMapping: {} }
		});

		const app = await withPlugin(openaiPlugin, { apiKey: 'secret' });
		const response = await app.inject({
			method: 'POST',
			url: '/v1/chat/completions',
			headers: { authorization: 'Bearer secret' },
			payload: { model: 'gpt-5.4', messages: [{ role: 'user', content: 'hi' }], stream: false }
		});

		expect(response.statusCode).toBe(429);
		expect(response.json().error.message).toBe('upstream failed');
		expect(response.headers['openai-version']).toBe('2020-10-01');
		await app.close();
	});

	it.each([
		{ stopReason: 'aborted', status: 499, source: 'openai' },
		{ stopReason: 'error', status: 429, source: 'error' }
	])('records an OpenAI request that ended as $stopReason with source $source', async ({ stopReason, status, source }) => {
		resolveForChatCompletionMock.mockReturnValueOnce({ provider: 'openai', upstreamModel: 'gpt-up' });
		proxyOpenAIRequestMock.mockResolvedValueOnce({
			response: new Response(JSON.stringify({ error: { message: 'ended early' } }), { status }),
			context: { startTime: Date.now(), model: 'gpt-up', source: 'openai', reverseToolMapping: {}, telemetry: { stopReason } }
		});

		const app = await withPlugin(openaiPlugin, { apiKey: 'secret' });
		await app.inject({
			method: 'POST',
			url: '/v1/chat/completions',
			headers: { 'x-api-key': 'secret' },
			payload: { model: 'gpt-5.4', messages: [{ role: 'user', content: 'hi' }], stream: true }
		});

		expect(requestsRecordMock).toHaveBeenCalledTimes(1);
		expect(requestsRecordMock.mock.calls[0][0]).toMatchObject({ source, stopReason });
		await app.close();
	});

	it.each([
		{ provider: 'claude', proxyMock: proxyRequestMock, previous: 'max_tokens', continuation: true },
		{ provider: 'claude', proxyMock: proxyRequestMock, previous: 'end_turn', continuation: false },
		{ provider: 'openai', proxyMock: proxyOpenAIRequestMock, previous: 'max_tokens', continuation: true },
		{ provider: 'openai', proxyMock: proxyOpenAIRequestMock, previous: 'end_turn', continuation: false },
		{ provider: 'minimax', proxyMock: proxyMiniMaxRequestMock, previous: 'max_tokens', continuation: true },
		{ provider: 'minimax', proxyMock: proxyMiniMaxRequestMock, previous: 'end_turn', continuation: false }
	])(
		'records request telemetry for $provider after $previous with continuation=$continuation',
		async ({ provider, proxyMock, previous, continuation }) => {
			const sessionKey = RequestHeuristics.sessionKey('first prompt');
			resolveForChatCompletionMock.mockReturnValueOnce({
				id: 'mapped-id',
				provider,
				upstreamModel: 'up',
				reasoningBudget: 'high'
			});
			lastStopReasonMock.mockReturnValueOnce(previous);
			proxyMock.mockResolvedValueOnce({
				response: new Response(
					JSON.stringify({
						id: 'msg_1',
						type: 'message',
						role: 'assistant',
						model: 'up',
						stop_reason: 'end_turn',
						content: [{ type: 'text', text: 'done' }],
						usage: { input_tokens: 1, output_tokens: 2 }
					}),
					{ status: 200, headers: { 'content-type': 'application/json' } }
				),
				context: { startTime: Date.now(), model: 'up', source: provider, reverseToolMapping: {} }
			});

			const app = await withPlugin(openaiPlugin, { apiKey: 'secret' });
			const response = await app.inject({
				method: 'POST',
				url: '/v1/chat/completions',
				headers: { 'x-api-key': 'secret' },
				payload: {
					model: 'alias',
					messages: [
						{ role: 'user', content: 'first prompt' },
						{ role: 'assistant', content: 'reply' },
						{ role: 'user', content: 'next' }
					],
					stream: false
				}
			});

			expect(response.statusCode).toBe(200);
			expect(lastStopReasonMock).toHaveBeenCalledWith(sessionKey);
			expect(requestsRecordMock).toHaveBeenCalledTimes(1);
			expect(requestsRecordMock.mock.calls[0][0]).toMatchObject({
				source: provider,
				sessionKey,
				turnIndex: 1,
				messageCount: 3,
				continuation,
				reasoningTier: 'high',
				model: 'up',
				mappingId: 'mapped-id'
			});
			await app.close();
		}
	);

	it('routes to mapped openai and returns JSON success with reasoning forwarded upstream', async () => {
		resolveForChatCompletionMock.mockReturnValueOnce({
			provider: 'openai',
			upstreamModel: 'gpt-up',
			reasoningBudget: 'high',
			serviceTier: 'priority'
		});
		proxyOpenAIRequestMock.mockResolvedValueOnce({
			response: new Response(JSON.stringify({ id: 'chatcmpl-ok', choices: [{ message: { content: 'done' } }] }), {
				status: 200,
				headers: { 'content-type': 'application/json' }
			}),
			context: {
				startTime: Date.now(),
				model: 'gpt-up',
				source: 'openai',
				reverseToolMapping: {},
				inputTokens: 3,
				outputTokens: 4
			}
		});

		const app = await withPlugin(openaiPlugin, { apiKey: 'secret' });
		const response = await app.inject({
			method: 'POST',
			url: '/v1/chat/completions',
			headers: { 'x-api-key': 'secret' },
			payload: { model: 'gpt-alias', messages: [{ role: 'user', content: 'hi' }], stream: false }
		});

		expect(response.statusCode).toBe(200);
		expect(response.json()).toEqual({ id: 'chatcmpl-ok', choices: [{ message: { content: 'done' } }] });
		expect(response.headers['x-request-id']).toBeTruthy();
		expect(response.headers['openai-version']).toBe('2020-10-01');
		expect(requestsRecordMock).toHaveBeenCalled();
		expect(proxyOpenAIRequestMock).toHaveBeenCalledWith(
			expect.objectContaining({
				model: 'gpt-up',
				reasoning: { effort: 'high' },
				service_tier: 'priority'
			}),
			'openai',
			expect.any(AbortSignal),
			expect.objectContaining({ clientId: 'cursor' })
		);
		await app.close();
	});

	it('routes a gemini mapping to the Gemini client and never falls through to Claude', async () => {
		const mapping = {
			id: 'ungate-gemini-4-carbon-medium',
			provider: 'gemini',
			upstreamModel: 'gemini-4-carbon',
			reasoningBudget: 'medium'
		};
		resolveForChatCompletionMock.mockReturnValueOnce(mapping);
		geminiProxyMock.mockResolvedValueOnce({
			response: new Response(JSON.stringify({ id: 'chatcmpl-gemini', choices: [{ message: { content: 'hi' } }] }), {
				status: 200,
				headers: { 'content-type': 'application/json' }
			}),
			context: { startTime: Date.now(), model: 'gemini-4-carbon', source: 'gemini', inputTokens: 5, outputTokens: 6 }
		});

		const app = await withPlugin(openaiPlugin, { apiKey: 'secret' });
		const response = await app.inject({
			method: 'POST',
			url: '/v1/chat/completions',
			headers: { 'x-api-key': 'secret' },
			payload: { model: 'ungate-gemini-4-carbon-medium', messages: [{ role: 'user', content: 'hi' }], stream: false }
		});

		expect(response.statusCode).toBe(200);
		expect(response.json()).toEqual({ id: 'chatcmpl-gemini', choices: [{ message: { content: 'hi' } }] });
		expect(geminiProxyMock).toHaveBeenCalledWith(
			expect.objectContaining({ model: 'ungate-gemini-4-carbon-medium' }),
			mapping,
			expect.any(AbortSignal)
		);
		expect(proxyRequestMock).not.toHaveBeenCalled();
		expect(proxyOpenAIRequestMock).not.toHaveBeenCalled();
		expect(proxyMiniMaxRequestMock).not.toHaveBeenCalled();
		expect(requestsRecordMock).toHaveBeenCalledWith(
			expect.objectContaining({ source: 'gemini', inputTokens: 5, outputTokens: 6 })
		);
		await app.close();
	});

	it.each([
		{ stopReason: 'aborted', status: 499, source: 'gemini' },
		{ stopReason: 'error', status: 502, source: 'error' }
	])('records a failed gemini request with stopReason $stopReason as source $source', async ({ stopReason, status, source }) => {
		resolveForChatCompletionMock.mockReturnValueOnce({ id: 'g', provider: 'gemini', upstreamModel: 'gemini-4-carbon' });
		geminiProxyMock.mockResolvedValueOnce({
			response: new Response(JSON.stringify({ error: { message: 'failed', type: 'api_error' } }), { status }),
			context: { startTime: Date.now(), model: 'g', source: 'gemini', telemetry: { stopReason } }
		});

		const app = await withPlugin(openaiPlugin, { apiKey: 'secret' });
		const response = await app.inject({
			method: 'POST',
			url: '/v1/chat/completions',
			headers: { 'x-api-key': 'secret' },
			payload: { model: 'g', messages: [{ role: 'user', content: 'hi' }] }
		});

		expect(response.statusCode).toBe(status);
		expect(requestsRecordMock).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ source, stopReason }));
		await app.close();
	});

	it('routes to anthropic provider and maps successful response', async () => {
		resolveForChatCompletionMock.mockReturnValueOnce(null);
		proxyRequestMock.mockResolvedValueOnce({
			response: new Response(
				JSON.stringify({
					id: 'msg_1',
					type: 'message',
					role: 'assistant',
					model: 'claude-sonnet-4-6',
					stop_reason: 'end_turn',
					stop_sequence: null,
					content: [{ type: 'text', text: 'hello' }],
					usage: { input_tokens: 1, output_tokens: 2 }
				}),
				{ status: 200, headers: { 'content-type': 'application/json' } }
			),
			context: {
				startTime: Date.now(),
				model: 'claude-sonnet-4-6',
				source: 'claude',
				reverseToolMapping: {},
				inputTokens: 1,
				outputTokens: 2
			}
		});

		const app = await withPlugin(openaiPlugin, { apiKey: 'secret' });
		const response = await app.inject({
			method: 'POST',
			url: '/v1/chat/completions',
			headers: { 'x-api-key': 'secret' },
			payload: { model: 'claude-4.6-sonnet', messages: [{ role: 'user', content: 'hello' }], stream: false }
		});

		expect(response.statusCode).toBe(200);
		expect(response.json().object).toBe('chat.completion');
		expect(response.headers['x-request-id']).toBeTruthy();
		expect(requestsRecordMock).toHaveBeenCalled();
		await app.close();
	});

	it('routes to minimax by model name prefix when DB mapping is absent', async () => {
		resolveForChatCompletionMock.mockReturnValueOnce(null);
		proxyMiniMaxRequestMock.mockResolvedValueOnce({
			response: new Response(JSON.stringify({ id: 'mm-prefix' }), {
				status: 200,
				headers: { 'content-type': 'application/json' }
			}),
			context: {
				startTime: Date.now(),
				model: 'minimax-raw',
				source: 'minimax',
				reverseToolMapping: {},
				inputTokens: 0,
				outputTokens: 1,
				bodyJson: { id: 'mm-prefix' }
			}
		});

		const app = await withPlugin(openaiPlugin, { apiKey: 'secret' });
		const response = await app.inject({
			method: 'POST',
			url: '/v1/chat/completions',
			headers: { 'x-api-key': 'secret' },
			payload: { model: 'minimax-by-name', messages: [{ role: 'user', content: 'hi' }], stream: false }
		});

		expect(response.statusCode).toBe(200);
		expect(response.json()).toEqual({ id: 'mm-prefix' });
		expect(proxyMiniMaxRequestMock).toHaveBeenCalledTimes(1);
		expect(proxyMiniMaxRequestMock.mock.calls[0][0]).toMatchObject({
			model: 'minimax-by-name',
			stream: false
		});
		await app.close();
	});

	it('routes to minimax and maps upstream HTTP error when body is not JSON object', async () => {
		resolveForChatCompletionMock.mockReturnValueOnce({ provider: 'minimax', upstreamModel: 'mini-up' });
		proxyMiniMaxRequestMock.mockResolvedValueOnce({
			response: new Response(null, { status: 502 }),
			context: { startTime: Date.now(), model: 'mini-up', source: 'minimax', reverseToolMapping: {} }
		});

		const app = await withPlugin(openaiPlugin, { apiKey: 'secret' });
		const response = await app.inject({
			method: 'POST',
			url: '/v1/chat/completions',
			headers: { 'x-api-key': 'secret' },
			payload: { model: 'minimax-chat', messages: [{ role: 'user', content: 'hi' }], stream: false }
		});

		expect(response.statusCode).toBe(502);
		expect(response.json().error.message).toBe('HTTP 502');
		expect(requestsRecordMock).toHaveBeenCalled();
		await app.close();
	});

	it('routes to claude and sanitizes model id prefix in error message', async () => {
		resolveForChatCompletionMock.mockReturnValueOnce(null);
		proxyRequestMock.mockResolvedValueOnce({
			response: new Response(
				JSON.stringify({
					error: { message: 'invalid model: x-sonnet-9', type: 'invalid_request_error' }
				}),
				{ status: 400, headers: { 'content-type': 'application/json' } }
			),
			context: { startTime: Date.now(), model: 'claude-sonnet-4-6', source: 'claude', reverseToolMapping: {} }
		});

		const app = await withPlugin(openaiPlugin, { apiKey: 'secret' });
		const response = await app.inject({
			method: 'POST',
			url: '/v1/chat/completions',
			headers: { 'x-api-key': 'secret' },
			payload: { model: 'claude-4.6-sonnet', messages: [{ role: 'user', content: 'hello' }], stream: false }
		});

		expect(response.statusCode).toBe(400);
		expect(response.json().error.message).toBe('invalid model: sonnet-9');
		expect(response.json().error.type).toBe('invalid_request_error');
		await app.close();
	});

	it.each([
		{ stopReason: 'aborted', status: 499, source: 'claude', telemetry: { stopReason: 'aborted' } },
		{ stopReason: 'error', status: 429, source: 'error', telemetry: undefined }
	])(
		'records a Claude request that ended as $stopReason with source $source',
		async ({ stopReason, status, source, telemetry }) => {
			resolveForChatCompletionMock.mockReturnValueOnce(null);
			proxyRequestMock.mockResolvedValueOnce({
				response: new Response(JSON.stringify({ error: { message: 'ended early', type: 'api_error' } }), { status }),
				context: { startTime: Date.now(), model: 'claude-sonnet-4-6', source, reverseToolMapping: {}, telemetry }
			});

			const app = await withPlugin(openaiPlugin, { apiKey: 'secret' });
			const response = await app.inject({
				method: 'POST',
				url: '/v1/chat/completions',
				headers: { 'x-api-key': 'secret' },
				payload: { model: 'claude-4.6-sonnet', messages: [{ role: 'user', content: 'hi' }], stream: true }
			});

			expect(response.statusCode).toBe(status);
			expect(requestsRecordMock).toHaveBeenCalledTimes(1);
			expect(requestsRecordMock.mock.calls[0][0]).toMatchObject({ source, stopReason });
			await app.close();
		}
	);

	it('handles a non-JSON claude error body without crashing', async () => {
		resolveForChatCompletionMock.mockReturnValueOnce(null);
		proxyRequestMock.mockResolvedValueOnce({
			response: new Response('upstream temporarily unavailable', {
				status: 529,
				headers: { 'content-type': 'text/plain' }
			}),
			context: { startTime: Date.now(), model: 'claude-sonnet-4-6', source: 'claude', reverseToolMapping: {} }
		});

		const app = await withPlugin(openaiPlugin, { apiKey: 'secret' });
		const response = await app.inject({
			method: 'POST',
			url: '/v1/chat/completions',
			headers: { 'x-api-key': 'secret' },
			payload: { model: 'claude-4.6-sonnet', messages: [{ role: 'user', content: 'hello' }], stream: false }
		});

		expect(response.statusCode).toBe(529);
		expect(response.json().error.message).toBe('HTTP 529');
		await app.close();
	});

	it('routes to mapped openai with streaming passthrough', async () => {
		const stream = new ReadableStream({
			start(controller) {
				controller.close();
			}
		});
		resolveForChatCompletionMock.mockReturnValueOnce({
			provider: 'openai',
			upstreamModel: 'gpt-up',
			reasoningBudget: null,
			serviceTier: null
		});
		proxyOpenAIRequestMock.mockResolvedValueOnce({
			response: new Response(stream, {
				status: 200,
				headers: { 'content-type': 'text/event-stream', 'content-encoding': 'gzip' }
			}),
			context: { startTime: Date.now(), model: 'gpt-up', source: 'openai', reverseToolMapping: {} }
		});

		const app = await withPlugin(openaiPlugin, { apiKey: 'secret' });
		const response = await app.inject({
			method: 'POST',
			url: '/v1/chat/completions',
			headers: { 'x-api-key': 'secret' },
			payload: { model: 'gpt-5.4', messages: [{ role: 'user', content: 'hi' }], stream: true }
		});

		expect(response.statusCode).toBe(200);
		expect(response.headers['content-type']).toContain('text/event-stream');
		await app.close();
	});

	it('forwards type, code and retry-after of an OpenAI usage-limit error', async () => {
		resolveForChatCompletionMock.mockReturnValueOnce({ provider: 'openai', upstreamModel: 'gpt-up' });
		const error = { message: 'Limit reached', type: 'usage_limit_reached', code: 'usage_limit_reached' };
		proxyOpenAIRequestMock.mockResolvedValueOnce({
			response: new Response(JSON.stringify({ error }), {
				status: 429,
				headers: { 'content-type': 'application/json', 'retry-after': '42' }
			}),
			context: { startTime: Date.now(), model: 'gpt-up', source: 'error', reverseToolMapping: {} }
		});

		const app = await withPlugin(openaiPlugin, { apiKey: 'secret' });
		const response = await app.inject({
			method: 'POST',
			url: '/v1/chat/completions',
			headers: { 'x-api-key': 'secret' },
			payload: { model: 'gpt-5.4', messages: [{ role: 'user', content: 'hi' }], stream: true }
		});

		expect(response.statusCode).toBe(429);
		expect(response.json()).toEqual({ error });
		expect(response.headers['retry-after']).toBe('42');
		await app.close();
	});

	it.each([
		{ telemetryDeferred: true, records: 0 },
		{ telemetryDeferred: undefined, records: 1 }
	])('OpenAI stream with telemetryDeferred=$telemetryDeferred records $records rows', async ({ telemetryDeferred, records }) => {
		resolveForChatCompletionMock.mockReturnValueOnce({ provider: 'openai', upstreamModel: 'gpt-up' });
		proxyOpenAIRequestMock.mockResolvedValueOnce({
			response: new Response('data: [DONE]\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } }),
			context: { startTime: Date.now(), model: 'gpt-up', source: 'openai', reverseToolMapping: {}, telemetryDeferred }
		});

		const app = await withPlugin(openaiPlugin, { apiKey: 'secret' });
		const response = await app.inject({
			method: 'POST',
			url: '/v1/chat/completions',
			headers: { 'x-api-key': 'secret' },
			payload: { model: 'gpt-5.4', messages: [{ role: 'user', content: 'hi' }], stream: true }
		});

		expect(response.statusCode).toBe(200);
		expect(response.body).toContain('[DONE]');
		expect(requestsRecordMock).toHaveBeenCalledTimes(records);
		await app.close();
	});

	it('routes to minimax with streaming and records usage', async () => {
		const sse = 'data: {"choices":[{"delta":{"content":"hi"}}]}\n\n';
		const stream = new ReadableStream({
			start(controller) {
				controller.enqueue(new TextEncoder().encode(sse));
				controller.close();
			}
		});
		resolveForChatCompletionMock.mockReturnValueOnce({ provider: 'minimax', upstreamModel: 'mini-up' });
		proxyMiniMaxRequestMock.mockResolvedValueOnce({
			response: new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
			context: { startTime: Date.now(), model: 'mini-up', source: 'minimax', reverseToolMapping: {} }
		});

		const app = await withPlugin(openaiPlugin, { apiKey: 'secret' });
		const response = await app.inject({
			method: 'POST',
			url: '/v1/chat/completions',
			headers: { 'x-api-key': 'secret' },
			payload: { model: 'minimax-chat', messages: [{ role: 'user', content: 'hi' }], stream: true }
		});

		expect(response.statusCode).toBe(200);
		expect(requestsRecordMock).toHaveBeenCalled();
		await app.close();
	});

	it('routes to claude with streaming via OpenAI stream mapper', async () => {
		resolveForChatCompletionMock.mockReturnValueOnce(null);
		proxyRequestMock.mockResolvedValueOnce({
			response: anthropicSseResponse([
				'data: {"type":"message_start","message":{"usage":{"input_tokens":5,"output_tokens":0,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}}',
				'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"streamed"}}',
				'data: {"type":"message_delta","usage":{"output_tokens":2}}',
				'data: {"type":"message_stop"}'
			]),
			context: { startTime: Date.now(), model: 'claude-sonnet-4-6', source: 'claude', reverseToolMapping: {} }
		});

		const app = await withPlugin(openaiPlugin, { apiKey: 'secret' });
		const response = await app.inject({
			method: 'POST',
			url: '/v1/chat/completions',
			headers: { 'x-api-key': 'secret' },
			payload: { model: 'claude-4.6-sonnet', messages: [{ role: 'user', content: 'hello' }], stream: true }
		});

		expect(response.statusCode).toBe(200);
		expect(response.headers['content-type']).toContain('text/event-stream');
		expect(requestsRecordMock).toHaveBeenCalled();
		await app.close();
	});

	it.each([
		{
			outcome: 'a MiniMax error',
			provider: 'minimax',
			proxyMock: proxyMiniMaxRequestMock,
			createResponse: () => new Response(null, { status: 502 }),
			expected: { source: 'error', stopReason: 'error' }
		},
		{
			outcome: 'a MiniMax stream',
			provider: 'minimax',
			proxyMock: proxyMiniMaxRequestMock,
			createResponse: () =>
				anthropicSseResponse(['data: {"choices":[{"delta":{"content":"hi"},"finish_reason":"stop"}]}', 'data: [DONE]']),
			expected: { source: 'minimax', stream: true }
		},
		{
			outcome: 'a Claude stream',
			provider: 'claude',
			proxyMock: proxyRequestMock,
			createResponse: () =>
				anthropicSseResponse([
					'data: {"type":"message_start","message":{"usage":{"input_tokens":5,"output_tokens":0}}}',
					'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"hi"}}',
					'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2}}',
					'data: {"type":"message_stop"}'
				]),
			expected: { source: 'claude', stream: true }
		}
	])('records the mapping id of $outcome', async ({ provider, proxyMock, createResponse, expected }) => {
		resolveForChatCompletionMock.mockReturnValueOnce({ id: 'mapped-id', provider, upstreamModel: 'up' });
		proxyMock.mockResolvedValueOnce({
			response: createResponse(),
			context: { startTime: Date.now(), model: 'up', source: provider, reverseToolMapping: {} }
		});

		const app = await withPlugin(openaiPlugin, { apiKey: 'secret' });
		await app.inject({
			method: 'POST',
			url: '/v1/chat/completions',
			headers: { 'x-api-key': 'secret' },
			payload: { model: 'alias', messages: [{ role: 'user', content: 'hi' }], stream: true }
		});

		expect(requestsRecordMock).toHaveBeenCalledTimes(1);
		expect(requestsRecordMock.mock.calls[0][0]).toMatchObject({ mappingId: 'mapped-id', ...expected });
		await app.close();
	});

	it('returns 400 on handler exception', async () => {
		resolveForChatCompletionMock.mockImplementationOnce(() => {
			throw new Error('boom');
		});

		const app = await withPlugin(openaiPlugin, { apiKey: 'secret' });
		const response = await app.inject({
			method: 'POST',
			url: '/v1/chat/completions',
			headers: { 'x-api-key': 'secret' },
			payload: { model: 'm', messages: [{ role: 'user', content: 'x' }], stream: false }
		});

		expect(response.statusCode).toBe(400);
		expect(response.json().error.type).toBe('invalid_request_error');
		await app.close();
	});
});
