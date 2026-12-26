import { ClientKeys } from '../database/client-keys';

import type { Config } from '../config';
import type { FastifyRequest, onRequestAsyncHookHandler } from 'fastify';

/** RFC 7235: the auth scheme is case-insensitive. */
const BEARER_PATTERN = /^Bearer +(.+)$/i;

export class ClientKeyAuth {
	/**
	 * Guards a model route and records who called it on `request.clientId`. Any client key is
	 * accepted: the settings key Cursor uses, or a minted one. Client keys never open admin routes.
	 */
	static getHook(config: Config): onRequestAsyncHookHandler {
		return async (request, reply) => {
			const resolution = ClientKeys.resolve(this.presentedKey(request), config.apiKey);

			if (resolution.kind === 'refused') {
				return reply
					.code(403)
					.send({ type: 'error', error: { type: 'authentication_error', message: 'Unauthorized: Invalid API key' } });
			}

			request.clientId = null;

			if (resolution.kind === 'client') {
				request.clientId = resolution.clientId;
			}
		};
	}

	/** `Authorization: Bearer <key>` (OpenAI, Codex) or `x-api-key` (Anthropic, Claude Code). */
	private static presentedKey(request: FastifyRequest): string | undefined {
		const bearer = BEARER_PATTERN.exec(request.headers.authorization ?? '')?.[1];

		if (bearer) {
			return bearer;
		}

		const header = request.headers['x-api-key'];

		if (Array.isArray(header)) {
			return header[0];
		}

		return header;
	}
}
