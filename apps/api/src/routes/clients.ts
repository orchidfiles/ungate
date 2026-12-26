import { z } from 'zod';

import { ClientKeyError, type ClientKeyErrorCode } from '../database/client-key-error';
import { ClientKeys } from '../database/client-keys';

import { AnalyticsPeriod } from './analytics-period';

import type { ClientKeyCreateResponse, ClientKeyListResponse } from '@ungate/shared';
import type { FastifyPluginCallback } from 'fastify';

const labelSchema = z.object({ label: z.string().trim().min(1).max(100) });

const ERROR_STATUS: Record<ClientKeyErrorCode, number> = { client_not_found: 404, settings_client: 409 };

interface IdParams {
	Params: { id: string };
}

/** Client keys for the model routes. Registered in the direct-local admin scope (see `ApiRoutes`). */
const plugin: FastifyPluginCallback = (app) => {
	const list = (): ClientKeyListResponse => ({ clients: ClientKeys.list() });

	app.setErrorHandler((error, _request, reply) => {
		if (error instanceof ClientKeyError) {
			return reply.code(ERROR_STATUS[error.code]).send({ error: error.message, code: error.code });
		}

		throw error;
	});

	app.get('/clients', async (_request, reply) => reply.send(list()));

	app.post('/clients', async (request, reply) => {
		const parsed = labelSchema.safeParse(request.body ?? {});
		if (!parsed.success)
			return reply.code(400).send({ error: 'A label of 1–100 characters is required', code: 'invalid_request' });

		const { client, key } = ClientKeys.create(parsed.data.label);
		const body: ClientKeyCreateResponse = { client, key, ...list() };

		return reply.send(body);
	});

	app.patch<IdParams>('/clients/:id', async (request, reply) => {
		const parsed = labelSchema.safeParse(request.body ?? {});
		if (!parsed.success)
			return reply.code(400).send({ error: 'A label of 1–100 characters is required', code: 'invalid_request' });

		ClientKeys.rename(request.params.id, parsed.data.label);

		return reply.send(list());
	});

	app.post<IdParams>('/clients/:id/revoke', async (request, reply) => {
		ClientKeys.revoke(request.params.id);

		return reply.send(list());
	});

	app.get('/analytics/clients', async (request, reply) => {
		const { period, since, until } = AnalyticsPeriod.getWindow(request.query);

		return reply.send({ period, clients: ClientKeys.usage(since, until) });
	});
};

export default plugin;
