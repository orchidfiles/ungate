import { describe, expect, it } from 'vitest';

import { AccountFormat } from '../../src/features/auth/account-format';

const NOW = 1_800_000_000_000;

describe('AccountFormat switch reasons', () => {
	it('explains a switch caused by an unusable login', () => {
		expect(AccountFormat.switchReason('auth')).toBe('previous account had no working login');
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
