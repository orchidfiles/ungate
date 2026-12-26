import { Requests } from 'src/database/requests';
import { logger } from 'src/utils/logger';

import { RequestHeuristics } from './request-heuristics';

import type { ModelMappingConfig, RequestRecord, RequestTelemetry } from '@ungate/shared';
import type { FastifyReply } from 'fastify';
import type { OpenAIChatRequest } from 'src/types/openai';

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

	static applyProxyHeaders(reply: FastifyReply, latencyMs: number): void {
		reply.header('x-request-id', `req_${Date.now()}`);
		reply.header('openai-processing-ms', latencyMs.toString());
		reply.header('openai-version', '2020-10-01');
	}
}
