import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';

import { ClientKeys } from 'src/database/client-keys';
import { OAuthAccounts, type OAuthAccountRow } from 'src/database/oauth-accounts';
import { ApiRoutes } from 'src/routes/api-routes';

import type { SubscriptionProvider } from '@ungate/shared';

async function server(apiKey = 'settings-key') {
	const app = Fastify({ logger: false });
	app.decorate('config', { port: 0, hosts: [], apiKey, quietMode: true });
	await ApiRoutes.register(app);
	await app.ready();

	return app;
}

function add(provider: SubscriptionProvider, user: string): OAuthAccountRow {
	return OAuthAccounts.saveLogin(
		provider,
		{ accessToken: `token-${user}`, refreshToken: `refresh-${user}`, expiresAt: Date.now() + 3_600_000 },
		{ providerUserId: user, providerAccountId: provider === 'openai' ? `ws-${user}` : null, email: `${user}@example.com` },
		OAuthAccounts.list(provider)
	);
}

const REMOTE = { remoteAddress: '10.231.0.2' };
const HEALTHY = {
	auto_switch: true,
	eligible: 1,
	cooling_down: 0,
	needs_login: 0,
	earliest_reset: null,
	reset_estimated: false
};

describe('GET /v1/pool', () => {
	it('reports per-provider counts and the earliest reset, with no account identities', async () => {
		add('claude', 'a');
		const b = add('claude', 'b');
		const c = add('claude', 'c');
		const d = add('claude', 'd');
		add('openai', 'x');
		const reset = Date.now() + 3_600_000;
		OAuthAccounts.markCooldown(b.id, reset + 60_000, 'anthropic_usage_limit', false);
		OAuthAccounts.markCooldown(c.id, reset, 'anthropic_usage_limit', false);
		OAuthAccounts.markNeedsLogin(d.id, d.credentialVersion, 'refresh_rejected');
		const { key } = ClientKeys.create('coda-agent');
		const app = await server();

		const response = await app.inject({ method: 'GET', url: '/v1/pool', headers: { authorization: `Bearer ${key}` }, ...REMOTE });

		expect(response.statusCode).toBe(200);
		expect(response.json()).toEqual({
			providers: [
				{
					provider: 'claude',
					available: true,
					auto_switch: true,
					eligible: 1,
					cooling_down: 2,
					needs_login: 1,
					earliest_reset: new Date(reset).toISOString(),
					reset_estimated: false
				},
				{ provider: 'chatgpt', available: true, ...HEALTHY }
			]
		});
		expect(response.body).not.toContain('example.com');
		expect(response.body).not.toContain(b.id);
		await app.close();
	});

	it('omits providers with no accounts', async () => {
		add('openai', 'x');
		const { key } = ClientKeys.create('coda-agent');
		const app = await server();

		const response = await app.inject({ method: 'GET', url: '/v1/pool', headers: { authorization: `Bearer ${key}` }, ...REMOTE });

		expect(response.json()).toEqual({
			providers: [{ provider: 'chatgpt', available: true, ...HEALTHY }]
		});
		await app.close();
	});

	it('is not available when auto-switch is off and the active account is cooling down', async () => {
		const active = add('claude', 'a');
		const other = add('claude', 'b');
		const spare = add('claude', 'c');
		OAuthAccounts.select('claude', active.id);
		OAuthAccounts.setAutoSwitch('claude', false);
		const reset = Date.now() + 3_600_000;
		OAuthAccounts.markCooldown(active.id, reset, 'anthropic_usage_limit', true);
		OAuthAccounts.markCooldown(other.id, reset - 60_000, 'anthropic_usage_limit', false);
		const { key } = ClientKeys.create('coda-agent');
		const app = await server();
		const get = () => app.inject({ method: 'GET', url: '/v1/pool', headers: { authorization: `Bearer ${key}` }, ...REMOTE });

		// The reset is the active account's: no other account serves requests while auto-switch is off.
		const limited = await get();
		expect(limited.json()).toEqual({
			providers: [
				{
					provider: 'claude',
					available: false,
					auto_switch: false,
					eligible: 1,
					cooling_down: 2,
					needs_login: 0,
					earliest_reset: new Date(reset).toISOString(),
					reset_estimated: true
				}
			]
		});

		OAuthAccounts.select('claude', spare.id);
		const switched = await get();
		expect(switched.json()).toMatchObject({ providers: [{ available: true, earliest_reset: null, reset_estimated: false }] });
		await app.close();
	});

	it('ignores the cooldown of an account that needs a login', async () => {
		const signedOut = add('claude', 'a');
		const cooling = add('claude', 'b');
		const reset = Date.now() + 3_600_000;
		OAuthAccounts.markCooldown(signedOut.id, reset - 60_000, 'anthropic_usage_limit', true);
		OAuthAccounts.markNeedsLogin(signedOut.id, signedOut.credentialVersion, 'refresh_rejected');
		OAuthAccounts.markCooldown(cooling.id, reset, 'anthropic_usage_limit', false);
		const { key } = ClientKeys.create('coda-agent');
		const app = await server();

		const response = await app.inject({ method: 'GET', url: '/v1/pool', headers: { authorization: `Bearer ${key}` }, ...REMOTE });

		expect(response.json()).toMatchObject({
			providers: [
				{
					available: false,
					cooling_down: 1,
					needs_login: 1,
					earliest_reset: new Date(reset).toISOString(),
					reset_estimated: false
				}
			]
		});
		await app.close();
	});

	it('is guarded like the model routes', async () => {
		const app = await server();

		const missing = await app.inject({ method: 'GET', url: '/v1/pool', ...REMOTE });
		expect(missing.statusCode).toBe(403);
		const wrong = await app.inject({ method: 'GET', url: '/v1/pool', headers: { authorization: 'Bearer ug_nope' }, ...REMOTE });
		expect(wrong.statusCode).toBe(403);
		await app.close();
	});
});
