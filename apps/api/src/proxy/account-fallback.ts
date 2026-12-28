import { setTimeout } from 'node:timers/promises';

import { logger } from 'src/utils/logger';

import { OAuthAccounts, PROVIDER_LABEL, type OAuthAccountRow } from '../database/oauth-accounts';
import { UsageFetcher } from '../usage/usage-fetcher';
import { AccountUsageStore } from '../usage/usage-store';

import { UsageLimitClassifier, type UsageLimitClassification } from './usage-limit-classifier';

import type { SubscriptionProvider } from '@ungate/shared';

/** Minimal shape both `OAuth.getValidToken` and `OpenAIOAuthService.getValidToken` return. */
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
	/**
	 * Set when the attempt failed transiently before anything reached the client (e.g. an early
	 * SSE `overloaded_error`); names the failure for logs. The coordinator retries it like a 5xx.
	 */
	transient?: string;
}

/** A final upstream response and the credentials it was sent with. */
export interface PinnedAttempt<C extends PinnedCredentials> {
	response: Response;
	credentials: C;
}

export interface AccountFallbackOptions<C extends PinnedCredentials> {
	provider: SubscriptionProvider;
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
			/** Why the request last moved to another account, or `upstream_retry` when it was only repeated on its own. */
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
			/** `reason` for analytics, or `upstream_retry` when the request was only repeated on its own account. */
			rotationReason: string;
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
	/** Used for this request only, without being the saved selection; moving off it changes no policy. */
	borrowed?: boolean;
}

interface LimitRecord {
	accountId: string;
	reason: string;
	/** Safe upstream retry hints from the last limited response. */
	headers: Record<string, string>;
}

/** The limit reported to the client: the one on the account that becomes usable first. */
interface ReportedLimit {
	retryAt: number | null;
	estimated: boolean;
	/** Cooldown reason of that account; names the Claude window. */
	reason: string;
}

/** A failed upstream response kept in memory while other accounts are tried. */
interface HeldAnswer<C> {
	accountId: string;
	credentials: C;
	status: number;
	headers: Headers;
	body: string;
}

type LeftBehind<C> = { kind: 'answer'; answer: HeldAnswer<C> } | { kind: 'error'; error: unknown };

/** Rotation reason for an account whose credentials cannot be used (needs login, removed, rejected after refresh). */
const AUTH_ROTATION = 'auth';

const NO_CREDENTIALS = { kind: 'no_credentials' } as const;

/** Hop-by-hop / representation headers that are stale once a body has been read and re-wrapped. */
const STALE_HEADERS = new Set(['content-length', 'content-encoding', 'transfer-encoding', 'connection', 'keep-alive']);

/** Error bodies are small JSON objects; never buffer an unbounded body just to classify it. */
const ERROR_BODY_LIMIT = 64 * 1024;

/** Upstream retry hints that are safe to forward to the client. */
const SAFE_RETRY_HEADERS = ['retry-after', 'retry-after-ms', 'x-should-retry'];

/** Rotation reason for an account left after repeated transient upstream failures (it is not cooled down). */
const TRANSIENT_ROTATION = 'upstream_transient';

/** A pool-wide limit lifting later than this is not worth a client's automatic retries. */
const LONG_LIMIT_MS = 60_000;

/** Upstream statuses that say "try again shortly" rather than "this request is wrong". */
const TRANSIENT_STATUSES = new Set([500, 502, 503, 504, 529]);

/**
 * Pre-commit retry budget for transient failures: at most `maxRetries` extra attempts per request,
 * jittered exponential backoff from `baseDelayMs`, and no waits longer than `maxDelayMs` (a longer
 * `retry-after` is answered to the client instead of held open). No retry starts later than
 * `maxElapsedMs` after the request came in: the client gets no bytes meanwhile, so the tunnel may
 * drop it, and a slow failure may already have used up quota.
 */
export const UPSTREAM_RETRY = { maxRetries: 2, baseDelayMs: 500, maxDelayMs: 10_000, maxElapsedMs: 20_000 };

/** Recorded in analytics for a request repeated on the same account; no account change happened. */
export const SAME_ACCOUNT_RETRY = 'upstream_retry';

interface RetryBudget {
	startedAt: number;
	spent: number;
	/** Retries that stayed on the account that failed. */
	sameAccount: number;
	/** Transient failures seen per account in this request. */
	failures: Map<string, number>;
}

interface RetryPlan {
	next: Candidate;
	delayMs: number;
}

export class AccountFallback {
	/**
	 * Runs one incoming request against the provider's subscription accounts. Each attempt is pinned
	 * to one local account id; on a recognized usage limit the account is cooled down and, when
	 * auto-switch is on, the policy is CAS-switched to the next eligible account and the request is
	 * retried there. An account whose credentials cannot be used (needs login, removed, no valid
	 * token, or a 401 that survived the refresh retry) rotates the same way with reason `auth`.
	 * Transient failures are retried within `UPSTREAM_RETRY`, first on the same account, then on a
	 * borrowed one. Otherwise each account is tried at most once; cooldowns are never waited through.
	 * No database transaction spans a network call.
	 */
	static async run<C extends PinnedCredentials>(options: AccountFallbackOptions<C>): Promise<AccountFallbackOutcome<C>> {
		const { provider } = options;
		const inspect = options.inspect ?? ((response: Response) => this.inspectHttp(provider, response));
		const attempted = new Set<string>();
		let lastLimit: LimitRecord | undefined;
		/** Why the request last moved off an account: a limit reason, `auth` or `upstream_transient`. */
		let lastRotation: string | null = null;
		/** The last upstream 401, answered as-is when no account in the pool could serve the request. */
		let lastAuthFailure: HeldAnswer<C> | undefined;
		/** The transient failure of the last account the request moved off because of one. */
		let leftBehind: LeftBehind<C> | undefined;
		const budget: RetryBudget = { startedAt: Date.now(), spent: 0, sameAccount: 0, failures: new Map() };
		let current = this.initialCandidate(provider);

		while (current) {
			options.signal?.throwIfAborted();
			const { account } = current;
			attempted.add(account.id);
			const fresh = OAuthAccounts.get(account.id, provider);

			if (!fresh || !OAuthAccounts.isEligible(fresh)) {
				const unavailable = this.unavailableReason(fresh);
				let switchReason = AUTH_ROTATION;
				lastRotation = AUTH_ROTATION;

				if (fresh && !fresh.needsLogin) {
					lastLimit = { accountId: fresh.id, reason: fresh.cooldownReason ?? 'cooling_down', headers: {} };
					lastRotation = lastLimit.reason;
					switchReason = unavailable;
				}

				logger.log(`[accounts] ${provider} account ${account.id} unavailable (${unavailable}), skipping`);
				current = this.advance(provider, current, switchReason, attempted);
				continue;
			}

			const credentials = await options.getCredentials(account.id);

			if (!credentials || (credentials.localAccountId !== undefined && credentials.localAccountId !== account.id)) {
				lastRotation = AUTH_ROTATION;
				logger.log(`[accounts] ${provider} account ${account.id} has no usable credentials, skipping`);
				current = this.advance(provider, current, AUTH_ROTATION, attempted);
				continue;
			}

			options.signal?.throwIfAborted();
			let sent: PinnedAttempt<C>;
			let inspected: InspectedAttempt | undefined;

			try {
				sent = await options.send(credentials);
				AccountUsageStore.recordHeaders(provider, account.id, sent.response.headers);

				// Inspecting reads the start of a stream, so the connection can still drop here.
				if (sent.response.status !== 401) {
					inspected = await inspect(sent.response);
				}
			} catch (error) {
				if (options.signal?.aborted || !this.isTransportFailure(error)) {
					throw error;
				}

				const retry = this.planRetry(provider, current, `transport: ${String(error)}`, undefined, budget, attempted);

				if (!retry) {
					throw error;
				}

				if (retry.next.account.id !== account.id) {
					lastRotation = TRANSIENT_ROTATION;
					leftBehind = { kind: 'error', error };
				}

				await this.sleep(retry.delayMs, options.signal);
				current = retry.next;
				continue;
			}

			// `send` already refreshed once and retried on 401, so a 401 here means this account's
			// credentials are unusable for now; another account may still serve the request.
			if (!inspected) {
				// Never mark needs-login here, even after a successful refresh: during a provider-wide 401
				// outage one request would sign out the whole pool. Only a rejected refresh token does that.
				const refreshed = sent.credentials.credentialVersion !== credentials.credentialVersion;
				lastAuthFailure = await this.hold(sent.response, account.id, sent.credentials);
				lastRotation = AUTH_ROTATION;
				logger.log(`[accounts] ${provider} account ${account.id} rejected (401${refreshed ? ' after refresh' : ''}), skipping`);
				current = this.advance(provider, current, AUTH_ROTATION, attempted);
				continue;
			}

			const transient = this.transientFailure(inspected, sent.response.status);

			if (transient) {
				const retry = this.planRetry(provider, current, transient, sent.response.headers, budget, attempted);

				if (retry) {
					if (retry.next.account.id !== account.id) {
						lastRotation = TRANSIENT_ROTATION;
						leftBehind = { kind: 'answer', answer: await this.hold(inspected.response, account.id, sent.credentials) };
					}

					await this.release(sent.response);
					await this.release(inspected.response);

					await this.sleep(retry.delayMs, options.signal);
					current = retry.next;
					continue;
				}
			}

			if (!inspected.limit) {
				if (attempted.size > 1) {
					logger.log(`[accounts] ${provider} request served by fallback account ${account.id}`);
				}

				const served: AccountFallbackOutcome<C> = {
					kind: 'response',
					response: inspected.response,
					credentials: sent.credentials,
					accountId: account.id,
					attempts: attempted.size + budget.sameAccount,
					rotationReason: this.rotationReason(attempted, lastRotation, budget)
				};

				return served;
			}

			const { limit } = inspected;
			await this.release(sent.response);
			await this.release(inspected.response);
			const until = limit.resetAt ?? Date.now();
			if (OAuthAccounts.markCooldown(account.id, until, limit.reason, limit.estimated, sent.credentials.credentialVersion)) {
				// Picks up an upgrade promptly; the fetch can only lift the cooldown, never extend it.
				UsageFetcher.refreshAfterCooldown(provider, account.id);
			}
			lastLimit = { accountId: account.id, reason: limit.reason, headers: this.safeRetryHeaders(sent.response.headers) };
			lastRotation = limit.reason;
			logger.log(
				`[accounts] ${provider} account ${account.id} usage limit (${limit.reason}); cooldown until ${this.describeTime(until, limit.estimated)}`
			);
			current = this.advance(provider, current, limit.reason, attempted);
		}

		const attempts = attempted.size + budget.sameAccount;

		// The account left behind is neither limited nor signed out, so a limit or login failure on
		// the accounts tried after it must not hide that the request can simply be sent again.
		if (leftBehind?.kind === 'error') {
			throw leftBehind.error;
		}

		if (!leftBehind && lastLimit) {
			return this.limitedOutcome(provider, lastLimit, attempted, budget);
		}

		if (!leftBehind) {
			const poolLimit = this.untriedPoolLimit(provider, attempted);

			if (poolLimit) {
				return this.limitedOutcome(provider, poolLimit, attempted, budget, true);
			}
		}

		const held = leftBehind?.answer ?? lastAuthFailure;

		if (held) {
			const { body, status, headers, credentials, accountId } = held;
			const answered: AccountFallbackOutcome<C> = {
				kind: 'response',
				response: new Response(body, { status, headers }),
				credentials,
				accountId,
				attempts,
				rotationReason: this.rotationReason(attempted, lastRotation, budget)
			};

			return answered;
		}

		return NO_CREDENTIALS;
	}

	/** Reads a failed response into memory so it can be answered later if no other account serves the request. */
	private static async hold<C>(response: Response, accountId: string, credentials: C): Promise<HeldAnswer<C>> {
		const held: HeldAnswer<C> = {
			accountId,
			credentials,
			status: response.status,
			headers: this.sanitizeHeaders(response.headers),
			body: await this.readBounded(response)
		};

		return held;
	}

	private static rotationReason(attempted: Set<string>, lastRotation: string | null, budget: RetryBudget): string | null {
		if (attempted.size > 1) {
			return lastRotation;
		}

		if (budget.sameAccount > 0) {
			return SAME_ACCOUNT_RETRY;
		}

		return null;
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
	 * Default HTTP-level inspection. Only 429s can be usage limits for either provider, so other
	 * responses pass through untouched (body unread). A 429 body is read once to classify; a
	 * non-limit 429 is rebuilt with the same status/body and stale length/encoding headers removed.
	 */
	static async inspectHttp(provider: SubscriptionProvider, response: Response): Promise<InspectedAttempt> {
		const attempt: InspectedAttempt = { response };

		if (response.status !== 429) {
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

	/**
	 * Where to retry a transient upstream failure before anything was committed, after waiting
	 * `delayMs` (the upstream's `retry-after`, else jittered exponential backoff). The first failure
	 * on an account retries that account; a second one borrows the next eligible account for this
	 * request only, so a provider outage neither changes the saved selection nor cools anything
	 * down. Undefined when the budget or the time window is spent, no account is left, or the
	 * upstream asks for a longer wait than a request should hold.
	 */
	private static planRetry(
		provider: SubscriptionProvider,
		current: Candidate,
		why: string,
		headers: Headers | undefined,
		budget: RetryBudget,
		attempted: Set<string>
	): RetryPlan | undefined {
		if (budget.spent >= UPSTREAM_RETRY.maxRetries) {
			return undefined;
		}

		const hinted = this.retryAfterMs(headers);

		if (hinted !== undefined && hinted > UPSTREAM_RETRY.maxDelayMs) {
			logger.log(`[accounts] ${provider} transient failure (${why}); retry-after ${hinted}ms is too long, not retrying`);

			return undefined;
		}

		const backoff = UPSTREAM_RETRY.baseDelayMs * 2 ** budget.spent;
		const delayMs = hinted ?? Math.round(backoff / 2 + Math.random() * (backoff / 2));
		const elapsed = Date.now() - budget.startedAt;

		if (elapsed + delayMs > UPSTREAM_RETRY.maxElapsedMs) {
			logger.log(`[accounts] ${provider} transient failure (${why}) after ${elapsed}ms; too late to retry`);

			return undefined;
		}

		const { account } = current;
		const failures = (budget.failures.get(account.id) ?? 0) + 1;
		budget.failures.set(account.id, failures);
		// Another account may sit on a healthier path; with none left, the same account is retried.
		let next: Candidate | undefined;

		if (failures >= 2) {
			next = this.borrow(provider, current, attempted);
		}

		if (!next) {
			const fresh = OAuthAccounts.get(account.id, provider);

			if (!fresh || !OAuthAccounts.isEligible(fresh)) {
				return undefined;
			}

			next = { ...current, account: fresh };
			budget.sameAccount++;
		}

		budget.spent++;
		logger.log(
			`[accounts] ${provider} transient failure on ${account.id} (${why}); retrying on ${next.account.id} in ${delayMs}ms`
		);

		const plan: RetryPlan = { next, delayMs };

		return plan;
	}

	/** Name of a failure worth retrying before commit; undefined for a limit and any other answer. */
	private static transientFailure(inspected: InspectedAttempt, status: number): string | undefined {
		if (inspected.limit) {
			return undefined;
		}

		if (inspected.transient) {
			return inspected.transient;
		}

		if (TRANSIENT_STATUSES.has(status)) {
			return `http_${status}`;
		}

		return undefined;
	}

	/** Delay the upstream asked for via `retry-after-ms` or `retry-after` (seconds or HTTP date), if any. */
	private static retryAfterMs(headers: Headers | undefined): number | undefined {
		const ms = headers?.get('retry-after-ms');

		if (ms && Number(ms) >= 0) {
			return Number(ms);
		}

		const value = headers?.get('retry-after')?.trim();

		if (!value) {
			return undefined;
		}

		const seconds = Number(value);

		if (Number.isFinite(seconds)) {
			return Math.max(0, seconds * 1000);
		}

		const date = Date.parse(value);

		if (Number.isNaN(date)) {
			return undefined;
		}

		return Math.max(0, date - Date.now());
	}

	/** Network-level failure of the upstream call: `fetch` and body reads reject with TypeError. */
	private static isTransportFailure(error: unknown): boolean {
		return error instanceof TypeError;
	}

	/** Rejects as soon as `signal` aborts, so a cancelled client does not hold a retry. */
	private static async sleep(ms: number, signal?: AbortSignal): Promise<void> {
		signal?.throwIfAborted();
		await setTimeout(ms, undefined, { signal });
	}

	private static initialCandidate(provider: SubscriptionProvider): Candidate | undefined {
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
		const first = OAuthAccounts.nextEligible(provider, null);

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
	 * An untried account for this request only; the saved selection stays as it is. A selection
	 * that changed meanwhile (manual pick or another request) is followed first.
	 */
	private static borrow(provider: SubscriptionProvider, failed: Candidate, attempted: Set<string>): Candidate | undefined {
		const { policy, account: active } = OAuthAccounts.selection(provider);

		if (!policy.autoSwitch) {
			return undefined;
		}

		if (active && !attempted.has(active.id) && OAuthAccounts.isEligible(active)) {
			const followed: Candidate = { account: active, revision: policy.revision };

			return followed;
		}

		const next = OAuthAccounts.nextEligible(provider, failed.account.id, attempted);

		if (!next) {
			return undefined;
		}

		const borrowed: Candidate = { account: next, revision: policy.revision, borrowed: true };

		return borrowed;
	}

	/**
	 * Next account for this request after `failed`, or undefined to stop. Never overrides a newer
	 * selection: if the CAS loses (manual pick or another request switched first), the request
	 * follows the current selection when it is an untried eligible account.
	 */
	private static advance(
		provider: SubscriptionProvider,
		failed: Candidate,
		reason: string,
		attempted: Set<string>
	): Candidate | undefined {
		if (failed.borrowed) {
			return this.borrow(provider, failed, attempted);
		}

		if (!OAuthAccounts.policy(provider).autoSwitch) {
			return undefined;
		}

		const { revision } = failed;
		const failedId = failed.account.id;
		const next = OAuthAccounts.switchToNextEligible(provider, revision, failedId, reason, attempted);
		const after = OAuthAccounts.selection(provider);

		if (next) {
			logger.log(`[accounts] ${provider} switched active account ${failedId} → ${next.id} (${reason})`);

			const switched: Candidate = { account: next, revision: revision + 1 };

			if (after.account?.id === next.id) {
				switched.revision = after.policy.revision;
			}

			return switched;
		}

		if (after.account && !attempted.has(after.account.id) && OAuthAccounts.isEligible(after.account)) {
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
	private static untriedPoolLimit(provider: SubscriptionProvider, attempted: Set<string>): LimitRecord | undefined {
		const lastTried = [...attempted].at(-1);

		if (!lastTried || !OAuthAccounts.policy(provider).autoSwitch) {
			return undefined;
		}

		const retryAt = OAuthAccounts.earliestCooldownEnd(provider);

		if (retryAt === null) {
			return undefined;
		}

		const cooling = OAuthAccounts.list(provider).find((row) => !row.needsLogin && row.cooldownUntil === retryAt);
		const limit: LimitRecord = { accountId: lastTried, reason: cooling?.cooldownReason ?? 'cooling_down', headers: {} };

		return limit;
	}

	private static limitedOutcome<C>(
		provider: SubscriptionProvider,
		last: LimitRecord,
		attempted: Set<string>,
		budget: RetryBudget,
		loginFailed = false
	): AccountFallbackOutcome<C> {
		const now = Date.now();
		const label = PROVIDER_LABEL[provider];
		const autoSwitch = OAuthAccounts.policy(provider).autoSwitch;
		const failed = OAuthAccounts.get(last.accountId, provider);
		let retryAt: number | null = null;
		let estimated = false;
		let limitReason = last.reason;
		let message: string;

		if (autoSwitch) {
			retryAt = OAuthAccounts.earliestCooldownEnd(provider, now);

			if (retryAt) {
				const earliest = OAuthAccounts.list(provider).find((row) => !row.needsLogin && row.cooldownUntil === retryAt);
				estimated = !!earliest?.cooldownEstimated;
				limitReason = earliest?.cooldownReason ?? last.reason;
			}

			message = `All saved ${label} subscription accounts have reached their usage limit.`;

			if (loginFailed) {
				message = `No saved ${label} account is available: at least one was rejected or needs to sign in again, the rest have reached their usage limit.`;
			}

			if (retryAt) {
				message += ` Earliest retry: ${this.describeTime(retryAt, estimated)}.`;
			} else {
				message += ' Reconnect or add another account in Ungate.';
			}
		} else {
			estimated = !!failed?.cooldownEstimated;
			message = `The active ${label} account`;

			if (failed) {
				message = `${label} account "${failed.label}"`;
			}

			message += ' has reached its usage limit and automatic account switching is off.';

			if (failed?.cooldownUntil && failed.cooldownUntil > now) {
				retryAt = failed.cooldownUntil;
				limitReason = failed.cooldownReason ?? last.reason;
				message += ` Retry after ${this.describeTime(retryAt, estimated)}, or select another account in Ungate.`;
			} else {
				message += ' Select another account in Ungate.';
			}
		}

		const headers = this.limitHeaders(provider, last.headers, { retryAt, estimated, reason: limitReason }, now);

		const outcome: AccountFallbackOutcome<C> = {
			kind: 'limited',
			message,
			reason: last.reason,
			rotationReason: this.rotationReason(attempted, last.reason, budget) ?? last.reason,
			accountId: last.accountId,
			attempts: attempted.size + budget.sameAccount,
			retryAt,
			estimated,
			headers
		};

		return outcome;
	}

	/**
	 * Headers for a 429 answered locally. `upstream` holds the hints of the last account tried; once
	 * the retry time of the reported limit is known it replaces the hints that contradict it.
	 * Claude clients also get Anthropic's unified-limit headers. Claude Code ignores the status and
	 * reset without `representative-claim`, so the window is named whenever the cooldown reason has
	 * it. An estimated reset is not sent as a reset time, because clients show it as exact.
	 */
	static limitHeaders(
		provider: SubscriptionProvider,
		upstream: Record<string, string>,
		limit: ReportedLimit,
		now: number
	): Record<string, string> {
		const { retryAt, estimated, reason } = limit;
		const headers: Record<string, string> = { ...upstream };
		const isLong = retryAt !== null && retryAt - now > LONG_LIMIT_MS;

		if (retryAt) {
			headers['retry-after'] = String(Math.max(1, Math.ceil((retryAt - now) / 1000)));
			delete headers['retry-after-ms'];

			if (!isLong && headers['x-should-retry'] === 'false') {
				delete headers['x-should-retry'];
			}
		}

		if (provider !== 'claude') {
			return headers;
		}

		headers['anthropic-ratelimit-unified-status'] = 'rejected';
		const claim = UsageLimitClassifier.anthropicClaim(reason);

		if (claim) {
			headers['anthropic-ratelimit-unified-representative-claim'] = claim;
		}

		if (retryAt && !estimated) {
			headers['anthropic-ratelimit-unified-reset'] = String(Math.ceil(retryAt / 1000));
		}

		if (isLong) {
			headers['x-should-retry'] = 'false';
		}

		return headers;
	}
}
