import { describe, expect, it, vi } from 'vitest';

const requestRecordMock = vi.hoisted(() => vi.fn());
const lastStopReasonMock = vi.hoisted(() => vi.fn());

vi.mock('src/database/requests', () => ({
	Requests: {
		record: (...args: unknown[]) => requestRecordMock(...args),
		lastStopReasonForSession: (...args: unknown[]) => lastStopReasonMock(...args)
	}
}));

import { CompletionRequestTelemetry } from 'src/metrics/completion-request-telemetry';

describe('CompletionRequestTelemetry', () => {
	it('keeps only the mapping id instead of throwing when the session lookup fails', () => {
		lastStopReasonMock.mockImplementationOnce(() => {
			throw new Error('database is locked');
		});

		const telemetry = CompletionRequestTelemetry.fromRequest(
			{
				model: 'm',
				messages: [
					{ role: 'user', content: 'hi' },
					{ role: 'assistant', content: 'hello' },
					{ role: 'user', content: 'next' }
				]
			},
			{
				id: 'opus-5.5-low',
				label: 'Opus 5.5 Low',
				provider: 'claude',
				upstreamModel: 'claude-opus-5-5',
				sortOrder: 0,
				reasoningBudget: 'low',
				serviceTier: null
			}
		);

		expect(lastStopReasonMock).toHaveBeenCalledTimes(1);
		expect(telemetry).toEqual({ mappingId: 'opus-5.5-low' });
	});

	it('computes telemetry without a mapping id when the model has no mapping', () => {
		const telemetry = CompletionRequestTelemetry.fromRequest(
			{ model: 'unknown', messages: [{ role: 'user', content: 'hi' }] },
			null
		);

		expect(telemetry.sessionKey).toEqual(expect.any(String));
		expect(telemetry).not.toHaveProperty('mappingId');
	});

	it('calls record before apply with the same reply and latency', () => {
		const order: string[] = [];

		requestRecordMock.mockImplementation(() => {
			order.push('record');

			return 321;
		});

		const reply = {
			header: () => {
				order.push('apply');
			}
		} as never;
		const record = {
			model: 'm',
			source: 'claude' as const,
			inputTokens: 1,
			outputTokens: 2,
			stream: false,
			latencyMs: 99
		};

		const requestId = CompletionRequestTelemetry.recordAndApplyProxyHeaders(reply, 99, record);

		expect(order[0]).toBe('record');
		expect(order.slice(1)).toEqual(['apply', 'apply', 'apply']);
		expect(requestRecordMock).toHaveBeenCalledWith(record);
		expect(requestId).toBe(321);
	});
});
