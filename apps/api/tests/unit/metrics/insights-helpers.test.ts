import { describe, expect, it } from 'vitest';

import { InsightsStats } from 'src/database/insights-stats';

describe('InsightsStats.poolBalance', () => {
	it('is 1 for an evenly used pool', () => {
		expect(InsightsStats.poolBalance([100, 100, 100])).toBeCloseTo(1);
	});

	it('is 0 when one account does all the work', () => {
		expect(InsightsStats.poolBalance([1000, 0, 0])).toBeCloseTo(0);
		expect(InsightsStats.poolBalance([1000, 0])).toBeCloseTo(0);
	});

	it('falls between for uneven pools and drops for more skew', () => {
		const mild = InsightsStats.poolBalance([60, 40]);
		const strong = InsightsStats.poolBalance([90, 10]);

		expect(mild).toBeGreaterThan(strong ?? 1);
		expect(mild).toBeGreaterThan(0);
		expect(mild).toBeLessThan(1);
	});

	it('is null with fewer than two accounts or no tokens', () => {
		expect(InsightsStats.poolBalance([500])).toBeNull();
		expect(InsightsStats.poolBalance([])).toBeNull();
		expect(InsightsStats.poolBalance([0, 0])).toBeNull();
	});
});

describe('InsightsStats.errorKey', () => {
	it('groups errors by their leading phrase and masks numbers', () => {
		expect(InsightsStats.errorKey('Upstream 529: overloaded')).toBe('Upstream N');
		expect(InsightsStats.errorKey('Upstream 500: internal')).toBe('Upstream N');
		expect(InsightsStats.errorKey('Rate limit exceeded (resets in 300s)')).toBe('Rate limit exceeded');
		expect(InsightsStats.errorKey(': odd')).toBe('error');
	});
});
