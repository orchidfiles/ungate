import { describe, expect, it } from 'vitest';

import { UsageParser } from 'src/usage/usage-parsers';

const NOW = 1_800_000_000_000;
const SEC = Math.floor(NOW / 1000);

describe('getWindowLabel', () => {
	it('names common windows', () => {
		expect(UsageParser.getWindowLabel(300)).toBe('5-hour');
		expect(UsageParser.getWindowLabel(10080)).toBe('Weekly');
		expect(UsageParser.getWindowLabel(1440)).toBe('Daily');
		expect(UsageParser.getWindowLabel(2880)).toBe('2-day');
		expect(UsageParser.getWindowLabel(90)).toBe('90-minute');
		expect(UsageParser.getWindowLabel(0)).toBeUndefined();
		expect(UsageParser.getWindowLabel(null)).toBeUndefined();
	});
});

describe('Claude usage', () => {
	it('parses the /api/oauth/usage body (percent scale, ISO resets, null windows skipped)', () => {
		const { windows, cleared } = UsageParser.getClaudeEndpointUsage({
			five_hour: { utilization: 42.5, resets_at: '2027-01-15T12:00:00Z' },
			seven_day: { utilization: 120, resets_at: null },
			seven_day_opus: { utilization: 7, resets_at: '2027-01-20T00:00:00Z' },
			seven_day_sonnet: null,
			seven_day_oauth_apps: { utilization: null, resets_at: null },
			extra_usage: { is_enabled: false }
		});
		expect(cleared).toEqual(['7d_sonnet', '7d_oauth_apps']);
		expect(windows).toEqual([
			{ id: '5h', label: '5-hour', usedPercent: 42.5, resetsAt: Date.parse('2027-01-15T12:00:00Z'), windowMinutes: 300 },
			{ id: '7d', label: 'Weekly', usedPercent: 100, resetsAt: null, windowMinutes: 10080 },
			{
				id: '7d_opus',
				label: 'Weekly (Opus)',
				usedPercent: 7,
				resetsAt: Date.parse('2027-01-20T00:00:00Z'),
				windowMinutes: 10080
			}
		]);
	});

	it('ignores non-object bodies', () => {
		expect(UsageParser.getClaudeEndpointUsage(null)).toEqual({ planType: null, windows: [], cleared: [] });
		expect(UsageParser.getClaudeEndpointUsage([1])).toEqual({ planType: null, windows: [], cleared: [] });
	});

	it('parses unified rate-limit headers (fraction scale, unix-second resets)', () => {
		const windows = UsageParser.getClaudeHeaderWindows(
			new Headers({
				'anthropic-ratelimit-unified-5h-utilization': '0.25',
				'anthropic-ratelimit-unified-5h-reset': String(SEC + 3600),
				'anthropic-ratelimit-unified-7d-utilization': '0.9',
				'anthropic-ratelimit-unified-status': 'allowed'
			})
		);
		expect(windows).toEqual(
			expect.arrayContaining([
				{ id: '5h', label: '5-hour', usedPercent: 25, resetsAt: (SEC + 3600) * 1000, windowMinutes: 300 },
				{ id: '7d', label: 'Weekly', usedPercent: 90, resetsAt: null, windowMinutes: 10080 }
			])
		);
		expect(windows).toHaveLength(2);
	});

	it('ignores overage, which is paid extra usage and not a plan window', () => {
		expect(UsageParser.getClaudeHeaderWindows(new Headers({ 'anthropic-ratelimit-unified-overage-utilization': '0.4' }))).toEqual(
			[]
		);
	});
});

describe('ChatGPT usage', () => {
	it('parses the /wham/usage body with reset_at and reset_after_seconds', () => {
		const result = UsageParser.getCodexEndpointUsage(
			{
				plan_type: 'plus',
				rate_limit: {
					primary_window: { used_percent: 12, limit_window_seconds: 18000, reset_at: SEC + 600 },
					secondary_window: { used_percent: 55.5, limit_window_seconds: 604800, reset_after_seconds: 7200 }
				}
			},
			NOW
		);
		expect(result).toEqual({
			planType: 'plus',
			cleared: [],
			windows: [
				{ id: 'primary', label: '5-hour', usedPercent: 12, resetsAt: (SEC + 600) * 1000, windowMinutes: 300 },
				{ id: 'secondary', label: 'Weekly', usedPercent: 55.5, resetsAt: NOW + 7_200_000, windowMinutes: 10080 }
			]
		});
	});

	it('prefers the absolute reset time when both are reported', () => {
		const { windows } = UsageParser.getCodexEndpointUsage(
			{ rate_limit: { primary_window: { used_percent: 1, reset_at: SEC + 600, reset_after_seconds: 7200 } } },
			NOW
		);
		expect(windows[0].resetsAt).toBe((SEC + 600) * 1000);
	});

	it('handles missing rate limits', () => {
		expect(UsageParser.getCodexEndpointUsage({ plan_type: 'free', rate_limit: null })).toEqual({
			planType: 'free',
			windows: [],
			cleared: ['primary', 'secondary']
		});
		expect(
			UsageParser.getCodexEndpointUsage({ rate_limit: { primary_window: { used_percent: 3 }, secondary_window: null } })
		).toEqual({
			planType: null,
			windows: [expect.objectContaining({ id: 'primary', usedPercent: 3 })],
			cleared: ['secondary']
		});
		expect(UsageParser.getCodexEndpointUsage({ plan_type: 'plus' })).toEqual({ planType: 'plus', windows: [], cleared: [] });
		expect(UsageParser.getCodexEndpointUsage('nope')).toEqual({ planType: null, windows: [], cleared: [] });
	});

	it('parses x-codex-* headers', () => {
		const headers = new Headers({
			'x-codex-primary-used-percent': '101',
			'x-codex-primary-window-minutes': '300',
			'x-codex-primary-reset-after-seconds': '60',
			'x-codex-secondary-used-percent': '3',
			'x-codex-plan-type': 'pro'
		});
		expect(UsageParser.getCodexHeaderWindows(headers, NOW)).toEqual([
			{ id: 'primary', label: '5-hour', usedPercent: 100, resetsAt: NOW + 60_000, windowMinutes: 300 },
			{ id: 'secondary', label: 'Long window', usedPercent: 3, resetsAt: null, windowMinutes: null }
		]);
		expect(UsageParser.getCodexPlanType(headers)).toBe('pro');
		expect(UsageParser.getCodexHeaderWindows(new Headers(), NOW)).toEqual([]);
	});
});

describe('Gemini quota buckets', () => {
	it('derives used percent from remainingFraction and keeps per-model resets', () => {
		expect(
			UsageParser.getGeminiQuotaBuckets({
				buckets: [
					{ modelId: 'gemini-4-carbon', tokenType: 'REQUESTS', remainingFraction: 0.25, resetTime: '2027-01-15T12:00:00Z' },
					{ modelId: 'gemini-2.5-flash', remainingFraction: 1 },
					{ modelId: 'gemini-2.5-pro', remainingFraction: -0.2, resetTime: 'not a date' }
				]
			})
		).toEqual([
			{
				id: 'gemini-4-carbon',
				label: 'gemini-4-carbon',
				usedPercent: 75,
				resetsAt: Date.parse('2027-01-15T12:00:00Z'),
				windowMinutes: null
			},
			{ id: 'gemini-2.5-flash', label: 'gemini-2.5-flash', usedPercent: 0, resetsAt: null, windowMinutes: null },
			{ id: 'gemini-2.5-pro', label: 'gemini-2.5-pro', usedPercent: 100, resetsAt: null, windowMinutes: null }
		]);
	});

	it('splits a model with several token-type buckets into distinct window ids', () => {
		const windows = UsageParser.getGeminiQuotaBuckets({
			buckets: [
				{ modelId: 'gemini-4-carbon', tokenType: 'REQUESTS', remainingFraction: 0.5 },
				{ modelId: 'gemini-4-carbon', tokenType: 'TOKENS', remainingFraction: 0.9 }
			]
		});
		expect(windows.map((window) => [window.id, window.label, window.usedPercent])).toEqual([
			['gemini-4-carbon_requests', 'gemini-4-carbon (Requests)', 50],
			['gemini-4-carbon_tokens', 'gemini-4-carbon (Tokens)', 10]
		]);
	});

	it('skips malformed buckets and bodies', () => {
		expect(UsageParser.getGeminiQuotaBuckets(null)).toEqual([]);
		expect(UsageParser.getGeminiQuotaBuckets({ buckets: 'nope' })).toEqual([]);
		expect(UsageParser.getGeminiQuotaBuckets({ buckets: [{ remainingFraction: 0.5 }, { modelId: 'x' }, null] })).toEqual([]);
	});
});
