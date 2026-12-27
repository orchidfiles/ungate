import { CompletionRequestTelemetry, RequestHeuristics } from 'src/metrics';
import { CompletionStreamingGateway } from 'src/orchestration/openai';
import { ClientKeyAuth } from 'src/plugins/auth';
import { OpenAiClient } from 'src/proxy/openai-client';
import { ResponsesSseTap } from 'src/streaming/responses-sse-tap';
import { logger } from 'src/utils/logger';

import type { RequestTelemetry } from '@ungate/shared';
import type { FastifyPluginCallback } from 'fastify';
import type { IncomingHttpHeaders } from 'node:http';

/** Codex session and client headers kept on the way to the ChatGPT backend; auth is the pool's. */
const FORWARDED =
	/^(session[-_]id|thread-id|originator|version|user-agent|openai-beta|x-client-request-id|x-codex-.+|x-openai-.+)$/;

interface ResponsesRequestBody {
	model?: unknown;
	input?: unknown;
}

class ResponsesRoute {
	static isRequestBody(body: unknown): body is ResponsesRequestBody {
		return typeof body === 'object' && body !== null && !Array.isArray(body);
	}

	/** Node lowercases incoming header names. */
	static callerHeaders(headers: IncomingHttpHeaders): Record<string, string> {
		const forwarded: Record<string, string> = {};

		for (const [name, value] of Object.entries(headers)) {
			if (value === undefined || !FORWARDED.test(name)) {
				continue;
			}

			forwarded[name] = [value].flat().join(', ');
		}

		return forwarded;
	}

	/** Request-side telemetry: who called, and which Codex session this is. */
	static requestTelemetry(
		body: ResponsesRequestBody,
		headers: Record<string, string>,
		clientId: string | null
	): RequestTelemetry {
		const telemetry: RequestTelemetry = { clientId, sessionKey: null, messageCount: null };
		const sessionId = headers['session-id'] ?? headers.session_id;

		if (sessionId) {
			telemetry.sessionKey = RequestHeuristics.sessionKey(sessionId);
		}

		if (Array.isArray(body.input)) {
			telemetry.messageCount = body.input.length;
		}

		return telemetry;
	}
}

/**
 * `/v1/responses` for Codex: the request goes to the ChatGPT pool as Codex sent it, and the
 * stream comes back byte for byte while one `requests` row records its usage.
 */
const plugin: FastifyPluginCallback = (app) => {
	const { config } = app;

	app.post('/v1/responses', { onRequest: ClientKeyAuth.getHook(config) }, async (request, reply) => {
		const { body } = request;

		if (!ResponsesRoute.isRequestBody(body)) {
			return reply
				.code(400)
				.send({ error: { message: 'The request body must be a JSON object', type: 'invalid_request_error' } });
		}

		const headers = ResponsesRoute.callerHeaders(request.headers);
		const signal = CompletionStreamingGateway.clientAbortSignal(reply);
		const { response, context, onStreamError } = await OpenAiClient.proxyResponses(body, headers, signal);
		context.telemetry = { ...ResponsesRoute.requestTelemetry(body, headers, request.clientId), ...context.telemetry };

		CompletionStreamingGateway.copyUpstreamHeaders(reply, response);
		reply.code(response.status);

		if (!response.ok || !response.body) {
			logger.log(`[Codex] responses answered ${response.status}`);
			await CompletionRequestTelemetry.recordPassthroughResponse(context, response);

			return reply.send(response.body ?? '');
		}

		const tap = new ResponsesSseTap(context.model, {
			signal,
			onError: onStreamError,
			onEnd: (summary) => CompletionRequestTelemetry.recordCodexStream(context, summary)
		});

		return reply.send(tap.observe(response.body));
	});
};

export default plugin;
