import { Requests } from 'src/database/requests';
import { CompletionErrorMapper } from 'src/orchestration/openai/error-mapper';
import { logger } from 'src/utils/logger';

import { RequestHeuristics } from './request-heuristics';

import type { ModelMappingConfig, RequestRecord, RequestTelemetry } from '@ungate/shared';
import type { FastifyReply } from 'fastify';
import type { AnthropicStreamSummary } from 'src/streaming/anthropic-sse-tap';
import type { OpenAIChatRequest } from 'src/types/openai';
import type { RequestContext } from 'src/types/proxy';

const MAX_ERROR_LENGTH = 500;

export class CompletionRequestTelemetry {
	/**
	 * Mapping id plus session, turn and continuation estimates. Never throws: telemetry must not block a
	 * completion. The mapping id is kept even when the estimates fail.
	 */
	static fromRequest(body: OpenAIChatRequest, mapping: ModelMappingConfig | null): RequestTelemetry {
		const telemetry: RequestTelemetry = {};

		if (mapping) {
			telemetry.mappingId = mapping.id;
		}

		try {
			const heuristics = RequestHeuristics.compute({
				body,
				reasoningTier: mapping?.reasoningBudget,
				previousStopReason: (sessionKey) => Requests.lastStopReasonForSession(sessionKey)
			});

			return { ...telemetry, ...heuristics };
		} catch (error) {
			logger.error(`Request heuristics failed: ${String(error)}`);

			return telemetry;
		}
	}

	static recordAndApplyProxyHeaders(reply: FastifyReply, latencyMs: number, record: RequestRecord): number {
		const requestId = this.record(record);
		this.applyProxyHeaders(reply, latencyMs);

		return requestId;
	}

	static record(record: RequestRecord): number {
		return Requests.record(record);
	}

	/** One row for a `/v1/messages` stream, written when the stream ends. */
	static recordMessagesStream(context: RequestContext, summary: AnthropicStreamSummary): void {
		let source = context.source;
		let error: string | null = null;

		if (summary.error) {
			error = summary.error.slice(0, MAX_ERROR_LENGTH);
		}

		if (summary.stopReason === 'error' && error) {
			source = 'error';
		}

		let firstTokenMs: number | null = null;

		if (summary.firstTokenAt !== null) {
			firstTokenMs = summary.firstTokenAt - context.startTime;
		}

		this.record({
			...context.telemetry,
			model: context.model,
			source,
			inputTokens: summary.inputTokens,
			outputTokens: summary.outputTokens,
			cacheReadTokens: summary.cacheReadTokens,
			cacheCreationTokens: summary.cacheCreationTokens,
			reasoningChars: summary.reasoningChars,
			stopReason: summary.stopReason,
			toolCallCount: summary.toolNames.length,
			toolNames: summary.toolNames.map((name) => context.reverseToolMapping[name] ?? name),
			stream: true,
			latencyMs: Date.now() - context.startTime,
			firstTokenMs,
			error
		});
	}

	/**
	 * One row for a buffered `/v1/messages` response, including failures answered before a stream started.
	 * Never throws: a failed write must not replace the provider's answer.
	 */
	static async recordMessagesResponse(context: RequestContext, response: Response): Promise<void> {
		const record: RequestRecord = {
			...context.telemetry,
			model: context.model,
			source: context.source,
			inputTokens: context.inputTokens ?? 0,
			outputTokens: context.outputTokens ?? 0,
			stream: false,
			latencyMs: Date.now() - context.startTime,
			error: null
		};

		try {
			// A client cancel also arrives as a non-2xx response, but it is not a provider failure.
			if (!response.ok && context.telemetry?.stopReason !== 'aborted') {
				const { message } = await CompletionErrorMapper.openAiUpstreamErrorPayload(response.clone());
				record.source = 'error';
				record.stopReason = 'error';
				record.error = message.slice(0, MAX_ERROR_LENGTH);
			}

			this.record(record);
		} catch (error) {
			logger.error(`Recording /v1/messages usage failed: ${String(error)}`);
		}
	}

	static applyProxyHeaders(reply: FastifyReply, latencyMs: number): void {
		reply.header('x-request-id', `req_${Date.now()}`);
		reply.header('openai-processing-ms', latencyMs.toString());
		reply.header('openai-version', '2020-10-01');
	}
}
