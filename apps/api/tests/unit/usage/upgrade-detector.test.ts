import { describe, expect, it } from 'vitest';

import { UpgradeDetector, type UpgradeCheckInput } from 'src/usage/upgrade-detector';
import { UsageParser } from 'src/usage/usage-parsers';

import type { UsageWindow } from '@ungate/shared';

const NOW = 1_800_000_000_000;
const win = (usedPercent: number, id = '5h'): UsageWindow => ({ id, label: id, usedPercent, resetsAt: null, windowMinutes: 300 });
const input = (overrides: Partial<UpgradeCheckInput>): UpgradeCheckInput => ({
	previousPlan: 'plus',
	newPlan: 'plus',
	windows: [win(100)],
	cooldownReason: 'codex_usage_limit_reached',
	cooldownUntil: NOW + 60_000,
	now: NOW,
	...overrides
});

describe('UpgradeDetector.getLiftReason', () => {
	it('lifts on a plan upgrade', () => {
		expect(UpgradeDetector.getLiftReason(input({ previousPlan: 'plus', newPlan: 'pro' }))).toBe('plan_upgraded');
		expect(UpgradeDetector.getLiftReason(input({ previousPlan: 'claude_pro', newPlan: 'claude_max_20x' }))).toBe('plan_upgraded');
		expect(UpgradeDetector.getLiftReason(input({ previousPlan: 'claude_max_5x', newPlan: 'claude_max_20x' }))).toBe(
			'plan_upgraded'
		);
	});

	it('does not lift on a downgrade or unchanged plan', () => {
		expect(UpgradeDetector.getLiftReason(input({ previousPlan: 'pro', newPlan: 'plus' }))).toBeNull();
		expect(UpgradeDetector.getLiftReason(input({ previousPlan: 'pro', newPlan: 'PRO' }))).toBeNull();
	});

	it('treats an unknown new tier as a change only after a known one', () => {
		expect(UpgradeDetector.getLiftReason(input({ previousPlan: 'plus', newPlan: 'mystery_tier' }))).toBe('plan_upgraded');
		expect(UpgradeDetector.getLiftReason(input({ previousPlan: 'mystery_tier', newPlan: 'other_tier' }))).toBeNull();
		expect(UpgradeDetector.getLiftReason(input({ previousPlan: null, newPlan: 'pro' }))).toBeNull();
	});

	it('lifts a usage-limit cooldown only when every window is under 100%', () => {
		expect(UpgradeDetector.getLiftReason(input({ windows: [win(40), win(99, '7d')] }))).toBe('usage_available');
		expect(UpgradeDetector.getLiftReason(input({ windows: [win(40), win(100, '7d')] }))).toBeNull();
		expect(UpgradeDetector.getLiftReason(input({ cooldownReason: 'anthropic_usage_limit_7d', windows: [win(10)] }))).toBe(
			'usage_available'
		);
	});

	it('needs endpoint windows (header-only data is never passed in)', () => {
		expect(UpgradeDetector.getLiftReason(input({ windows: [] }))).toBeNull();
	});

	it('ignores non-usage cooldown reasons for the usage path', () => {
		expect(UpgradeDetector.getLiftReason(input({ cooldownReason: 'anthropic_rate_limited', windows: [win(10)] }))).toBeNull();
		expect(UpgradeDetector.getLiftReason(input({ cooldownReason: 'codex_stream_error', windows: [win(10)] }))).toBeNull();
	});

	it('does nothing when the account is not cooling down', () => {
		expect(UpgradeDetector.getLiftReason(input({ cooldownUntil: null, newPlan: 'pro' }))).toBeNull();
		expect(UpgradeDetector.getLiftReason(input({ cooldownUntil: NOW - 1, newPlan: 'pro' }))).toBeNull();
	});
});

describe('UsageParser.getClaudeProfilePlan', () => {
	it('maps rate-limit tiers and org types', () => {
		expect(
			UsageParser.getClaudeProfilePlan({
				organization: { organization_type: 'claude_max', rate_limit_tier: 'default_claude_max_20x' }
			})
		).toBe('claude_max_20x');
		expect(UsageParser.getClaudeProfilePlan({ organization: { rate_limit_tier: 'default_claude_max_5x' } })).toBe(
			'claude_max_5x'
		);
		expect(UsageParser.getClaudeProfilePlan({ account: { has_claude_max: true }, organization: {} })).toBe('claude_max_5x');
		expect(UsageParser.getClaudeProfilePlan({ account: { has_claude_pro: true }, organization: {} })).toBe('claude_pro');
		expect(UsageParser.getClaudeProfilePlan({ organization: { organization_type: 'claude_team' } })).toBe('claude_team');
		expect(UsageParser.getClaudeProfilePlan({ organization: {} })).toBeNull();
		expect(UsageParser.getClaudeProfilePlan('nope')).toBeNull();
	});
});
