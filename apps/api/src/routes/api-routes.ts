import { LocalRequestGuard } from '../plugins/local-request-guard';

import analyticsPlugin from './analytics';
import anthropicPlugin from './anthropic';
import authPlugin from './auth';
import clientPlugin from './client';
import clientsPlugin from './clients';
import cursorPlugin from './cursor';
import healthPlugin from './health';
import modelsPlugin from './models';
import openaiPlugin from './openai';
import poolPlugin from './pool';
import responsesPlugin from './responses';
import settingsPlugin from './settings';

import type { FastifyInstance } from 'fastify';

/**
 * `/health`, `/v1/models`, and the model routes serve on every configured `UNGATE_HOST` address.
 * Model routes (`/v1/messages`, `/v1/chat/completions`, `/v1/responses`) take a client key and record
 * the client; `/v1/client` names the key's client and `/v1/pool` reports account counts, both behind
 * the same key.
 * Admin routes (`/auth/*`, `/analytics*`, `/settings*`, `/clients*`) accept only direct loopback
 * requests (no non-loopback peers and no reverse-proxy headers), whatever key is sent.
 */
export class ApiRoutes {
	public static async register(app: FastifyInstance): Promise<void> {
		if (!app.hasRequestDecorator('clientId')) {
			app.decorateRequest('clientId', null);
		}

		await app.register(healthPlugin);
		await app.register(anthropicPlugin);
		await app.register(openaiPlugin);
		await app.register(responsesPlugin);
		await app.register(clientPlugin);
		await app.register(poolPlugin);
		await app.register(modelsPlugin);

		await app.register(async (admin) => {
			admin.addHook('onRequest', LocalRequestGuard.directLocalOnly);
			await admin.register(authPlugin);
			await admin.register(cursorPlugin);
			await admin.register(analyticsPlugin);
			await admin.register(settingsPlugin);
			await admin.register(clientsPlugin);
		});
	}
}
