import { describe, expect, it } from 'vitest';

import { AccountFallback } from 'src/proxy/account-fallback';

const NOW = 1_800_000_000_000;

describe('AccountFallback.limitHeaders (pool-wide 429)', () => {
	it('Claude, reset far away: rejected + claim + reset in epoch seconds + x-should-retry false', () => {
		const retryAt = NOW + 3_600_500;
		const limit = { retryAt, estimated: false, reason: 'anthropic_usage_limit_5h' };

		expect(AccountFallback.limitHeaders('claude', { 'x-should-retry': 'true' }, limit, NOW)).toEqual({
			'retry-after': '3601',
			'anthropic-ratelimit-unified-status': 'rejected',
			'anthropic-ratelimit-unified-representative-claim': 'five_hour',
			'anthropic-ratelimit-unified-reset': String(Math.ceil(retryAt / 1000)),
			'x-should-retry': 'false'
		});
	});

	it('Claude, reset soon: retries stay allowed (upstream hint kept)', () => {
		const limit = { retryAt: NOW + 30_000, estimated: false, reason: 'anthropic_usage_limit_5h' };
		const headers = AccountFallback.limitHeaders('claude', { 'x-should-retry': 'true' }, limit, NOW);

		expect(headers['retry-after']).toBe('30');
		expect(headers['anthropic-ratelimit-unified-status']).toBe('rejected');
		expect(headers['x-should-retry']).toBe('true');
	});

	it.each(['claude', 'openai'] as const)(
		'%s, reset soon: the last account cannot forbid a retry the pool allows or shorten its wait',
		(provider) => {
			const limit = { retryAt: NOW + 30_000, estimated: false, reason: 'cooling_down' };
			const headers = AccountFallback.limitHeaders(
				provider,
				{ 'retry-after': '7200', 'retry-after-ms': '7200000', 'x-should-retry': 'false' },
				limit,
				NOW
			);

			expect(headers['retry-after']).toBe('30');
			expect(headers).not.toHaveProperty('retry-after-ms');
			expect(headers).not.toHaveProperty('x-should-retry');
		}
	);

	it('Claude, estimated reset: retry-after only, the guess is not presented as a reset time', () => {
		const limit = { retryAt: NOW + 60_000, estimated: true, reason: 'anthropic_usage_limit_7d' };

		expect(AccountFallback.limitHeaders('claude', {}, limit, NOW)).toEqual({
			'retry-after': '60',
			'anthropic-ratelimit-unified-status': 'rejected',
			'anthropic-ratelimit-unified-representative-claim': 'seven_day'
		});
	});

	it('Claude, unknown reset and window: rejected, upstream hints kept', () => {
		const limit = { retryAt: null, estimated: false, reason: 'anthropic_usage_limit' };

		const headers = AccountFallback.limitHeaders('claude', { 'retry-after-ms': '1500', 'x-should-retry': 'false' }, limit, NOW);

		expect(headers).toStrictEqual({
			'retry-after-ms': '1500',
			'x-should-retry': 'false',
			'anthropic-ratelimit-unified-status': 'rejected'
		});
	});

	it('ChatGPT, reset far away: an upstream ban on retries is kept', () => {
		const limit = { retryAt: NOW + 120_000, estimated: false, reason: 'codex_usage_limit_reached' };

		expect(AccountFallback.limitHeaders('openai', { 'x-should-retry': 'false' }, limit, NOW)).toEqual({
			'retry-after': '120',
			'x-should-retry': 'false'
		});
	});

	it('ChatGPT: only retry-after, no Anthropic headers', () => {
		const limit = { retryAt: NOW + 120_000, estimated: false, reason: 'codex_usage_limit_reached' };

		expect(AccountFallback.limitHeaders('openai', {}, limit, NOW)).toEqual({ 'retry-after': '120' });
	});
});
