import { describe, expect, it } from 'vitest';

import { AccountFormat } from '../../src/features/auth/account-format';

const NOW = 1_800_000_000_000;

describe('AccountFormat switch reasons', () => {
	it('explains a switch caused by an unusable login', () => {
		expect(AccountFormat.switchReason('auth')).toBe('previous account had no working login');
	});

	it.each([
		['anthropic_usage_limit', 'Claude usage limit reached'],
		['anthropic_usage_limit_5h', 'Claude usage limit reached (5h window)'],
		['anthropic_usage_limit_7d_opus', 'Claude usage limit reached (7d opus window)'],
		['anthropic_usage_limit_7d_5h', 'Claude usage limit reached (7d, 5h windows)'],
		['anthropic_usage_limit_5h_7d_opus', 'Claude usage limit reached (5h, 7d opus windows)']
	])('names the limited windows of %s', (reason, text) => {
		expect(AccountFormat.cooldownReason(reason)).toBe(text);
		expect(AccountFormat.switchReason(reason)).toBe(`${text} on the previous account`);
	});
});

describe('AccountFormat usage texts', () => {
	it.each([
		{ ms: 0, text: 'just now' },
		{ ms: 59_999, text: 'just now' },
		{ ms: 60_000, text: '1 min ago' },
		{ ms: 2 * 3_600_000, text: '2 h ago' }
	])('describes an age of $ms ms as "$text"', ({ ms, text }) => {
		expect(AccountFormat.age(NOW - ms, NOW)).toBe(text);
	});

	it('describes only future resets', () => {
		expect(AccountFormat.usageReset(null, NOW)).toBeNull();
		expect(AccountFormat.usageReset(NOW, NOW)).toBeNull();
		expect(AccountFormat.usageReset(NOW + 2 * 3_600_000, NOW)).toMatch(/^resets .+ \(in 2 h\)$/);
	});

	it('humanizes plan types', () => {
		expect(AccountFormat.planType('plus')).toBe('Plus');
		expect(AccountFormat.planType('chatgpt_pro')).toBe('Chatgpt pro');
	});
});
