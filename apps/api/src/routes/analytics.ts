import { Analytics } from '../database/analytics';

import { AnalyticsPeriod } from './analytics-period';

import type { FastifyPluginCallback } from 'fastify';

const plugin: FastifyPluginCallback = (app) => {
	app.get('/analytics', async (request, reply) => {
		const { period, since, until } = AnalyticsPeriod.getWindow(request.query);

		const analytics = Analytics.getSummary(since, until);

		return reply.send({
			period,
			...analytics,
			note: 'Costs are estimates. Actual costs may be lower due to prompt caching.'
		});
	});

	app.get('/analytics/requests', async (request, reply) => {
		const limitParam = (request.query as Record<string, string>).limit;
		const limit = Math.min(parseInt(limitParam ?? '100'), 1000);
		const requests = Analytics.getRecent(limit);

		return reply.send({ requests });
	});

	app.get('/analytics/tokens', async (request, reply) => {
		const { period, since, until } = AnalyticsPeriod.getWindow(request.query);
		const series = Analytics.getTokenSeries(period, since, until);

		return reply.send({ period, series });
	});

	app.get('/analytics/insights', async (request, reply) => {
		const { period, since, until } = AnalyticsPeriod.getWindow(request.query);

		return reply.send(Analytics.getInsights(period, since, until));
	});

	app.post('/analytics/reset', async (_request, reply) => {
		const result = Analytics.reset();

		return reply.send({ success: true, ...result });
	});
};

export default plugin;
