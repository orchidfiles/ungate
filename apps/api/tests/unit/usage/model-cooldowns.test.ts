import { afterEach, describe, expect, it } from 'vitest';

import { ModelCooldowns } from 'src/usage/model-cooldowns';

import type { UsageWindow } from '@ungate/shared';

const ACCOUNT = 'account';
const MODEL = 'gemini-4-carbon';
const MARKED_AT = 1_000;
const UNTIL = 100_000;

function quota(id: string, usedPercent: number): UsageWindow {
	return { id, label: id, usedPercent, resetsAt: null, windowMinutes: null };
}

function mark(reason = 'gemini_quota_exhausted', until = UNTIL): void {
	ModelCooldowns.mark(ACCOUNT, MODEL, { until, reason, estimated: false, markedAt: MARKED_AT });
}

describe('ModelCooldowns', () => {
	afterEach(() => {
		ModelCooldowns.clear(ACCOUNT);
	});

	it('expires by time and never shrinks', () => {
		mark();
		mark('shorter', UNTIL - 1);

		expect(ModelCooldowns.get(ACCOUNT, MODEL, UNTIL - 1)).toMatchObject({ until: UNTIL, reason: 'gemini_quota_exhausted' });
		expect(ModelCooldowns.get(ACCOUNT, MODEL, UNTIL)).toBeUndefined();
		expect(ModelCooldowns.get(ACCOUNT, 'other', 0)).toBeUndefined();
	});

	it.each([
		['its only window has quota left', [quota(MODEL, 40)]],
		['every token-type window has quota left', [quota(`${MODEL}_requests`, 40), quota(`${MODEL}_tokens`, 99)]],
		['only another model is exhausted', [quota(MODEL, 40), quota('gemini-other', 100)]]
	])('is lifted when %s', (_case, windows) => {
		mark();

		expect(ModelCooldowns.liftAvailable(ACCOUNT, windows, MARKED_AT + 1)).toEqual([MODEL]);
		expect(ModelCooldowns.get(ACCOUNT, MODEL, 0)).toBeUndefined();
	});

	it.each([
		{ name: 'one of its windows is exhausted', windows: [quota(`${MODEL}_requests`, 100), quota(`${MODEL}_tokens`, 10)] },
		{ name: 'no window covers the model', windows: [quota('gemini-other', 0), quota(`${MODEL}-mini`, 0)] },
		{ name: 'the usage was requested before the limit', windows: [quota(MODEL, 0)], fetchedSince: MARKED_AT },
		{ name: 'the plan does not include the model', windows: [quota(MODEL, 0)], reason: 'gemini_subscription_required' }
	])('stays when $name', ({ windows, fetchedSince, reason }) => {
		mark(reason);

		expect(ModelCooldowns.liftAvailable(ACCOUNT, windows, fetchedSince ?? MARKED_AT + 1)).toEqual([]);
		expect(ModelCooldowns.get(ACCOUNT, MODEL, 0)).toBeDefined();
	});
});
