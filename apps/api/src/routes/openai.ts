import { ModelMappings } from 'src/database/model-mappings';
import { CompletionRequestTelemetry } from 'src/metrics';
import { CompletionModelRouting } from 'src/orchestration/openai';
import {
	ClaudeChatHandler,
	CursorChatHandler,
	GeminiChatHandler,
	MiniMaxChatHandler,
	OpenAiMappedChatHandler
} from 'src/orchestration/openai/provider-handlers';
import { ClientKeyAuth } from 'src/plugins/auth';
import { logger } from 'src/utils/logger';

import type { FastifyPluginCallback } from 'fastify';
import type { OpenAIChatRequest } from 'src/types/openai';

const plugin: FastifyPluginCallback = (app) => {
	const { config } = app;

	app.post('/v1/chat/completions', { onRequest: ClientKeyAuth.getHook(config) }, async (request, reply) => {
		try {
			const openaiBody = request.body as OpenAIChatRequest;
			const resolvedModel = ModelMappings.resolveForChatCompletion(
				openaiBody.model,
				openaiBody.reasoning_effort ?? openaiBody.reasoning?.effort ?? null
			);
			const telemetry = {
				...CompletionRequestTelemetry.fromRequest(openaiBody, resolvedModel),
				clientId: request.clientId
			};

			// Branch order matters: MiniMax (mapping or name prefix) -> DB-mapped OpenAI -> DB-mapped Cursor
			// -> DB-mapped Gemini -> default Claude. Cursor and Gemini mappings never fall through to Claude.
			if (CompletionModelRouting.shouldRouteMiniMax(resolvedModel, openaiBody.model)) {
				return MiniMaxChatHandler.handle(openaiBody, resolvedModel, reply, telemetry);
			}

			if (CompletionModelRouting.isOpenAiMapped(resolvedModel)) {
				return OpenAiMappedChatHandler.handle(openaiBody, resolvedModel, reply, telemetry);
			}

			if (CompletionModelRouting.isCursorMapped(resolvedModel)) {
				return CursorChatHandler.handle(openaiBody, resolvedModel, reply, telemetry);
			}

			if (CompletionModelRouting.isGeminiMapped(resolvedModel)) {
				return GeminiChatHandler.handle(openaiBody, resolvedModel, reply, telemetry);
			}

			return ClaudeChatHandler.handle(request, openaiBody, resolvedModel, reply, telemetry);
		} catch (error) {
			logger.error(`OpenAI request handling error: ${String(error)}`);

			return reply.code(400).send({ error: { message: String(error), type: 'invalid_request_error' } });
		}
	});
};

export default plugin;
