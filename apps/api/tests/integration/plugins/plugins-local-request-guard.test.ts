import { afterEach, describe, expect, it } from 'vitest';

import { ApiRoutes } from 'src/routes/api-routes';

import { createTestApp } from '../test-harness';

import type { FastifyInstance } from 'fastify';

describe('LocalRequestGuard and admin route isolation', () => {
	let app: FastifyInstance | null = null;

	afterEach(async () => {
		if (app) {
			await app.close();
			app = null;
		}
	});

	it('allows direct loopback peers on admin routes', async () => {
		app = createTestApp({ apiKey: 'secret' });
		await ApiRoutes.register(app);
		await app.ready();

		for (const remoteAddress of ['127.0.0.1', '::1', '::ffff:127.0.0.1']) {
			const settings = await app.inject({ method: 'GET', url: '/settings', remoteAddress });
			expect(settings.statusCode).toBe(200);

			const analytics = await app.inject({ method: 'GET', url: '/analytics', remoteAddress });
			expect(analytics.statusCode).toBe(200);

			const auth = await app.inject({ method: 'GET', url: '/auth/claude/status', remoteAddress });
			expect(auth.statusCode).toBe(200);
		}
	});

	it('rejects non-loopback peers on admin routes even with a valid API key', async () => {
		app = createTestApp({ apiKey: 'secret' });
		await ApiRoutes.register(app);
		await app.ready();

		const headers = { authorization: 'Bearer secret' };

		for (const url of ['/settings', '/analytics', '/auth/claude/status']) {
			const res = await app.inject({ method: 'GET', url, remoteAddress: '10.233.1.2', headers });
			expect(res.statusCode).toBe(403);
			expect(res.json()).toMatchObject({ code: 'forbidden' });
		}
	});

	it('rejects proxied loopback requests on admin routes', async () => {
		app = createTestApp({ apiKey: 'secret' });
		await ApiRoutes.register(app);
		await app.ready();

		for (const header of ['cf-connecting-ip', 'cf-ray', 'x-forwarded-for', 'forwarded']) {
			const res = await app.inject({
				method: 'GET',
				url: '/settings',
				remoteAddress: '127.0.0.1',
				headers: { [header]: '203.0.113.10' }
			});
			expect(res.statusCode).toBe(403);
			expect(res.json()).toMatchObject({ code: 'forbidden' });
		}
	});

	it('rejects browser pages on admin routes and accepts the dashboard webview', async () => {
		app = createTestApp();
		await ApiRoutes.register(app);
		await app.ready();

		for (const origin of ['https://example.com', 'http://localhost:3000', 'null']) {
			for (const [method, url] of [
				['GET', '/auth/claude/accounts'],
				['DELETE', '/auth/claude/accounts/some-id'],
				['POST', '/settings']
			] as const) {
				const res = await app.inject({ method, url, headers: { origin } });
				expect(res.statusCode).toBe(403);
				expect(res.json()).toMatchObject({ code: 'forbidden' });
			}
		}

		const dashboard = await app.inject({
			method: 'GET',
			url: '/auth/claude/accounts',
			headers: { origin: 'vscode-webview://0abc' }
		});
		expect(dashboard.statusCode).toBe(200);
	});

	it('keeps /health and /v1/models reachable from non-loopback peers', async () => {
		app = createTestApp({ apiKey: 'secret' });
		await ApiRoutes.register(app);
		await app.ready();

		const health = await app.inject({ method: 'GET', url: '/health', remoteAddress: '10.233.1.2' });
		expect(health.statusCode).toBe(200);

		const models = await app.inject({ method: 'GET', url: '/v1/models', remoteAddress: '10.233.1.2' });
		expect(models.statusCode).toBe(200);
	});
});
