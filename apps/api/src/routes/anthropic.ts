import { logger } from 'src/utils/logger';

import { HeadersExtractor } from '../handlers/headers-extractor';
import { CompletionRequestTelemetry } from '../metrics';
import { RequestHeuristics } from '../metrics/request-heuristics';
import { CompletionStreamingGateway } from '../orchestration/openai';
import { ClientKeyAuth } from '../plugins/auth';
import { AnthropicCallerDetector, type AnthropicCaller } from '../proxy/anthropic-caller';
import { proxyRequest } from '../proxy/anthropic-client';
import { AnthropicSseTap } from '../streaming/anthropic-sse-tap';

import type { AnthropicRequest, AnthropicError } from '../types';
import type { RequestTelemetry } from '@ungate/shared';
import type { FastifyPluginCallback, FastifyReply } from 'fastify';

class AnthropicRoute {
	/** Request-side telemetry: who called, and which CLI session and turn this is. */
	static requestTelemetry(body: AnthropicRequest, caller: AnthropicCaller, clientId: string | null): RequestTelemetry {
		let messages: AnthropicRequest['messages'] = [];

		if (Array.isArray(body.messages)) {
			messages = body.messages;
		}

		const telemetry: RequestTelemetry = {
			clientId,
			sessionKey: null,
			turnIndex: messages.filter((message) => message.role === 'assistant').length,
			messageCount: messages.length
		};

		if (caller.kind === 'claude-code' && caller.sessionId) {
			telemetry.sessionKey = RequestHeuristics.sessionKey(caller.sessionId);
		}

		return telemetry;
	}

	static badRequest(reply: FastifyReply, error: unknown): FastifyReply {
		logger.error(`Request handling error: ${String(error)}`);

		const errorBody: AnthropicError = { type: 'error', error: { type: 'invalid_request_error', message: String(error) } };

		return reply.code(400).send(errorBody);
	}
}

const plugin: FastifyPluginCallback = (app) => {
	const { config } = app;

	app.post('/v1/messages', { onRequest: ClientKeyAuth.getHook(config) }, async (request, reply) => {
		try {
			HeadersExtractor.logRequestDetails(request.headers, request.url, request.method, 'Anthropic /v1/messages');

			const body = request.body as AnthropicRequest;
			const caller = AnthropicCallerDetector.detect(request.headers);

			logger.log(`→ Model: "${body.model}" | ${body.stream ? 'stream' : 'sync'} | caller=${caller.kind}`);

			const signal = CompletionStreamingGateway.clientAbortSignal(reply);
			const { response, context } = await proxyRequest('/v1/messages', body, caller, signal);
			context.telemetry = { ...AnthropicRoute.requestTelemetry(body, caller, request.clientId), ...context.telemetry };

			CompletionStreamingGateway.copyUpstreamHeaders(reply, response);
			reply.code(response.status);

			const isStream = (response.headers.get('content-type') ?? '').includes('text/event-stream');

			if (response.ok && isStream && response.body) {
				// Passthrough is byte-for-byte; a post-commit in-stream usage limit still cools the account down.
				const tap = new AnthropicSseTap({
					signal,
					onError: context.onStreamError,
					onEnd: (summary) => CompletionRequestTelemetry.recordMessagesStream(context, summary)
				});

				return reply.send(tap.observe(response.body));
			}

			await CompletionRequestTelemetry.recordPassthroughResponse(context, response);

			return reply.send(response.body ?? '');
		} catch (error) {
			return AnthropicRoute.badRequest(reply, error);
		}
	});

	/** Token counting for Claude Code's context view. Counted on a pool account; not recorded as usage. */
	app.post('/v1/messages/count_tokens', { onRequest: ClientKeyAuth.getHook(config) }, async (request, reply) => {
		try {
			const body = request.body as AnthropicRequest;
			const caller = AnthropicCallerDetector.detect(request.headers);
			const signal = CompletionStreamingGateway.clientAbortSignal(reply);
			const { response } = await proxyRequest('/v1/messages/count_tokens', body, caller, signal);

			CompletionStreamingGateway.copyUpstreamHeaders(reply, response);

			return reply.code(response.status).send(response.body ?? '');
		} catch (error) {
			return AnthropicRoute.badRequest(reply, error);
		}
	});
};

export default plugin;
