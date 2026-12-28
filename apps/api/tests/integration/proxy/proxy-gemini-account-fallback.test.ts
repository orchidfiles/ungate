import { afterEach, describe, expect, it, vi } from 'vitest';

import { getSqlite } from 'src/database';
import { OAuthAccounts, type OAuthAccountRow } from 'src/database/oauth-accounts';
import { AccountFallback } from 'src/proxy/account-fallback';
import { GeminiClient } from 'src/proxy/gemini-client';
import authPlugin from 'src/routes/auth';
import { ModelCooldowns } from 'src/usage/model-cooldowns';
import { UsageFetcher } from 'src/usage/usage-fetcher';

import { withPlugin } from '../test-harness';

import type { ModelMappingConfig } from '@ungate/shared';

const mapping: ModelMappingConfig = {
	id: 'ungate-gemini-4-carbon-medium',
	label: 'Gemini 4 Carbon (medium)',
	provider: 'gemini',
	upstreamModel: 'gemini-4-carbon',
	sortOrder: 0,
	reasoningBudget: 'medium',
	serviceTier: null
};

const body = (stream = false) =>
	({ model: 'ungate-gemini-4-carbon-medium', messages: [{ role: 'user', content: 'hi' }], stream }) as never;

function add(user: string, project: string | null = `project-${user}`): OAuthAccountRow {
	return OAuthAccounts.saveLogin(
		'gemini',
		{ accessToken: `token-${user}`, refreshToken: `refresh-${user}`, expiresAt: Date.now() + 3_600_000 },
		{ providerUserId: user, providerAccountId: project, email: `${user}@example.com` },
		OAuthAccounts.list('gemini')
	);
}

const quotaExhausted = (retryDelay = '3600s') =>
	new Response(
		JSON.stringify({
			error: {
				code: 429,
				status: 'RESOURCE_EXHAUSTED',
				message: 'You have exhausted your capacity on this model.',
				details: [
					{
						'@type': 'type.googleapis.com/google.rpc.ErrorInfo',
						reason: 'QUOTA_EXHAUSTED',
						domain: 'cloudcode-pa.googleapis.com'
					},
					{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay }
				]
			}
		}),
		{ status: 429, headers: { 'content-type': 'application/json' } }
	);

const geminiSse = (text: string) =>
	new Response(
		`data: ${JSON.stringify({
			response: {
				candidates: [{ content: { role: 'model', parts: [{ text }] }, finishReason: 'STOP' }],
				usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 2 }
			}
		})}\n\n`,
		{ status: 200, headers: { 'content-type': 'text/event-stream' } }
	);

interface Sent {
	auth: string;
	envelope: { model: string; project: string; requestId: string; request: Record<string, unknown> };
}

function stubUpstream(responses: (() => Response)[]): Sent[] {
	const sent: Sent[] = [];
	vi.stubGlobal(
		'fetch',
		vi.fn((url: string, init?: RequestInit) => {
			expect(url).toBe('https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse');
			sent.push({
				auth: (init?.headers as Record<string, string>).Authorization,
				envelope: JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Sent['envelope']
			});

			return Promise.resolve(responses[sent.length - 1]());
		})
	);

	return sent;
}

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe('Gemini account fallback (GeminiClient.proxy)', () => {
	it('sends the Code Assist envelope pinned to the account project', async () => {
		add('a');
		const sent = stubUpstream([() => geminiSse('hello')]);

		const result = await GeminiClient.proxy(body(), mapping);

		expect(result.response.status).toBe(200);
		const json: unknown = await result.response.json();
		expect(json).toMatchObject({ choices: [{ message: { content: 'hello' } }] });
		expect(sent[0].auth).toBe('Bearer token-a');
		expect(sent[0].envelope).toMatchObject({
			model: 'gemini-4-carbon',
			project: 'project-a',
			request: { generationConfig: { thinkingConfig: { includeThoughts: true, thinkingLevel: 'medium' } } }
		});
		expect(sent[0].envelope.requestId).toMatch(/^agent-/);
		expect(sent[0].envelope).toMatchObject({ userAgent: 'antigravity', requestType: 'agent' });
		expect(sent[0].envelope.request.sessionId).toMatch(/^-\d+$/);
		expect(sent[0].envelope).not.toHaveProperty('user_prompt_id');
		expect(result.context).toMatchObject({ source: 'gemini', inputTokens: 3, outputTokens: 2 });
	});

	it('429 QUOTA_EXHAUSTED on A rotates to B, which becomes active while A cools down until the RetryInfo reset', async () => {
		const a = add('a');
		const b = add('b');
		OAuthAccounts.select('gemini', a.id);
		const sent = stubUpstream([() => quotaExhausted('3600s'), () => geminiSse('from b')]);
		const before = Date.now();

		const result = await GeminiClient.proxy(body(), mapping);

		expect(result.response.status).toBe(200);
		const json: unknown = await result.response.json();
		expect(json).toMatchObject({ choices: [{ message: { content: 'from b' } }] });
		expect(sent.map((call) => [call.auth, call.envelope.project])).toEqual([
			['Bearer token-a', 'project-a'],
			['Bearer token-b', 'project-b']
		]);
		expect(sent[0].envelope.requestId).toBe(sent[1].envelope.requestId);
		const policy = OAuthAccounts.policy('gemini');
		expect(policy.activeAccountId).toBe(b.id);
		expect(policy.lastSwitchReason).toBe('gemini_quota_exhausted');
		expect(OAuthAccounts.get(a.id)?.cooldownUntil).toBeNull();
		const cooled = ModelCooldowns.get(a.id, 'gemini-4-carbon');
		expect(cooled).toMatchObject({ reason: 'gemini_quota_exhausted', estimated: false });
		expect(cooled?.until).toBeGreaterThanOrEqual(before + 3_600_000);
		expect(result.context.telemetry).toMatchObject({ accountId: b.id, attempts: 2, rotationReason: 'gemini_quota_exhausted' });
	});

	it('keeps other models usable on an account whose quota for one model is spent', async () => {
		const a = add('a');
		const other: ModelMappingConfig = { ...mapping, id: 'ungate-gemini-flash', upstreamModel: 'gemini-flash' };
		const sent = stubUpstream([() => quotaExhausted('3600s'), () => geminiSse('flash works')]);

		const limited = await GeminiClient.proxy(body(), mapping);
		expect(limited.response.status).toBe(429);
		expect(Number(limited.response.headers.get('retry-after'))).toBeGreaterThan(3500);

		const served = await GeminiClient.proxy(body(), other);
		expect(served.response.status).toBe(200);
		expect(OAuthAccounts.get(a.id)?.cooldownUntil).toBeNull();

		// The exhausted model is refused locally, without another upstream call.
		const again = await GeminiClient.proxy(body(), mapping);
		expect(again.response.status).toBe(429);
		expect(sent).toHaveLength(2);
	});

	it.each([1, 2, 3])('rotates on an early quota error whose CRLF separator is split %i bytes before its end', async (cut) => {
		const a = add('a');
		add('b');
		OAuthAccounts.select('gemini', a.id);
		const early = () => {
			const error = {
				code: 429,
				status: 'RESOURCE_EXHAUSTED',
				message: 'quota',
				details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'QUOTA_EXHAUSTED' }]
			};
			const raw = `data: ${JSON.stringify({ error })}\r\n\r\n`;
			const encoder = new TextEncoder();

			return new Response(
				new ReadableStream<Uint8Array>({
					start(controller) {
						controller.enqueue(encoder.encode(raw.slice(0, -cut)));
						controller.enqueue(encoder.encode(raw.slice(-cut)));
						controller.close();
					}
				}),
				{ status: 200, headers: { 'content-type': 'text/event-stream' } }
			);
		};
		const sent = stubUpstream([early, () => geminiSse('from b')]);

		const result = await GeminiClient.proxy(body(), mapping);

		expect(result.response.status).toBe(200);
		expect(sent.map((call) => call.auth)).toEqual(['Bearer token-a', 'Bearer token-b']);
	});

	it('ignores a limit hit with credentials older than the saved ones', () => {
		const a = add('a');
		const limit = { kind: 'usage_limit', resetAt: Date.now() + 60_000, estimated: false, reason: 'gemini_quota_exhausted' } as const;

		AccountFallback.coolDown('gemini', a.id, limit, a.credentialVersion - 1, 'gemini-4-carbon');
		expect(ModelCooldowns.get(a.id, 'gemini-4-carbon')).toBeUndefined();

		AccountFallback.coolDown('gemini', a.id, limit, a.credentialVersion, 'gemini-4-carbon');
		expect(ModelCooldowns.get(a.id, 'gemini-4-carbon')).toBeDefined();
	});

	it('with no active account adopts one that can serve the model, and answers 429 when none can', async () => {
		const a = add('a');
		const b = add('b');
		const cooldown = { until: Date.now() + 60_000, reason: 'gemini_quota_exhausted', estimated: false, markedAt: Date.now() };
		const deactivate = () => getSqlite().exec("UPDATE oauth_policies SET active_account_id = NULL WHERE provider = 'gemini'");
		ModelCooldowns.mark(a.id, 'gemini-4-carbon', cooldown);
		deactivate();
		const sent = stubUpstream([() => geminiSse('from b')]);

		expect((await GeminiClient.proxy(body(), mapping)).response.status).toBe(200);
		expect(sent.map((call) => call.auth)).toEqual(['Bearer token-b']);
		expect(OAuthAccounts.policy('gemini')).toMatchObject({ activeAccountId: b.id, lastSwitchReason: 'auto_recover' });

		ModelCooldowns.mark(b.id, 'gemini-4-carbon', cooldown);
		deactivate();
		expect((await GeminiClient.proxy(body(), mapping)).response.status).toBe(429);
		expect(sent).toHaveLength(1);
	});

	it('shows model cooldowns on an available account until they are cleared or expire', async () => {
		const a = add('a');
		stubUpstream([() => quotaExhausted('3600s')]);
		await GeminiClient.proxy(body(), mapping);

		expect(OAuthAccounts.view('gemini').accounts[0]).toMatchObject({
			availability: 'available',
			modelCooldowns: [
				{ model: 'gemini-4-carbon', until: expect.any(Number), reason: 'gemini_quota_exhausted', estimated: false }
			]
		});
		expect(OAuthAccounts.dto(OAuthAccounts.get(a.id)!, null, Date.now() + 3_700_000).modelCooldowns).toEqual([]);

		const app = await withPlugin(authPlugin);
		const cleared = await app.inject({ method: 'POST', url: `/auth/gemini/accounts/${a.id}/clear-cooldown` });
		expect(cleared.json().accounts[0].modelCooldowns).toEqual([]);
		await app.close();
	});

	it('retries an exhausted model after a manual cooldown reset', async () => {
		const a = add('a');
		stubUpstream([() => quotaExhausted('3600s'), () => geminiSse('back')]);

		await GeminiClient.proxy(body(), mapping);
		OAuthAccounts.clearCooldown(a.id);

		const result = await GeminiClient.proxy(body(), mapping);
		expect(result.response.status).toBe(200);
	});

	it('cools down only the model after a post-commit quota error', async () => {
		const a = add('a');
		const failing = () =>
			new Response(
				`data: ${JSON.stringify({ response: { candidates: [{ content: { parts: [{ text: 'partial' }] } }] } })}\n\n` +
					`data: ${JSON.stringify({
						error: {
							code: 429,
							status: 'RESOURCE_EXHAUSTED',
							message: 'quota',
							details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'QUOTA_EXHAUSTED' }]
						}
					})}\n\n`,
				{ status: 200, headers: { 'content-type': 'text/event-stream' } }
			);
		const sent = stubUpstream([failing]);

		await GeminiClient.proxy(body(), mapping);

		expect(OAuthAccounts.get(a.id)?.cooldownUntil).toBeNull();
		expect((await GeminiClient.proxy(body(), mapping)).response.status).toBe(429);
		expect(sent).toHaveLength(1);
	});

	it('replays the real thought signature of a tool call, only to the account and model that issued it', async () => {
		const a = add('a');
		const b = add('b');
		OAuthAccounts.select('gemini', a.id);
		const toolCall = () =>
			new Response(
				`data: ${JSON.stringify({
					response: {
						candidates: [
							{
								content: {
									parts: [{ functionCall: { id: 'sig-1', name: 'Read', args: { path: 'a' } }, thoughtSignature: 'real-signature' }]
								},
								finishReason: 'STOP'
							}
						]
					}
				})}\n\n`,
				{ status: 200, headers: { 'content-type': 'text/event-stream' } }
			);
		const sent = stubUpstream([toolCall, () => geminiSse('ok'), () => geminiSse('ok')]);
		const followUp = {
			model: mapping.id,
			messages: [
				{ role: 'user', content: 'hi' },
				{
					role: 'assistant',
					content: null,
					tool_calls: [{ id: 'sig-1', type: 'function', function: { name: 'Read', arguments: '{"path":"a"}' } }]
				},
				{ role: 'tool', tool_call_id: 'sig-1', content: 'A' }
			]
		} as never;
		const signature = (index: number) => {
			const contents = sent[index].envelope.request.contents as { parts: { thoughtSignature?: string }[] }[];

			return contents[1].parts[0].thoughtSignature;
		};

		await GeminiClient.proxy(body(), mapping);
		await GeminiClient.proxy(followUp, mapping);
		expect(signature(1)).toBe('real-signature');

		OAuthAccounts.select('gemini', b.id);
		await GeminiClient.proxy(followUp, mapping);
		expect(signature(2)).toBe('skip_thought_signature_validator');
	});

	it('reports a client abort under the provider, before and during a buffered response', async () => {
		add('a');
		const before = new AbortController();
		before.abort();
		stubUpstream([]);
		const early = await GeminiClient.proxy(body(), mapping, before.signal);
		expect(early.response.status).toBe(499);
		expect(early.context).toMatchObject({ source: 'gemini', telemetry: { stopReason: 'aborted' } });

		const during = new AbortController();
		stubUpstream([
			() =>
				new Response(
					new ReadableStream<Uint8Array>({
						start(controller) {
							controller.enqueue(
								new TextEncoder().encode(
									`data: ${JSON.stringify({ response: { candidates: [{ content: { parts: [{ text: 'x' }] } }] } })}\n\n`
								)
							);
							during.signal.addEventListener('abort', () => controller.error(during.signal.reason));
						}
					}),
					{ status: 200, headers: { 'content-type': 'text/event-stream' } }
				)
		]);
		const pending = GeminiClient.proxy(body(), mapping, during.signal);
		setTimeout(() => during.abort(), 20);
		const late = await pending;
		expect(late.response.status).toBe(499);
		expect(late.context).toMatchObject({
			source: 'gemini',
			telemetry: { stopReason: 'aborted', accountId: OAuthAccounts.list('gemini')[0].id, attempts: 1 }
		});
	});

	it('forgets model cooldowns when the account is removed or signs in again', () => {
		const cooldown = { until: Date.now() + 60_000, reason: 'gemini_quota_exhausted', estimated: false, markedAt: Date.now() };
		const a = add('a');
		ModelCooldowns.mark(a.id, 'gemini-4-carbon', cooldown);
		expect(add('a').id).toBe(a.id);
		expect(ModelCooldowns.get(a.id, 'gemini-4-carbon')).toBeUndefined();

		ModelCooldowns.mark(a.id, 'gemini-4-carbon', cooldown);
		OAuthAccounts.remove('gemini', a.id);
		expect(ModelCooldowns.get(a.id, 'gemini-4-carbon')).toBeUndefined();
	});

	it('rotates past an account already limited for the model without activating it', async () => {
		const a = add('a');
		const b = add('b');
		const c = add('c');
		OAuthAccounts.select('gemini', a.id);
		ModelCooldowns.mark(b.id, 'gemini-4-carbon', {
			until: Date.now() + 60_000,
			reason: 'gemini_quota_exhausted',
			estimated: false,
			markedAt: Date.now()
		});
		const revision = OAuthAccounts.policy('gemini').revision;
		const sent = stubUpstream([() => quotaExhausted(), () => geminiSse('from c')]);

		const result = await GeminiClient.proxy(body(), mapping);

		expect(result.response.status).toBe(200);
		expect(sent.map((call) => call.auth)).toEqual(['Bearer token-a', 'Bearer token-c']);
		expect(OAuthAccounts.policy('gemini')).toMatchObject({ activeAccountId: c.id, revision: revision + 1 });
	});

	it('names the model and gives the earliest time a signed-in account can serve it', async () => {
		const now = Date.now();
		const mark = (id: string, seconds: number) =>
			ModelCooldowns.mark(id, 'gemini-4-carbon', {
				until: now + seconds * 1000,
				reason: 'gemini_quota_exhausted',
				estimated: false,
				markedAt: now
			});
		const a = add('a');
		const b = add('b');
		const signedOut = add('c');
		// `a` waits for its own cooldown (600 s), which outlasts the model's (300 s).
		mark(a.id, 300);
		OAuthAccounts.markCooldown(a.id, now + 600_000, 'usage_limit', false);
		mark(b.id, 1200);
		mark(signedOut.id, 60);
		OAuthAccounts.markNeedsLogin(signedOut.id, signedOut.credentialVersion, 'refresh_rejected');
		const sent = stubUpstream([]);

		const result = await GeminiClient.proxy(body(), mapping);

		expect(result.response.status).toBe(429);
		expect(sent).toHaveLength(0);
		const retryAfter = Number(result.response.headers.get('retry-after'));
		expect(retryAfter).toBeGreaterThan(590);
		expect(retryAfter).toBeLessThanOrEqual(600);
		const json: { error: { message: string } } = await result.response.json();
		expect(json.error.message).toContain('usage limit for gemini-4-carbon.');
	});

	it('with auto-switch off names the account and model, and marks a guessed retry time as estimated', async () => {
		const a = add('a');
		add('b');
		OAuthAccounts.select('gemini', a.id);
		OAuthAccounts.setAutoSwitch('gemini', false);
		const error = {
			code: 429,
			status: 'RESOURCE_EXHAUSTED',
			message: 'quota',
			details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'QUOTA_EXHAUSTED' }]
		};
		const sent = stubUpstream([
			() => new Response(JSON.stringify({ error }), { status: 429, headers: { 'content-type': 'application/json' } })
		]);

		const result = await GeminiClient.proxy(body(), mapping);

		expect(result.response.status).toBe(429);
		expect(sent).toHaveLength(1);
		const json: { error: { message: string } } = await result.response.json();
		expect(json.error.message).toContain(
			'Gemini account "a@example.com" has reached its usage limit for gemini-4-carbon and automatic account switching is off.'
		);
		expect(json.error.message).toContain('(estimated)');
		const retryAfter = Number(result.response.headers.get('retry-after'));
		expect(retryAfter).toBeGreaterThan(50);
		expect(retryAfter).toBeLessThanOrEqual(60);
	});

	it('active account needs login and the other is limited for the model → 429 with the model reset', async () => {
		const a = add('a');
		const b = add('b');
		OAuthAccounts.select('gemini', a.id);
		OAuthAccounts.markNeedsLogin(a.id, a.credentialVersion, 'refresh_rejected');
		ModelCooldowns.mark(b.id, 'gemini-4-carbon', {
			until: Date.now() + 600_000,
			reason: 'gemini_quota_exhausted',
			estimated: false,
			markedAt: Date.now()
		});
		const sent = stubUpstream([]);

		const result = await GeminiClient.proxy(body(), mapping);

		expect(result.response.status).toBe(429);
		expect(sent).toHaveLength(0);
		const retryAfter = Number(result.response.headers.get('retry-after'));
		expect(retryAfter).toBeGreaterThan(590);
		expect(retryAfter).toBeLessThanOrEqual(600);
		expect(result.context.telemetry).toMatchObject({ accountId: a.id, rotationReason: 'gemini_quota_exhausted' });
	});

	it('reports why a model that is already cooling down was refused', async () => {
		const a = add('a');
		ModelCooldowns.mark(a.id, 'gemini-4-carbon', {
			until: Date.now() + 60_000,
			reason: 'gemini_quota_exhausted',
			estimated: false,
			markedAt: Date.now()
		});
		stubUpstream([]);

		const result = await GeminiClient.proxy(body(), mapping);

		expect(result.response.status).toBe(429);
		expect(result.context.telemetry).toMatchObject({ accountId: a.id, rotationReason: 'gemini_quota_exhausted' });
	});

	it('refreshes the quota once after a model limit', async () => {
		const a = add('a');
		const refresh = vi.spyOn(UsageFetcher, 'refreshAfterCooldown').mockImplementation(() => undefined);
		stubUpstream([() => quotaExhausted()]);

		await GeminiClient.proxy(body(), mapping);

		expect(refresh).toHaveBeenCalledExactlyOnceWith('gemini', a.id);
	});

	it('still skips a limited account after passing one without credentials', async () => {
		const a = add('a');
		add('b', null);
		const c = add('c');
		const d = add('d');
		OAuthAccounts.select('gemini', a.id);
		ModelCooldowns.mark(c.id, 'gemini-4-carbon', {
			until: Date.now() + 60_000,
			reason: 'gemini_quota_exhausted',
			estimated: false,
			markedAt: Date.now()
		});
		const revision = OAuthAccounts.policy('gemini').revision;
		const sent = stubUpstream([() => quotaExhausted(), () => geminiSse('from d')]);

		const result = await GeminiClient.proxy(body(), mapping);

		expect(result.response.status).toBe(200);
		expect(sent.map((call) => call.auth)).toEqual(['Bearer token-a', 'Bearer token-d']);
		// a → b → d: the limited account is never activated in between.
		expect(OAuthAccounts.policy('gemini')).toMatchObject({ activeAccountId: d.id, revision: revision + 2 });
	});

	it('does not follow a concurrent selection of an account limited for the model', async () => {
		const a = add('a');
		const b = add('b');
		OAuthAccounts.select('gemini', a.id);
		ModelCooldowns.mark(b.id, 'gemini-4-carbon', {
			until: Date.now() + 60_000,
			reason: 'gemini_quota_exhausted',
			estimated: false,
			markedAt: Date.now()
		});
		const sent = stubUpstream([
			() => {
				OAuthAccounts.select('gemini', b.id);

				return quotaExhausted();
			}
		]);

		const result = await GeminiClient.proxy(body(), mapping);

		expect(result.response.status).toBe(429);
		expect(sent.map((call) => call.auth)).toEqual(['Bearer token-a']);
		expect(result.context.telemetry).toMatchObject({ accountId: a.id, attempts: 1 });
		expect(OAuthAccounts.policy('gemini').activeAccountId).toBe(b.id);
	});

	it('answers 502 when a buffered response breaks without a client abort', async () => {
		add('a');
		stubUpstream([
			() => {
				const chunk = { response: { candidates: [{ content: { parts: [{ text: 'x' }] } }] } };
				let reads = 0;

				return new Response(
					new ReadableStream<Uint8Array>({
						pull(controller) {
							if (reads++ === 0) {
								controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(chunk)}\n\n`));
							} else {
								controller.error(new Error('socket hang up'));
							}
						}
					}),
					{ status: 200, headers: { 'content-type': 'text/event-stream' } }
				);
			}
		]);

		const result = await GeminiClient.proxy(body(), mapping, new AbortController().signal);

		expect(result.response.status).toBe(502);
		expect(result.context).toMatchObject({
			source: 'error',
			telemetry: { stopReason: 'error', accountId: OAuthAccounts.list('gemini')[0].id, attempts: 1 }
		});
		const json: { error: { message: string } } = await result.response.json();
		expect(json.error.message).toContain('socket hang up');
	});

	it('records an aborted stream under the provider when the upstream read fails first', async () => {
		add('a');
		const abort = new AbortController();
		stubUpstream([
			() =>
				new Response(
					new ReadableStream<Uint8Array>({
						start(controller) {
							const chunk = { response: { candidates: [{ content: { parts: [{ text: 'x' }] } }] } };
							controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(chunk)}\n\n`));
							abort.signal.addEventListener('abort', () => controller.error(abort.signal.reason));
						}
					}),
					{ status: 200, headers: { 'content-type': 'text/event-stream' } }
				)
		]);

		const result = await GeminiClient.proxy(body(true), mapping, abort.signal);
		abort.abort();
		await result.response.text().catch(() => undefined);

		expect(getSqlite().prepare('SELECT source, stop_reason AS stopReason FROM requests').all()).toEqual([
			{ source: 'gemini', stopReason: 'aborted' }
		]);
	});

	it('returns a 429 usage_limit_reached when every account is exhausted', async () => {
		add('a');
		add('b');
		stubUpstream([() => quotaExhausted('600s'), () => quotaExhausted('1200s')]);

		const result = await GeminiClient.proxy(body(), mapping);

		expect(result.response.status).toBe(429);
		const json: { error: { type: string; message: string } } = await result.response.json();
		expect(json.error.type).toBe('usage_limit_reached');
		expect(json.error.message).toContain('Gemini');
	});

	it('does not rotate on MODEL_CAPACITY_EXHAUSTED (Google-side capacity)', async () => {
		const a = add('a');
		add('b');
		OAuthAccounts.select('gemini', a.id);
		const sent = stubUpstream([
			() =>
				new Response(
					JSON.stringify({
						error: {
							code: 429,
							status: 'RESOURCE_EXHAUSTED',
							message: 'No capacity available for model gemini-4-carbon',
							details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'MODEL_CAPACITY_EXHAUSTED' }]
						}
					}),
					{ status: 429, headers: { 'content-type': 'application/json' } }
				)
		]);

		const result = await GeminiClient.proxy(body(), mapping);

		expect(sent).toHaveLength(1);
		expect(result.response.status).toBe(429);
		const json: unknown = await result.response.json();
		expect(json).toMatchObject({ error: { type: 'rate_limit_error', code: 'resource_exhausted' } });
		expect(OAuthAccounts.get(a.id)?.cooldownUntil).toBeNull();
	});

	it('asks for sign-in when no account is usable, and for a reconnect when the account has no project', async () => {
		stubUpstream([]);
		const none = await GeminiClient.proxy(body(), mapping);
		expect(none.response.status).toBe(401);
		const noneJson: unknown = await none.response.json();
		expect(noneJson).toMatchObject({ error: { message: expect.stringContaining('Sign in') } });

		add('a', null);
		const noProject = await GeminiClient.proxy(body(), mapping);
		expect(noProject.response.status).toBe(401);
		const noProjectJson: unknown = await noProject.response.json();
		expect(noProjectJson).toMatchObject({ error: { message: expect.stringContaining('Code Assist project') } });
	});
});
