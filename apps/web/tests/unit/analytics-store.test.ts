import { beforeEach, describe, expect, it, vi } from 'vitest';

const UPSTREAM = 'claude-opus-5-5';

vi.mock('$shared/api', () => ({
	Api: {
		fetchAnalytics: () => Promise.resolve(null),
		fetchTokenSeries: () => Promise.resolve({ period: 'day', series: [] }),
		fetchClientUsage: () => Promise.resolve({ period: 'day', clients: [] }),
		fetchSettings: () =>
			Promise.resolve({
				models: [
					{ id: 'opus-5.5-low', label: 'Opus 5.5 Low', provider: 'claude', upstreamModel: 'claude-opus-5-5' },
					{ id: 'opus-5.5-high', label: 'Opus 5.5 High', provider: 'claude', upstreamModel: 'claude-opus-5-5' },
					{ id: 'mm-custom', label: 'MM Custom', provider: 'minimax', upstreamModel: 'claude-opus-5-5' }
				]
			}),
		fetchRequests: () =>
			Promise.resolve({
				requests: [
					{ id: 1, model: 'claude-opus-5-5', mappingId: 'opus-5.5-low', source: 'claude' },
					{ id: 2, model: 'claude-opus-5-5', mappingId: 'opus-5.5-high', source: 'claude' },
					{ id: 3, model: 'claude-opus-5-5', mappingId: 'mm-custom', source: 'error' },
					{ id: 4, model: 'claude-opus-5-5', mappingId: null, source: 'claude' }
				]
			})
	}
}));
vi.mock('../../src/features/analytics/insights/insights-store.svelte', () => ({
	insightsStore: { load: () => Promise.resolve() }
}));

const { getAnalyticsStore } = await import('../../src/features/analytics/analytics-store.svelte');

describe('analytics store', () => {
	const store = getAnalyticsStore();

	beforeEach(async () => {
		store.providerFilter = 'all';
		store.modelFilter = '';
		await store.load();
	});

	it('lists models with the labels from the settings', () => {
		expect(store.error).toBeNull();
		expect(store.availableModels).toEqual([
			{ value: 'opus-5.5-low', label: 'Opus 5.5 Low · opus-5.5-low' },
			{ value: 'opus-5.5-high', label: 'Opus 5.5 High · opus-5.5-high' },
			{ value: 'mm-custom', label: 'MM Custom · mm-custom' },
			{ value: UPSTREAM, label: UPSTREAM }
		]);
	});

	it('filters by mapping when several mappings share an upstream model', () => {
		store.modelFilter = 'opus-5.5-low';

		expect(store.filteredRequests.map((request) => request.id)).toEqual([1]);
	});

	it('takes the provider of a request from its mapping', () => {
		store.providerFilter = 'minimax';

		expect(store.filteredRequests.map((request) => request.id)).toEqual([3]);
	});
});
