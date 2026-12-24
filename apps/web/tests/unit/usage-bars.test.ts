import { render } from 'svelte/server';
import { describe, expect, it } from 'vitest';

import UsageBars from '../../src/features/auth/UsageBars.svelte';

import type { AccountUsage } from '@ungate/shared/frontend';

const NOW = 1_800_000_000_000;

function bodyOf(usedPercent: number, resetsAt: number | null): string {
	const usage: AccountUsage = {
		windows: [{ id: '5h', label: '5-hour', usedPercent, resetsAt, windowMinutes: 300 }],
		planType: null,
		source: 'endpoint',
		updatedAt: NOW,
		error: null
	};

	return render(UsageBars, { props: { usage, now: NOW } }).body;
}

describe('UsageBars', () => {
	it('shows 0% once the reset time has come', () => {
		const body = bodyOf(95, NOW);

		expect(body).toContain('aria-valuenow="0"');
		expect(body).toContain('0% used');
		expect(body).toContain('bg-success-500');
	});

	it('keeps the reported percentage before the reset time', () => {
		const body = bodyOf(95, NOW + 1);

		expect(body).toContain('aria-valuenow="95"');
		expect(body).toContain('95% used');
	});

	it.each([
		{ percent: 69, color: 'bg-success-500' },
		{ percent: 70, color: 'bg-warning-500' },
		{ percent: 89, color: 'bg-warning-500' },
		{ percent: 90, color: 'bg-error-500' }
	])('colors $percent% with $color', ({ percent, color }) => {
		expect(bodyOf(percent, null)).toContain(color);
	});
});
