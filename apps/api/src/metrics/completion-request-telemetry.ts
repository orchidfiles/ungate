import { Requests } from 'src/database/requests';
import { logger } from 'src/utils/logger';

import { RequestHeuristics } from './request-heuristics';

import type { RequestRecord, RequestTelemetry } from '@ungate/shared';
import type { FastifyReply } from 'fastify';
import type { OpenAIChatRequest } from 'src/types/openai';

export class CompletionRequestTelemetry {
	/** Session, turn and continuation estimates. Never throws: telemetry must not block a completion. */
	static fromRequest(body: OpenAIChatRequest, reasoningTier: string | null | undefined): RequestTelemetry {
		try {
			return RequestHeuristics.compute({
				body,
				reasoningTier,
				previousStopReason: (sessionKey) => Requests.lastStopReasonForSession(sessionKey)
			});
		} catch (error) {
			logger.error(`Request heuristics failed: ${String(error)}`);

			return {};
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
