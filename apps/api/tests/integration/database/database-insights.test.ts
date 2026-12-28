import { describe, expect, it } from 'vitest';

import { getSqlite } from 'src/database';
import { Analytics } from 'src/database/analytics';
import { Requests } from 'src/database/requests';

import type { RequestRecord } from '@ungate/shared';

const BASE = Date.UTC(2026, 10, 2, 12, 0, 0);

function seedAccounts(): void {
	const sqlite = getSqlite();
	const insert = sqlite.prepare(
		`INSERT INTO oauth_accounts (id, provider, label, access_token, created_at, updated_at)
		 VALUES (?, ?, ?, 'token', 0, 0)`
	);
	insert.run('acct-a', 'claude', 'Account A');
	insert.run('acct-b', 'claude', 'Account B');
}

function row(minutes: number, overrides: Partial<RequestRecord>): void {
	const id = Requests.record({
		model: 'claude-opus-4-8',
		source: 'claude',
		inputTokens: 1000,
		outputTokens: 100,
		stream: true,
		latencyMs: 1000,
		stopReason: 'end_turn',
		...overrides
	});
	getSqlite()
		.prepare('UPDATE requests SET timestamp = ? WHERE id = ?')
		.run(BASE + minutes * 60_000, id);
}

describe('Analytics.getInsights', () => {
	it('reports Cursor costs as unknown without rewriting historical placeholders', () => {
		seedAccounts();
		row(0, { source: 'cursor', accountId: 'acct-a' });
		row(1, { source: 'cursor', accountId: 'acct-b' });
		row(2, { source: 'claude', accountId: 'acct-b' });
		// Historical values must never be treated as a trustworthy Cursor price.
		getSqlite().prepare("UPDATE requests SET estimated_cost = 99 WHERE source = 'cursor'").run();
		const recent = Analytics.getRecent();
		expect(recent.filter((request) => request.source === 'cursor').map((request) => request.estimatedCost)).toEqual([null, null]);
		const knownCost = recent.find((request) => request.source === 'claude')!.estimatedCost;
		const insights = Analytics.getInsights('day', BASE, BASE + 10 * 60_000);
		expect(insights.accounts.find((account) => account.accountId === 'acct-a')).toMatchObject({
			estimatedCost: null,
			unknownCostRequests: 1
		});
		expect(insights.accounts.find((account) => account.accountId === 'acct-b')).toMatchObject({
			estimatedCost: knownCost,
			unknownCostRequests: 1
		});
		expect(getSqlite().prepare("SELECT estimated_cost AS cost FROM requests WHERE source = 'cursor'").all()).toEqual([
			{ cost: 99 },
			{ cost: 99 }
		]);
	});

	it('counts failed requests on Cursor-routed models as unknown cost', () => {
		seedAccounts();
		getSqlite()
			.prepare(
				"INSERT INTO model_mappings (id, label, provider, upstream_model) VALUES ('ungate-grok-4.7-high', 'Grok', 'cursor', 'grok-4.7-high')"
			)
			.run();
		row(0, { source: 'error', model: 'ungate-grok-4.7-high', accountId: 'acct-a', error: 'billing_blocked' });
		row(1, { source: 'error', accountId: 'acct-b', error: 'boom' });
		const insights = Analytics.getInsights('day', BASE, BASE + 10 * 60_000);
		expect(insights.accounts.find((account) => account.accountId === 'acct-a')).toMatchObject({
			estimatedCost: null,
			unknownCostRequests: 1
		});
		expect(insights.accounts.find((account) => account.accountId === 'acct-b')).toMatchObject({ unknownCostRequests: 0 });
	});

	it('aggregates telemetry for accounts, sessions, tools and continuations', () => {
		seedAccounts();
		// Legacy row from before telemetry: no cache split, no stop reason.
		row(-60, { inputTokens: 5000, stopReason: null });
		// Session s1 on account A: truncated, then continued; second turn hit a rotation.
		row(0, {
			sessionKey: 's1',
			turnIndex: 0,
			accountId: 'acct-a',
			attempts: 1,
			cacheReadTokens: 0,
			cacheCreationTokens: 800,
			stopReason: 'max_tokens',
			toolCallCount: 2,
			toolNames: ['Shell', 'Read'],
			reasoningTier: 'high',
			reasoningChars: 400,
			firstTokenMs: 300
		});
		row(1, {
			sessionKey: 's1',
			turnIndex: 1,
			inputTokens: 3000,
			accountId: 'acct-b',
			attempts: 2,
			rotationReason: 'five_hour',
			cacheReadTokens: 2400,
			cacheCreationTokens: 300,
			continuation: true,
			stopReason: 'tool_use',
			toolCallCount: 1,
			toolNames: ['Shell'],
			reasoningTier: 'high',
			firstTokenMs: 500
		});
		// Session s2 on account A with a user nudge after a normal stop.
		row(5, { sessionKey: 's2', turnIndex: 0, accountId: 'acct-a', cacheReadTokens: 0, cacheCreationTokens: 0 });
		row(6, {
			sessionKey: 's2',
			turnIndex: 1,
			accountId: 'acct-a',
			cacheReadTokens: 500,
			cacheCreationTokens: 0,
			continuation: true
		});
		// An upstream error.
		row(7, { source: 'error', error: 'Upstream 529: overloaded', stopReason: 'error', accountId: 'acct-b' });

		const insights = Analytics.getInsights('all', BASE - 3_600_000 * 2, BASE + 3_600_000);

		expect(insights.trackingSince).toBe(BASE);
		expect(insights.totals.requests).toBe(6);
		expect(insights.totals.trackedRequests).toBe(5);
		expect(insights.totals.rotatedRequests).toBe(1);
		// cache read 2400 + 500 over input of rows with a cache split (1000 + 3000 + 1000 + 1000).
		expect(insights.totals.cacheHitRate).toBeCloseTo(2900 / 6000);
		expect(insights.totals.sessions).toBe(2);
		expect(insights.totals.continuationRate).toBe(1);
		expect(insights.totals.poolBalance).not.toBeNull();

		const mix = insights.tokenMix[0];
		expect(mix.untrackedInput).toBe(5000 + 1000);
		expect(mix.cacheRead).toBe(2900);
		expect(mix.cacheWrite).toBe(1100);
		expect(mix.uncachedInput).toBe(200 + 300 + 1000 + 500);

		const [a, b] = ['acct-a', 'acct-b'].map((id) => insights.accounts.find((acct) => acct.accountId === id)!);
		expect(a.label).toBe('Account A');
		expect(a.requests).toBe(3);
		expect(b.requests).toBe(2);
		expect(b.errors).toBe(1);
		expect(b.rotatedIn).toBe(1);
		expect(a.share + b.share).toBeCloseTo(1);

		expect(insights.rotation.byReason).toEqual([{ key: 'five_hour', count: 1 }]);
		expect(insights.rotation.errorsByType).toEqual([{ key: 'Upstream N', count: 1 }]);

		expect(insights.tools.top).toEqual([
			{ key: 'Shell', count: 2 },
			{ key: 'Read', count: 1 }
		]);

		const s1 = insights.sessions.top.find((session) => session.sessionKey === 's1')!;
		expect(s1.turns).toBe(2);
		expect(s1.accounts).toBe(2);
		expect(s1.continuations).toBe(1);
		expect(s1.maxInputTokens).toBe(3000);
		expect(insights.sessions.turnsHistogram.find((bin) => bin.key === '2–5')?.count).toBe(2);
		// s1 grows 2000 tokens over one turn, s2 none: median 1000.
		expect(insights.sessions.medianGrowthPerTurn).toBe(1000);

		expect(insights.continuations.total).toBe(2);
		expect(Object.fromEntries(insights.continuations.byCause.map((c) => [c.key, c.count]))).toEqual({
			max_tokens: 1,
			nudge: 1
		});

		const high = insights.models.find((model) => model.reasoningTier === 'high')!;
		expect(high.requests).toBe(2);
		expect(high.reasoningChars).toBe(400);
		expect(high.firstTokenP50).toBe(300);
		expect(high.firstTokenP95).toBe(500);

		const stops = Object.fromEntries(insights.stopReasons.map((point) => [point.reason, point.count]));
		expect(stops).toEqual({ max_tokens: 1, tool_use: 1, end_turn: 2, error: 1 });
	});

	it('keeps mappings that share an upstream model apart', () => {
		const shared: Partial<RequestRecord> = { model: 'claude-opus-5-5', cacheCreationTokens: 0 };
		row(0, { ...shared, mappingId: 'opus-5.5-low', cacheReadTokens: 100, latencyMs: 1000, sessionKey: 'low', turnIndex: 0 });
		row(1, { ...shared, mappingId: 'opus-5.5-high', cacheReadTokens: 900, latencyMs: 5000, sessionKey: 'high', turnIndex: 0 });
		row(2, { ...shared, cacheReadTokens: 500, latencyMs: 3000, sessionKey: 'old', turnIndex: 0 });

		const insights = Analytics.getInsights('all', BASE - 60_000, BASE + 3_600_000);
		const byMapping = (a: { mappingId: string | null }, b: { mappingId: string | null }) =>
			String(a.mappingId).localeCompare(String(b.mappingId));
		const model = 'claude-opus-5-5';

		expect(insights.cacheHitRate.sort(byMapping)).toEqual([
			{ bucket: '2026-11-02', model, mappingId: null, hitRate: 0.5 },
			{ bucket: '2026-11-02', model, mappingId: 'opus-5.5-high', hitRate: 0.9 },
			{ bucket: '2026-11-02', model, mappingId: 'opus-5.5-low', hitRate: 0.1 }
		]);
		expect(
			insights.models.sort(byMapping).map(({ mappingId, requests, latencyP50 }) => ({ mappingId, requests, latencyP50 }))
		).toEqual([
			{ mappingId: null, requests: 1, latencyP50: 3000 },
			{ mappingId: 'opus-5.5-high', requests: 1, latencyP50: 5000 },
			{ mappingId: 'opus-5.5-low', requests: 1, latencyP50: 1000 }
		]);
		expect(Object.fromEntries(insights.sessions.top.map((session) => [session.sessionKey, session.mappingId]))).toEqual({
			low: 'opus-5.5-low',
			high: 'opus-5.5-high',
			old: null
		});
	});

	it('takes the model and mapping of a session from its last row when timestamps are equal', () => {
		row(0, { model: 'up-a', mappingId: 'map-a', sessionKey: 'tie', turnIndex: 0 });
		row(0, { model: 'up-b', mappingId: 'map-b', sessionKey: 'tie', turnIndex: 0 });

		const insights = Analytics.getInsights('all', BASE - 60_000, BASE + 3_600_000);

		expect(insights.sessions.top[0]).toMatchObject({ model: 'up-b', mappingId: 'map-b' });
	});

	it('merges older rows stored under a mapping id with the rows of that mapping', () => {
		row(0, { model: 'gpt-fast', source: 'openai', cacheReadTokens: 200 });
		row(1, { model: 'gpt-fast', source: 'openai', mappingId: 'gpt-fast', cacheReadTokens: 400 });

		const insights = Analytics.getInsights('all', BASE - 60_000, BASE + 3_600_000);

		expect(insights.cacheHitRate).toEqual([{ bucket: '2026-11-02', model: 'gpt-fast', mappingId: 'gpt-fast', hitRate: 0.3 }]);
		expect(insights.models).toHaveLength(1);
		expect(insights.models[0]).toMatchObject({ mappingId: 'gpt-fast', requests: 2 });
	});

	it('lists same-account retries among the reasons without counting them as rotations', () => {
		seedAccounts();
		row(0, { accountId: 'acct-a', attempts: 2, rotationReason: 'upstream_retry' });
		row(1, { accountId: 'acct-b', attempts: 3, rotationReason: 'upstream_transient' });
		row(2, { accountId: 'acct-b', attempts: 2 });
		row(3, { source: 'cursor', accountId: 'acct-a', attempts: 2, rotationReason: 'tool_args_repair' });

		const insights = Analytics.getInsights('day', BASE - 60_000, BASE + 3_600_000);

		expect(insights.totals.rotatedRequests).toBe(2);
		expect(insights.rotation.series.map((point) => point.rotated)).toEqual([2]);
		expect(insights.accounts.find((account) => account.accountId === 'acct-a')!.rotatedIn).toBe(0);
		expect(insights.accounts.find((account) => account.accountId === 'acct-b')!.rotatedIn).toBe(2);
		expect(insights.rotation.byReason).toHaveLength(4);
		expect(insights.rotation.byReason).toContainEqual({ key: 'upstream_retry', count: 1 });
		expect(insights.rotation.byReason).toContainEqual({ key: 'tool_args_repair', count: 1 });
	});

	it('counts rotation reasons only inside the period', () => {
		const limited: Partial<RequestRecord> = { source: 'error', stopReason: 'error', error: 'limit', attempts: 1 };
		row(-600, { ...limited, rotationReason: 'seven_day' });
		row(0, { ...limited, rotationReason: 'five_hour' });
		row(600, { ...limited, rotationReason: 'seven_day' });

		const insights = Analytics.getInsights('hour', BASE - 60_000, BASE + 60_000);

		expect(insights.rotation.byReason).toEqual([{ key: 'five_hour', count: 1 }]);
	});

	it.each(['first', 'last'])('ignores a failed %s request when measuring context growth', (position) => {
		const failed: Partial<RequestRecord> = { source: 'error', inputTokens: 0, outputTokens: 0, stopReason: 'error' };
		const turns: Partial<RequestRecord>[] = [{ inputTokens: 1000 }, { inputTokens: 3000 }];

		if (position === 'first') {
			turns.unshift(failed);
		} else {
			turns.push(failed);
		}

		turns.forEach((turn, index) => {
			row(index, { sessionKey: 'grow', turnIndex: index, ...turn });
		});

		const insights = Analytics.getInsights('all', BASE - 60_000, BASE + 3_600_000);

		expect(insights.sessions.medianGrowthPerTurn).toBe(2000);
		expect(insights.sessions.top[0].turns).toBe(3);
	});

	it.each<[string, Partial<RequestRecord>]>([
		['failed after reporting its input', { source: 'error', inputTokens: 7, stopReason: 'error' }],
		['cancelled before reporting its input', { inputTokens: 0, stopReason: 'aborted' }]
	])('ignores a last request that was %s when measuring context growth', (_name, last) => {
		row(0, { sessionKey: 'grow', turnIndex: 0, inputTokens: 1000 });
		row(1, { sessionKey: 'grow', turnIndex: 1, inputTokens: 3000 });
		row(2, { sessionKey: 'grow', turnIndex: 2, ...last });

		const insights = Analytics.getInsights('all', BASE - 60_000, BASE + 3_600_000);

		expect(insights.sessions.medianGrowthPerTurn).toBe(2000);
	});

	it('leaves failed requests out of the context samples', () => {
		row(0, { sessionKey: 'grow', turnIndex: 0, inputTokens: 1000 });
		row(1, { sessionKey: 'grow', turnIndex: 1, inputTokens: 3000 });
		row(2, { sessionKey: 'grow', turnIndex: 2, source: 'error', inputTokens: 7, stopReason: 'error' });

		const insights = Analytics.getInsights('all', BASE - 60_000, BASE + 3_600_000);

		expect(insights.sessions.contextSamples).toEqual([
			{ turnIndex: 1, inputTokens: 3000 },
			{ turnIndex: 0, inputTokens: 1000 }
		]);
	});

	it.each([
		['first', 0],
		['last', 1]
	])('measures context growth when a failed request shares the timestamp of the %s one', (_position, turn) => {
		// Inserted first, so an unfiltered lookup by timestamp would pick the failed row.
		row(turn, { sessionKey: 'grow', turnIndex: turn, source: 'error', inputTokens: 7, stopReason: 'error' });
		row(0, { sessionKey: 'grow', turnIndex: 0, inputTokens: 1000 });
		row(1, { sessionKey: 'grow', turnIndex: 1, inputTokens: 3000 });

		const insights = Analytics.getInsights('all', BASE - 60_000, BASE + 3_600_000);

		expect(insights.sessions.medianGrowthPerTurn).toBe(2000);
	});

	it('has no context growth for a session with a single turn', () => {
		row(0, { sessionKey: 'single', turnIndex: 0, inputTokens: 1000 });

		const insights = Analytics.getInsights('all', BASE - 60_000, BASE + 3_600_000);

		expect(insights.sessions.medianGrowthPerTurn).toBeNull();
	});

	it('has no context growth when every request of a session failed', () => {
		row(0, { sessionKey: 'dead', turnIndex: 0, source: 'error', inputTokens: 0, stopReason: 'error' });
		row(1, { sessionKey: 'dead', turnIndex: 1, source: 'error', inputTokens: 0, stopReason: 'error' });

		const insights = Analytics.getInsights('all', BASE - 60_000, BASE + 3_600_000);

		expect(insights.sessions.medianGrowthPerTurn).toBeNull();
	});

	it('keeps client cancellations out of account errors and latency percentiles', () => {
		seedAccounts();
		row(0, { accountId: 'acct-a', latencyMs: 1000 });
		row(1, { accountId: 'acct-a', latencyMs: 5, stopReason: 'aborted', error: 'Client cancelled stream' });

		const insights = Analytics.getInsights('all', BASE - 60_000, BASE + 3_600_000);

		expect(insights.accounts[0]).toMatchObject({ requests: 2, errors: 0 });
		expect(insights.rotation.errorsByType).toEqual([]);
		expect(insights.models[0]).toMatchObject({ requests: 2, latencyP50: 1000 });
	});

	it('takes latency percentiles from finished requests only', () => {
		row(0, { latencyMs: 1000 });
		row(1, { latencyMs: 3000 });
		row(2, { latencyMs: 9000, stopReason: 'aborted' });

		const insights = Analytics.getInsights('all', BASE - 60_000, BASE + 3_600_000);

		expect(insights.models[0]).toMatchObject({ requests: 3, latencyP50: 1000, latencyP95: 3000 });
	});

	it.each([
		['hour', '2026-11-02 12:05'],
		['day', '2026-11-02 12:00'],
		['all', '2026-11-02']
	] as const)('groups the %s period into buckets like %s', (period, bucket) => {
		row(5, {});

		const insights = Analytics.getInsights(period, BASE - 60_000, BASE + 3_600_000);

		expect(insights.tokenMix.map((point) => point.bucket)).toEqual([bucket]);
	});

	it('returns empty aggregates when nothing was recorded', () => {
		const insights = Analytics.getInsights('day', 0, Date.now());

		expect(insights.trackingSince).toBeNull();
		expect(insights.totals.cacheHitRate).toBeNull();
		expect(insights.totals.poolBalance).toBeNull();
		expect(insights.accounts).toEqual([]);
		expect(insights.sessions.top).toEqual([]);
		expect(insights.continuations.total).toBe(0);
	});
});
