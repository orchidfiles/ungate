import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { getSqlite } from 'src/database';
import { ClientKeys } from 'src/database/client-keys';
import { Requests } from 'src/database/requests';
import { ApiRoutes } from 'src/routes/api-routes';

const proxyRequestMock = vi.fn();

vi.mock('src/proxy/anthropic-client', () => ({
	proxyRequest: (...args: unknown[]) => proxyRequestMock(...args)
}));

/** The real route table from `startServer`, so the admin scope is what production registers. */
async function server(apiKey: string | null = 'settings-key') {
	const app = Fastify({ logger: false });
	app.decorate('config', { port: 0, hosts: [], apiKey: apiKey ?? undefined, quietMode: true });
	await ApiRoutes.register(app);
	await app.ready();

	return app;
}

const REMOTE = { remoteAddress: '10.231.0.2' };

describe('routes-clients', () => {
	afterEach(() => {
		vi.clearAllMocks();
	});

	it('lists the seeded cursor client and mints, renames and revokes others', async () => {
		const app = await server();

		const initial = await app.inject({ method: 'GET', url: '/clients' });
		expect(initial.json().clients).toEqual([expect.objectContaining({ id: 'cursor', kind: 'settings', revokedAt: null })]);

		const created = await app.inject({ method: 'POST', url: '/clients', payload: { label: 'coda-agent' } });
		expect(created.statusCode).toBe(200);
		const { client, key, clients } = created.json();
		expect(key).toMatch(/^ug_/);
		expect(client).toEqual(expect.objectContaining({ kind: 'minted', label: 'coda-agent' }));
		expect(clients).toHaveLength(2);
		expect(JSON.stringify(clients)).not.toContain(key);

		const stored = getSqlite().prepare('SELECT key_hash FROM client_keys WHERE id = ?').get(client.id) as { key_hash: string };
		expect(stored.key_hash).not.toContain(key);

		const renamed = await app.inject({ method: 'PATCH', url: `/clients/${client.id}`, payload: { label: 'agent' } });
		expect(renamed.json().clients.find((c: { id: string }) => c.id === client.id).label).toBe('agent');

		const revoked = await app.inject({ method: 'POST', url: `/clients/${client.id}/revoke` });
		expect(revoked.json().clients.find((c: { id: string }) => c.id === client.id).revokedAt).toEqual(expect.any(Number));

		const settings = await app.inject({ method: 'POST', url: '/clients/cursor/revoke' });
		expect(settings.statusCode).toBe(409);
		expect(settings.json()).toMatchObject({ code: 'settings_client' });

		const missing = await app.inject({ method: 'POST', url: '/clients/nope/revoke' });
		expect(missing.statusCode).toBe(404);
		expect(missing.json()).toEqual({ error: 'Client "nope" not found', code: 'client_not_found' });

		const missingRename = await app.inject({ method: 'PATCH', url: '/clients/nope', payload: { label: 'x' } });
		expect(missingRename.statusCode).toBe(404);

		const blank = await app.inject({ method: 'POST', url: '/clients', payload: { label: '  ' } });
		expect(blank.statusCode).toBe(400);
		await app.close();
	});

	it('refuses admin routes to anything but direct loopback, whatever key is sent', async () => {
		const { key } = ClientKeys.create('coda-agent');
		const app = await server();

		for (const url of [
			'/settings',
			'/clients',
			'/analytics',
			'/analytics/clients',
			'/auth/claude/accounts',
			'/auth/cursor/status'
		]) {
			for (const headers of [{}, { 'x-api-key': key }, { authorization: 'Bearer settings-key' }]) {
				const remote = await app.inject({ method: 'GET', url, headers, ...REMOTE });
				expect(remote.statusCode, `${url} from the container`).toBe(403);
			}

			const tunnelled = await app.inject({ method: 'GET', url, headers: { 'cf-connecting-ip': '1.2.3.4', 'x-api-key': key } });
			expect(tunnelled.statusCode, `${url} through the tunnel`).toBe(403);
		}

		const mint = await app.inject({
			method: 'POST',
			url: '/clients',
			payload: { label: 'x' },
			headers: { 'x-api-key': key },
			...REMOTE
		});
		expect(mint.statusCode).toBe(403);

		expect((await app.inject({ method: 'GET', url: '/settings' })).statusCode).toBe(200);
		expect((await app.inject({ method: 'GET', url: '/health', ...REMOTE })).statusCode).toBe(200);
		await app.close();
	});

	it('lets a minted key reach model routes from the container', async () => {
		const { key } = ClientKeys.create('coda-agent');
		proxyRequestMock.mockResolvedValueOnce({
			response: new Response('{}', { status: 200 }),
			context: { model: 'm', source: 'claude', startTime: Date.now(), reverseToolMapping: {} }
		});
		const app = await server();

		const refused = await app.inject({
			method: 'POST',
			url: '/v1/messages',
			payload: { model: 'm', max_tokens: 1, messages: [] },
			...REMOTE
		});
		expect(refused.statusCode).toBe(403);

		const ok = await app.inject({
			method: 'POST',
			url: '/v1/messages',
			headers: { 'x-api-key': key },
			payload: { model: 'm', max_tokens: 1, messages: [] },
			...REMOTE
		});
		expect(ok.statusCode).toBe(200);
		await app.close();
	});

	it('serves /v1/responses to a minted key from the container and refuses an unknown one', async () => {
		const { key } = ClientKeys.create('coda-agent');
		const app = await server();
		const request = { method: 'POST' as const, url: '/v1/responses', payload: { model: 'gpt-5.5', input: [] }, ...REMOTE };

		const refused = await app.inject({ ...request, headers: { authorization: 'Bearer ug_nope' } });
		expect(refused.statusCode).toBe(403);

		const reached = await app.inject({ ...request, headers: { authorization: `Bearer ${key}` } });
		expect(reached.statusCode).toBe(401);
		expect(reached.json()).toMatchObject({ error: { message: 'Not authenticated with OpenAI' } });
		await app.close();
	});

	it('names the client of a presented key on /v1/client, and refuses an unknown or revoked one', async () => {
		const { client, key } = ClientKeys.create('coda-agent');
		const app = await server();

		const mine = await app.inject({ method: 'GET', url: '/v1/client', headers: { authorization: `Bearer ${key}` }, ...REMOTE });
		expect(mine.statusCode).toBe(200);
		expect(mine.json()).toEqual({ client: { id: client.id, label: 'coda-agent' } });

		const cursor = await app.inject({ method: 'GET', url: '/v1/client', headers: { 'x-api-key': 'settings-key' } });
		expect(cursor.json()).toEqual({ client: { id: 'cursor', label: 'cursor' } });

		const unknown = await app.inject({ method: 'GET', url: '/v1/client', headers: { 'x-api-key': 'ug_nope' }, ...REMOTE });
		expect(unknown.statusCode).toBe(403);

		ClientKeys.revoke(client.id);
		const revoked = await app.inject({ method: 'GET', url: '/v1/client', headers: { 'x-api-key': key }, ...REMOTE });
		expect(revoked.statusCode).toBe(403);
		await app.close();
	});

	it('names no client on /v1/client while the routes are open', async () => {
		const app = await server(null);

		const open = await app.inject({ method: 'GET', url: '/v1/client', ...REMOTE });
		expect(open.statusCode).toBe(200);
		expect(open.json()).toEqual({ client: null });
		await app.close();
	});

	it('keeps the label on a blank rename and the first revocation time on a repeated revoke', async () => {
		const { client } = ClientKeys.create('coda-agent');
		const app = await server();
		const stored = () => ClientKeys.list().find(({ id }) => id === client.id);

		const blank = await app.inject({ method: 'PATCH', url: `/clients/${client.id}`, payload: { label: '  ' } });
		expect(blank.statusCode).toBe(400);
		expect(stored()?.label).toBe('coda-agent');

		await app.inject({ method: 'POST', url: `/clients/${client.id}/revoke` });
		getSqlite().prepare('UPDATE client_keys SET revoked_at = 1000 WHERE id = ?').run(client.id);
		const repeated = await app.inject({ method: 'POST', url: `/clients/${client.id}/revoke` });
		expect(repeated.statusCode).toBe(200);
		expect(stored()?.revokedAt).toBe(1000);
		await app.close();
	});

	it('answers 500 when the clients cannot be read', async () => {
		const app = await server();
		const list = vi.spyOn(ClientKeys, 'list').mockImplementation(() => {
			throw new Error('database is locked');
		});

		try {
			const response = await app.inject({ method: 'GET', url: '/clients' });
			expect(response.statusCode).toBe(500);
			expect(response.json()).toMatchObject({ message: 'database is locked' });
		} finally {
			list.mockRestore();
			await app.close();
		}
	});

	it.each([
		{ period: 'hour', requests: 1 },
		{ period: 'day', requests: 2 },
		{ period: 'week', requests: 3 },
		{ period: 'month', requests: 4 },
		{ period: 'all', requests: 5 },
		{ period: 'unknown', requests: 2 }
	])('counts $requests requests for period=$period', async ({ period, requests }) => {
		const hour = 3_600_000;

		for (const age of [hour / 2, 2 * hour, 48 * hour, 240 * hour, 960 * hour]) {
			const id = Requests.record({
				model: 'claude-opus-4-8',
				source: 'claude',
				stream: true,
				latencyMs: 1,
				inputTokens: 1,
				outputTokens: 1,
				clientId: 'cursor'
			});
			getSqlite()
				.prepare('UPDATE requests SET timestamp = ? WHERE id = ?')
				.run(Date.now() - age, id);
		}

		const app = await server();
		const response = await app.inject({ method: 'GET', url: `/analytics/clients?period=${period}` });
		const { clients } = response.json<{ clients: unknown[] }>();
		expect(clients).toEqual([expect.objectContaining({ clientId: 'cursor', requests })]);
		await app.close();
	});

	it.each([
		{ period: 'day', requests: 1 },
		{ period: 'week', requests: 2 }
	])('limits every analytics route to period=$period', async ({ period, requests }) => {
		const hour = 3_600_000;

		for (const age of [hour / 2, 48 * hour]) {
			const id = Requests.record({
				model: 'claude-opus-4-8',
				source: 'claude',
				stream: true,
				latencyMs: 1,
				inputTokens: 10,
				outputTokens: 1
			});
			getSqlite()
				.prepare('UPDATE requests SET timestamp = ? WHERE id = ?')
				.run(Date.now() - age, id);
		}

		const app = await server();
		const summary = await app.inject({ method: 'GET', url: `/analytics?period=${period}` });
		const tokens = await app.inject({ method: 'GET', url: `/analytics/tokens?period=${period}` });
		const insights = await app.inject({ method: 'GET', url: `/analytics/insights?period=${period}` });

		expect(summary.json<{ totalRequests: number }>().totalRequests).toBe(requests);
		const { series } = tokens.json<{ series: { inputTokens: number }[] }>();
		expect(series.reduce((sum, point) => sum + point.inputTokens, 0)).toBe(requests * 10);
		expect(insights.json<{ totals: { requests: number } }>().totals.requests).toBe(requests);
		await app.close();
	});

	it('reports usage per client, with unattributed rows grouped apart', async () => {
		const { client } = ClientKeys.create('coda-agent');
		const base = { model: 'claude-opus-4-8', source: 'claude' as const, stream: true, latencyMs: 1 };
		Requests.record({ ...base, inputTokens: 100, outputTokens: 10, cacheReadTokens: 40, clientId: client.id });
		Requests.record({ ...base, inputTokens: 50, outputTokens: 5, clientId: client.id });
		Requests.record({ ...base, source: 'error', inputTokens: 0, outputTokens: 0, clientId: 'cursor' });
		Requests.record({ ...base, inputTokens: 7, outputTokens: 1 });

		const app = await server();
		const response = await app.inject({ method: 'GET', url: '/analytics/clients?period=day' });
		const rows = response.json().clients;

		expect(rows[0]).toEqual(
			expect.objectContaining({
				clientId: client.id,
				label: 'coda-agent',
				requests: 2,
				inputTokens: 150,
				outputTokens: 15,
				cacheReadTokens: 40,
				errors: 0
			})
		);
		expect(rows).toContainEqual(expect.objectContaining({ clientId: 'cursor', label: 'cursor', requests: 1, errors: 1 }));
		expect(rows).toContainEqual(expect.objectContaining({ clientId: null, label: null, requests: 1, inputTokens: 7 }));
		await app.close();
	});
});
