import { afterEach, describe, expect, it, vi } from 'vitest';

const requestRecordMock = vi.hoisted(() => vi.fn());

vi.mock('src/database/requests', () => ({
	Requests: { record: (...args: unknown[]) => requestRecordMock(...args) }
}));

import { CompletionRequestTelemetry } from 'src/metrics/completion-request-telemetry';

import type { RequestContext } from 'src/types/proxy';

const context = (fields: Partial<RequestContext> = {}): RequestContext => ({
	model: 'claude-sonnet-4-6',
	source: 'claude',
	startTime: Date.now(),
	reverseToolMapping: {},
	...fields
});

describe('CompletionRequestTelemetry for /v1/messages', () => {
	afterEach(() => {
		requestRecordMock.mockReset();
	});

	it('records a request the client cancelled before the answer as aborted, not as a failure', async () => {
		const cancelled = Response.json({ error: { message: 'Client closed request' } }, { status: 499 });

		await CompletionRequestTelemetry.recordMessagesResponse(
			context({ telemetry: { stopReason: 'aborted', clientId: 'script' } }),
			cancelled
		);

		expect(requestRecordMock).toHaveBeenCalledTimes(1);
		expect(requestRecordMock).toHaveBeenCalledWith(
			expect.objectContaining({ source: 'claude', stopReason: 'aborted', error: null, clientId: 'script' })
		);
	});

	it('cuts a long upstream error to 500 characters', async () => {
		const failed = Response.json({ error: { message: 'x'.repeat(600) } }, { status: 500 });

		await CompletionRequestTelemetry.recordMessagesResponse(context(), failed);

		expect(requestRecordMock).toHaveBeenCalledWith(expect.objectContaining({ source: 'error', error: 'x'.repeat(500) }));
	});

	it.each([
		{ name: 'a stream the client cancelled', stopReason: 'aborted' as const, error: 'Client cancelled stream' },
		{ name: 'a model refusal', stopReason: 'error' as const, error: null }
	])('keeps the provider as the source of $name', ({ stopReason, error }) => {
		CompletionRequestTelemetry.recordMessagesStream(context(), {
			inputTokens: 1,
			outputTokens: 1,
			cacheReadTokens: null,
			cacheCreationTokens: null,
			reasoningChars: null,
			toolNames: [],
			firstTokenAt: null,
			stopReason,
			error
		});

		expect(requestRecordMock).toHaveBeenCalledWith(expect.objectContaining({ source: 'claude', stopReason, error }));
	});

	it('records the time to the first token and cuts a long stream error to 500 characters', () => {
		const startTime = 1_000_000;

		CompletionRequestTelemetry.recordMessagesStream(context({ startTime }), {
			inputTokens: 1,
			outputTokens: 1,
			cacheReadTokens: null,
			cacheCreationTokens: null,
			reasoningChars: null,
			toolNames: [],
			firstTokenAt: startTime + 120,
			stopReason: 'error',
			error: 'x'.repeat(600)
		});

		expect(requestRecordMock).toHaveBeenCalledWith(expect.objectContaining({ firstTokenMs: 120, error: 'x'.repeat(500) }));
	});

	it('records streamed tool calls under the names the client sent', () => {
		CompletionRequestTelemetry.recordMessagesStream(context({ reverseToolMapping: { Bash: 'run_terminal_cmd' } }), {
			inputTokens: 1,
			outputTokens: 1,
			cacheReadTokens: null,
			cacheCreationTokens: null,
			reasoningChars: null,
			toolNames: ['Bash', 'custom'],
			firstTokenAt: null,
			stopReason: 'tool_use',
			error: null
		});

		expect(requestRecordMock).toHaveBeenCalledWith(
			expect.objectContaining({ toolNames: ['run_terminal_cmd', 'custom'], toolCallCount: 2 })
		);
	});
});
