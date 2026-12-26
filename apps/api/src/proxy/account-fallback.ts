import { logger } from 'src/utils/logger';

import { OAuthAccounts, PROVIDER_LABEL, type OAuthAccountRow } from '../database/oauth-accounts';
import { ModelCooldowns, type ModelCooldown } from '../usage/model-cooldowns';
import { UsageFetcher } from '../usage/usage-fetcher';
import { AccountUsageStore } from '../usage/usage-store';

import { UsageLimitClassifier, type UsageLimitClassification } from './usage-limit-classifier';

import type { SubscriptionProvider } from '@ungate/shared';

/** Minimal shape every subscription provider's `getValidToken` returns. */
export interface PinnedCredentials {
	localAccountId?: string;
	credentialVersion?: number;
}

/**
 * Result of inspecting one upstream attempt. `limit` set → the account hit its usage limit and the
 * coordinator rotates; otherwise `response` (possibly rebuilt because its body was read) is final.
 */
export interface InspectedAttempt {
	response: Response;
	limit?: UsageLimitClassification;
}

/** A final upstream response and the credentials it was sent with. */
export interface PinnedAttempt<C extends PinnedCredentials> {
	response: Response;
	credentials: C;
}

export interface AccountFallbackOptions<C extends PinnedCredentials> {
	provider: SubscriptionProvider;
	/** Upstream model, for providers with per-model quota: a limit then cools down only this model on the account. */
	model?: string;
	/** Valid credentials for exactly this local account (refreshing if needed), or null. */
	getCredentials: (accountId: string) => Promise<C | null>;
	/**
	 * One upstream attempt pinned to `credentials`, including the same-account 401 refresh retry.
	 * Returns the final response and the credentials it was sent with (refreshed ones after a retry).
	 */
	send: (credentials: C) => Promise<PinnedAttempt<C>>;
	/**
	 * Decides whether a response is a usage limit. Defaults to `AccountFallback.inspectHttp`
	 * (HTTP status/headers/body). A streaming pre-commit gate can wrap it to also peek at early SSE
	 * error events; it must return a replacement response that preserves any bytes it consumed.
	 */
	inspect?: (response: Response) => Promise<InspectedAttempt>;
	/** Downstream cancellation: stops fallback before the next attempt. */
	signal?: AbortSignal;
}

export type AccountFallbackOutcome<C> =
	| {
			kind: 'response';
			response: Response;
			credentials: C;
			accountId: string;
			attempts: number;
			/** Limit reason of the last account rotated away from, when the request was served by a fallback. */
			rotationReason: string | null;
	  }
	/** No account in the pool had usable credentials and none was sent to — callers keep their 401. */
	| { kind: 'no_credentials' }
	/**
	 * Answer 429 locally: every candidate was usage-limited, the active one was and auto-switch is
	 * off, or the tried accounts failed on their login while the rest are cooling down.
	 */
	| {
			kind: 'limited';
			message: string;
			reason: string;
			/** Last account tried before giving up. */
			accountId: string;
			attempts: number;
			retryAt: number | null;
			estimated: boolean;
			headers: Record<string, string>;
	  };

interface Candidate {
	account: OAuthAccountRow;
	/** Policy revision observed when this account was selected; the CAS guard for the next switch. */
	revision: number;
}

interface LimitRecord {
	accountId: string;
	reason: string;
	/** Safe upstream retry hints from the last limited response. */
	headers: Record<string, string>;
}

interface AuthFailure<C> {
	accountId: string;
	credentials: C;
	status: number;
	headers: Headers;
	body: string;
}

/** Rotation reason for an account whose credentials cannot be used (needs login, removed, rejected after refresh). */
const AUTH_ROTATION = 'auth';

interface RetryTime {
	at: number;
	estimated: boolean;
	/** Reason of the cooldown that ends at `at`. */
	reason: string;
}

const NO_CREDENTIALS = { kind: 'no_credentials' } as const;

/** Hop-by-hop / representation headers that are stale once a body has been read and re-wrapped. */
const STALE_HEADERS = new Set(['content-length', 'content-encoding', 'transfer-encoding', 'connection', 'keep-alive']);

/** Error bodies are small JSON objects; never buffer an unbounded body just to classify it. */
const ERROR_BODY_LIMIT = 64 * 1024;

/** Upstream retry hints that are safe to forward to the client. */
const SAFE_RETRY_HEADERS = ['retry-after', 'retry-after-ms', 'x-should-retry'];

export class AccountFallback {
	/**
	 * Runs one incoming request against the provider's subscription accounts. Each attempt is pinned
	 * to one local account id; on a recognized usage limit the account is cooled down and, when
	 * auto-switch is on, the policy is CAS-switched to the next eligible account and the request is
	 * retried there. An account whose credentials cannot be used (needs login, removed, no valid
	 * token, or a 401 that survived the refresh retry) rotates the same way with reason `auth`.
	 * Each account is tried at most once; cooldowns are never waited through.
	 * No database transaction spans a network call.
	 */
	static async run<C extends PinnedCredentials>(options: AccountFallbackOptions<C>): Promise<AccountFallbackOutcome<C>> {
		const { provider, model } = options;
		const inspect = options.inspect ?? ((response: Response) => this.inspectHttp(provider, response));
		const attempted = new Set<string>();
		let lastLimit: LimitRecord | undefined;
		/** Why the request last moved off an account: a limit reason, or `auth`. */
		let lastRotation: string | null = null;
		/** The last upstream 401, answered as-is when no account in the pool could serve the request. */
		let lastAuthFailure: AuthFailure<C> | undefined;
		let current = this.initialCandidate(provider, model);

		while (current) {
			options.signal?.throwIfAborted();
			const { account, revision } = current;
			attempted.add(account.id);
			const fresh = OAuthAccounts.get(account.id, provider);

			const modelCooldown = this.modelCooldown(account.id, model);

			if (!fresh || !OAuthAccounts.isEligible(fresh) || modelCooldown) {
				const unavailable = this.unavailableReason(fresh);
				let switchReason = AUTH_ROTATION;
				lastRotation = AUTH_ROTATION;

				if (fresh && !fresh.needsLogin) {
					lastLimit = {
						accountId: fresh.id,
						reason: modelCooldown?.reason ?? fresh.cooldownReason ?? 'cooling_down',
						headers: {}
					};
					lastRotation = lastLimit.reason;
					switchReason = unavailable;
				}

				logger.log(`[accounts] ${provider} account ${account.id} unavailable (${unavailable}), skipping`);
				current = this.advance(provider, revision, account.id, switchReason, attempted, model);
				continue;
			}

			const credentials = await options.getCredentials(account.id);

			if (!credentials || (credentials.localAccountId !== undefined && credentials.localAccountId !== account.id)) {
				lastRotation = AUTH_ROTATION;
				logger.log(`[accounts] ${provider} account ${account.id} has no usable credentials, skipping`);
				current = this.advance(provider, revision, account.id, AUTH_ROTATION, attempted, model);
				continue;
			}

			options.signal?.throwIfAborted();
			const sent = await options.send(credentials);
			AccountUsageStore.recordHeaders(provider, account.id, sent.response.headers);

			// `send` already refreshed once and retried on 401, so a 401 here means this account's
			// credentials are unusable for now; another account may still serve the request.
			if (sent.response.status === 401) {
				// Never mark needs-login here, even after a successful refresh: during a provider-wide 401
				// outage one request would sign out the whole pool. Only a rejected refresh token does that.
				const refreshed = sent.credentials.credentialVersion !== credentials.credentialVersion;
				lastAuthFailure = {
					accountId: account.id,
					credentials: sent.credentials,
					status: sent.response.status,
					headers: this.sanitizeHeaders(sent.response.headers),
					body: await this.readBounded(sent.response)
				};
				lastRotation = AUTH_ROTATION;
				logger.log(`[accounts] ${provider} account ${account.id} rejected (401${refreshed ? ' after refresh' : ''}), skipping`);
				current = this.advance(provider, revision, account.id, AUTH_ROTATION, attempted, model);
				continue;
			}

			const inspected = await inspect(sent.response);

			if (!inspected.limit) {
				if (attempted.size > 1) {
					logger.log(`[accounts] ${provider} request served by fallback account ${account.id}`);
				}

				const served: AccountFallbackOutcome<C> = {
					kind: 'response',
					response: inspected.response,
					credentials: sent.credentials,
					accountId: account.id,
					attempts: attempted.size,
					rotationReason: attempted.size > 1 ? lastRotation : null
				};

				return served;
			}

			const { limit } = inspected;
			await this.release(sent.response);
			await this.release(inspected.response);
			const until = this.coolDown(provider, account.id, limit, sent.credentials.credentialVersion, model);
			lastLimit = { accountId: account.id, reason: limit.reason, headers: this.safeRetryHeaders(sent.response.headers) };
			lastRotation = limit.reason;
			logger.log(
				`[accounts] ${provider} account ${account.id} usage limit (${limit.reason}); cooldown until ${this.describeTime(until, limit.estimated)}`
			);
			current = this.advance(provider, revision, account.id, limit.reason, attempted, model);
		}

		if (lastLimit) {
			return this.limitedOutcome(provider, lastLimit, attempted.size, model);
		}

		const poolLimit = this.untriedPoolLimit(provider, attempted, model);

		if (poolLimit) {
			return this.limitedOutcome(provider, poolLimit, attempted.size, model, true);
		}

		if (lastAuthFailure) {
			const { body, status, headers, credentials, accountId } = lastAuthFailure;
			const rejected: AccountFallbackOutcome<C> = {
				kind: 'response',
				response: new Response(body, { status, headers }),
				credentials,
				accountId,
				attempts: attempted.size,
				rotationReason: attempted.size > 1 ? lastRotation : null
			};

			return rejected;
		}

		return NO_CREDENTIALS;
	}

	/**
	 * Cools down the account, or only `model` on it when the provider's quota is per model, and
	 * returns the end time. A stale request (older credential generation) changes nothing.
	 */
	static coolDown(
		provider: SubscriptionProvider,
		accountId: string,
		limit: UsageLimitClassification,
		credentialVersion?: number,
		model?: string
	): number {
		const now = Date.now();
		const until = limit.resetAt ?? now;
		let marked = false;

		if (model === undefined) {
			marked = OAuthAccounts.markCooldown(accountId, until, limit.reason, limit.estimated, credentialVersion);
		} else {
			const row = OAuthAccounts.get(accountId, provider);
			marked = !!row && (credentialVersion === undefined || row.credentialVersion === credentialVersion);

			if (marked) {
				ModelCooldowns.mark(accountId, model, { until, reason: limit.reason, estimated: limit.estimated, markedAt: now });
			}
		}

		if (marked) {
			// Picks up an upgrade promptly; the fetch can only lift the cooldown, never extend it.
			UsageFetcher.refreshAfterCooldown(provider, accountId);
		}

		return until;
	}

	private static modelCooldown(accountId: string, model: string | undefined): ModelCooldown | undefined {
		if (model === undefined) {
			return undefined;
		}

		return ModelCooldowns.get(accountId, model);
	}

	/** Ids of accounts that cannot serve `model` right now although the account itself is available. */
	private static modelLimitedIds(provider: SubscriptionProvider, model: string | undefined): string[] {
		return OAuthAccounts.list(provider)
			.map((row) => row.id)
			.filter((id) => this.modelCooldown(id, model));
	}

	/** Earliest moment any signed-in account can serve the request again, or null when none is cooling down. */
	private static earliestRetry(provider: SubscriptionProvider, model: string | undefined, now: number): RetryTime | null {
		const retries: RetryTime[] = [];

		for (const row of OAuthAccounts.list(provider).filter((account) => !account.needsLogin)) {
			const retry = this.accountRetry(row, model, now);

			if (retry) {
				retries.push(retry);
			}
		}

		return retries.sort((a, b) => a.at - b.at)[0] ?? null;
	}

	/** The later of the account's own cooldown and the model's cooldown on it. */
	private static accountRetry(row: OAuthAccountRow, model: string | undefined, now: number): RetryTime | null {
		const cooldown = this.modelCooldown(row.id, model);
		let retry: RetryTime | null = null;

		if (row.cooldownUntil !== null && row.cooldownUntil > now) {
			retry = { at: row.cooldownUntil, estimated: row.cooldownEstimated, reason: row.cooldownReason ?? 'cooling_down' };
		}

		if (cooldown && cooldown.until > (retry?.at ?? now)) {
			retry = { at: cooldown.until, estimated: cooldown.estimated, reason: cooldown.reason };
		}

		return retry;
	}

	private static unavailableReason(account: OAuthAccountRow | undefined): string {
		if (!account) {
			return 'removed';
		}

		if (account.needsLogin) {
			return 'needs_login';
		}

		return 'cooling_down';
	}

	private static describeTime(timestamp: number, estimated: boolean): string {
		const time = new Date(timestamp).toISOString();

		if (estimated) {
			return `${time} (estimated)`;
		}

		return time;
	}

	/**
	 * Default HTTP-level inspection. Only 429s (plus Gemini's 403 `SUBSCRIPTION_REQUIRED`) can be
	 * usage limits, so other responses pass through untouched (body unread). A candidate body is read
	 * once to classify; a non-limit one is rebuilt with the same status/body and stale
	 * length/encoding headers removed.
	 */
	static async inspectHttp(provider: SubscriptionProvider, response: Response): Promise<InspectedAttempt> {
		const attempt: InspectedAttempt = { response };
		const candidate = response.status === 429 || (provider === 'gemini' && response.status === 403);

		if (!candidate) {
			return attempt;
		}

		const text = await this.readBounded(response);
		let body: unknown;

		try {
			body = JSON.parse(text);
		} catch {
			body = undefined;
		}

		const classification = UsageLimitClassifier.classify(provider, { status: response.status, headers: response.headers, body });

		if (classification.kind === 'usage_limit') {
			attempt.limit = classification;

			return attempt;
		}

		attempt.response = new Response(text, {
			status: response.status,
			statusText: response.statusText,
			headers: this.sanitizeHeaders(response.headers)
		});

		return attempt;
	}

	private static async release(response: Response): Promise<void> {
		if (response.bodyUsed || !response.body) {
			return;
		}

		await response.body.cancel().catch(() => undefined);
	}

	/** Reads at most `ERROR_BODY_LIMIT` bytes of an error body, then cancels the rest. */
	private static async readBounded(response: Response): Promise<string> {
		if (!response.body) {
			return '';
		}

		const reader = response.body.getReader();
		const decoder = new TextDecoder();
		let text = '';
		let size = 0;
		try {
			while (size < ERROR_BODY_LIMIT) {
				const { done, value } = await reader.read();

				if (done) {
					return text + decoder.decode();
				}

				size += value.byteLength;
				text += decoder.decode(value, { stream: true });
			}
			await reader.cancel().catch(() => undefined);

			return text + decoder.decode();
		} catch {
			return text;
		} finally {
			reader.releaseLock();
		}
	}

	/** Copy of `headers` without hop-by-hop or stale representation headers. */
	static sanitizeHeaders(headers: Headers): Headers {
		const result = new Headers();

		for (const [name, value] of headers.entries()) {
			if (!STALE_HEADERS.has(name.toLowerCase())) {
				result.append(name, value);
			}
		}

		return result;
	}

	/** Retry hints from an upstream error response that are safe to forward downstream. */
	static safeRetryHeaders(headers: Headers): Record<string, string> {
		const result: Record<string, string> = {};

		for (const name of SAFE_RETRY_HEADERS) {
			const value = headers.get(name);

			if (value !== null && /^[\w .,:+-]{1,64}$/.test(value)) {
				result[name] = value;
			}
		}

		return result;
	}

	private static initialCandidate(provider: SubscriptionProvider, model: string | undefined): Candidate | undefined {
		const { policy, account } = OAuthAccounts.selection(provider);

		if (account) {
			const active: Candidate = { account, revision: policy.revision };

			return active;
		}

		if (!policy.autoSwitch || policy.activeAccountId) {
			return undefined;
		}

		// Nothing active (e.g. the last active account was removed while others were cooling down):
		// adopt the first eligible saved account, CAS-guarded so a concurrent manual pick wins.
		// When every account is limited for this model, any eligible one is adopted so the client gets a 429, not a 401.
		const first =
			OAuthAccounts.nextEligible(provider, null, this.modelLimitedIds(provider, model)) ??
			OAuthAccounts.nextEligible(provider, null);

		if (!first || !OAuthAccounts.compareAndSelect(provider, policy.revision, null, first.id, 'auto_recover')) {
			return undefined;
		}

		const after = OAuthAccounts.selection(provider);

		if (after.account?.id !== first.id) {
			return undefined;
		}

		const recovered: Candidate = { account: after.account, revision: after.policy.revision };

		return recovered;
	}

	/**
	 * Next account for this request after `failedId` failed, or undefined to stop. Never overrides
	 * a newer selection: if the CAS loses (manual pick or another request switched first), the
	 * request follows the current selection when it is an untried eligible account.
	 */
	private static advance(
		provider: SubscriptionProvider,
		revision: number,
		failedId: string,
		reason: string,
		attempted: Set<string>,
		model: string | undefined
	): Candidate | undefined {
		if (!OAuthAccounts.policy(provider).autoSwitch) {
			return undefined;
		}

		const exclude = new Set([...attempted, ...this.modelLimitedIds(provider, model)]);
		const next = OAuthAccounts.switchToNextEligible(provider, revision, failedId, reason, exclude);
		const after = OAuthAccounts.selection(provider);

		if (next) {
			logger.log(`[accounts] ${provider} switched active account ${failedId} → ${next.id} (${reason})`);

			const switched: Candidate = { account: next, revision: revision + 1 };

			if (after.account?.id === next.id) {
				switched.revision = after.policy.revision;
			}

			return switched;
		}

		if (after.account && !exclude.has(after.account.id) && OAuthAccounts.isEligible(after.account)) {
			logger.log(`[accounts] ${provider} following concurrent selection ${after.account.id} after ${failedId} (${reason})`);

			const followed: Candidate = { account: after.account, revision: after.policy.revision };

			return followed;
		}

		return undefined;
	}

	/**
	 * Limit to report when every tried account failed on its login while others were skipped because
	 * they are cooling down: the client then learns when to retry instead of getting a bare 401.
	 */
	private static untriedPoolLimit(
		provider: SubscriptionProvider,
		attempted: Set<string>,
		model: string | undefined
	): LimitRecord | undefined {
		const lastTried = [...attempted].at(-1);

		if (!lastTried || !OAuthAccounts.policy(provider).autoSwitch) {
			return undefined;
		}

		const retry = this.earliestRetry(provider, model, Date.now());

		if (!retry) {
			return undefined;
		}

		const limit: LimitRecord = { accountId: lastTried, reason: retry.reason, headers: {} };

		return limit;
	}

	private static limitedOutcome<C>(
		provider: SubscriptionProvider,
		last: LimitRecord,
		attempts: number,
		model: string | undefined,
		loginFailed = false
	): AccountFallbackOutcome<C> {
		const now = Date.now();
		const label = PROVIDER_LABEL[provider];
		const autoSwitch = OAuthAccounts.policy(provider).autoSwitch;
		const failed = OAuthAccounts.get(last.accountId, provider);
		let retryAt: number | null = null;
		let estimated = false;
		let message: string;
		let scope = '';

		if (model !== undefined) {
			scope = ` for ${model}`;
		}

		if (autoSwitch) {
			const retry = this.earliestRetry(provider, model, now);
			retryAt = retry?.at ?? null;
			estimated = retry?.estimated ?? false;
			message = `All saved ${label} subscription accounts have reached their usage limit${scope}.`;

			if (loginFailed) {
				message = `No saved ${label} account is available: at least one was rejected or needs to sign in again, the rest have reached their usage limit${scope}.`;
			}

			if (retryAt) {
				message += ` Earliest retry: ${this.describeTime(retryAt, estimated)}.`;
			} else {
				message += ' Reconnect or add another account in Ungate.';
			}
		} else {
			let retry: RetryTime | null = null;

			if (failed) {
				retry = this.accountRetry(failed, model, now);
			}

			estimated = retry?.estimated ?? false;
			message = `The active ${label} account`;

			if (failed) {
				message = `${label} account "${failed.label}"`;
			}

			message += ` has reached its usage limit${scope} and automatic account switching is off.`;

			if (retry) {
				retryAt = retry.at;
				message += ` Retry after ${this.describeTime(retryAt, estimated)}, or select another account in Ungate.`;
			} else {
				message += ' Select another account in Ungate.';
			}
		}

		// Upstream hints are kept, but retry-after reflects the earliest *account-wide* retry time when known.
		const headers: Record<string, string> = { ...last.headers };

		if (retryAt) {
			headers['retry-after'] = String(Math.max(1, Math.ceil((retryAt - now) / 1000)));
		}

		const outcome: AccountFallbackOutcome<C> = {
			kind: 'limited',
			message,
			reason: last.reason,
			accountId: last.accountId,
			attempts,
			retryAt,
			estimated,
			headers
		};

		return outcome;
	}
}
