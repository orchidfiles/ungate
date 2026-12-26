import { logger } from 'src/utils/logger';

import { GeminiOAuthService } from '../auth/gemini/gemini-oauth-service';
import { OAuth } from '../auth/oauth';
import { OpenAIOAuthService } from '../auth/openai/openai-oauth-service';
import { config } from '../config';
import { OAuthAccounts, type OAuthAccountRow } from '../database/oauth-accounts';
import { RequestBuilder } from '../proxy/request-builder';

import { ModelCooldowns } from './model-cooldowns';
import { UpgradeDetector } from './upgrade-detector';
import { UsageFetchError } from './usage-fetch-error';
import { UsageParser, type UsageEndpointResult } from './usage-parsers';
import { AccountUsageStore } from './usage-store';

import type { OAuthCredentials } from '../auth/base-provider';
import type { SubscriptionProvider, UsageWindow } from '@ungate/shared';

/** Accounts fetched (successfully or not) more recently than this are not fetched again unless forced. */
const USAGE_FETCH_THROTTLE_MS = 60_000;
const USAGE_FETCH_TIMEOUT_MS = 10_000;

interface Token {
	accessToken: string;
	credentialVersion?: number;
	/** ChatGPT workspace id (`chatgpt-account-id`), or the Gemini Code Assist project id. */
	workspaceId?: string | null;
}

interface UsageFetchSuccess extends UsageEndpointResult {
	ok: true;
}

interface UsageFetchFailure {
	ok: false;
	status: number;
	error: string;
}

type UsageFetchResult = UsageFetchSuccess | UsageFetchFailure;

/**
 * Live usage fetches from the providers' subscription usage endpoints. Never cools an account down
 * or marks it as needing login (token refresh still goes through the shared account token service,
 * so a rejected refresh token is recorded there). The only state it writes is the last known plan
 * tier and, when that tier went up or every endpoint window is back under 100%, an early cooldown lift.
 */
export class UsageFetcher {
	private static lastAttempt = new Map<string, number>();
	private static inFlight = new Map<string, Promise<void>>();

	/**
	 * Refreshes `accountId`, or every account of `provider` that does not need login. `force` skips
	 * the throttle for explicit user actions; a fetch already in flight is still shared.
	 */
	static async refresh(provider: SubscriptionProvider, accountId?: string, force = false): Promise<void> {
		const rows = this.accounts(provider, accountId).filter((row) => !row.needsLogin);
		await Promise.all(rows.map((row) => this.refreshAccount(provider, row.id, force)));
	}

	private static accounts(provider: SubscriptionProvider, accountId?: string): OAuthAccountRow[] {
		if (!accountId) {
			return OAuthAccounts.list(provider);
		}

		const row = OAuthAccounts.get(accountId, provider);

		if (!row) {
			return [];
		}

		return [row];
	}

	/**
	 * Fire-and-forget refresh when an account enters cooldown, so an upgrade made in response to the
	 * limit is noticed without waiting for the dashboard poll. The per-account throttle still applies.
	 */
	static refreshAfterCooldown(provider: SubscriptionProvider, accountId: string): void {
		setImmediate(() => void this.refresh(provider, accountId).catch(() => undefined));
	}

	/** Test helper. */
	static reset(): void {
		this.lastAttempt.clear();
		this.inFlight.clear();
	}

	private static refreshAccount(provider: SubscriptionProvider, accountId: string, force: boolean): Promise<void> {
		const existing = this.inFlight.get(accountId);

		if (existing) {
			return existing;
		}

		const last = this.lastAttempt.get(accountId);

		if (!force && last !== undefined && Date.now() - last < USAGE_FETCH_THROTTLE_MS) {
			return Promise.resolve();
		}

		this.lastAttempt.set(accountId, Date.now());
		const promise = this.fetchAccount(provider, accountId)
			.catch((error) => this.recordFailure(provider, accountId, error))
			.finally(() => this.inFlight.delete(accountId));
		this.inFlight.set(accountId, promise);

		return promise;
	}

	/** Only `UsageFetchError` messages reach the dashboard; anything else is logged and shown generically. */
	private static recordFailure(provider: SubscriptionProvider, accountId: string, error: unknown): void {
		let message = 'Usage request failed';
		let detail = String(error);

		if (error instanceof Error) {
			detail = error.message;
		}

		if (error instanceof UsageFetchError) {
			message = error.message;
		}

		logger.log(`[usage] ${provider} account ${accountId}: ${detail}`);
		AccountUsageStore.recordError(accountId, message);
	}

	private static async fetchAccount(provider: SubscriptionProvider, accountId: string): Promise<void> {
		const startedAt = Date.now();
		const token = await this.token(provider, accountId);

		if (!token) {
			throw new UsageFetchError('No valid login for this account');
		}

		let used = token;
		let before = OAuthAccounts.get(accountId, provider);
		let result = await this.request(provider, token);

		if (!result.ok && result.status === 401) {
			const refreshed = await this.refreshToken(provider, accountId, token.credentialVersion);

			if (!refreshed) {
				throw new UsageFetchError('Login expired; reconnect this account');
			}

			used = refreshed;
			before = OAuthAccounts.get(accountId, provider);
			result = await this.request(provider, refreshed);
		}

		if (!result.ok) {
			throw new UsageFetchError(result.error);
		}

		// The account may have been removed while the request was in flight.
		const row = OAuthAccounts.get(accountId, provider);

		if (!row) {
			return;
		}

		AccountUsageStore.recordEndpoint(accountId, result);

		for (const model of ModelCooldowns.liftAvailable(accountId, result.windows, startedAt)) {
			logger.log(`[usage] ${provider} account ${accountId} cooldown of ${model} lifted (usage_available)`);
		}

		// The account changed while the request was in flight, e.g. it hit a limit: this usage may
		// predate the new cooldown. The plan stays unsaved too, so the next fetch still sees an upgrade.
		if (row.updatedAt !== before?.updatedAt || row.cooldownUntil !== before.cooldownUntil) {
			return;
		}

		this.liftCooldownIfUpgraded(row, result.windows, result.planType, used.credentialVersion);
	}

	/**
	 * The one place usage data touches account state: it may clear an existing cooldown (plan upgrade
	 * or every endpoint window back under 100%), never create or extend one, and never touches
	 * needs-login.
	 */
	private static liftCooldownIfUpgraded(
		row: OAuthAccountRow,
		windows: UsageWindow[],
		planType: string | null,
		credentialVersion: number | undefined
	): void {
		const now = Date.now();
		const reason = UpgradeDetector.getLiftReason({
			previousPlan: row.planType,
			newPlan: planType,
			windows,
			cooldownReason: row.cooldownReason,
			cooldownUntil: row.cooldownUntil,
			now
		});
		if (planType && planType !== row.planType) OAuthAccounts.setPlanType(row.id, planType);
		if (!reason) return;
		if (OAuthAccounts.clearCooldown(row.id, credentialVersion, row.provider as SubscriptionProvider)) {
			logger.log(`[usage] ${row.provider} account ${row.id} cooldown lifted (${reason})`);
		}
	}

	private static async token(provider: SubscriptionProvider, accountId: string): Promise<Token | null> {
		if (provider === 'claude') {
			const claudeCredentials = await OAuth.getValidToken(accountId);

			if (claudeCredentials?.localAccountId !== accountId) {
				return null;
			}

			return claudeCredentials;
		}

		const services = { openai: OpenAIOAuthService, gemini: GeminiOAuthService };
		const credentials = await services[provider].getValidToken(accountId);

		if (credentials?.localAccountId !== accountId) {
			return null;
		}

		return this.workspaceToken(credentials);
	}

	/** ChatGPT usage is per workspace and Gemini quota per project, so credentials without one cannot be used. */
	private static workspaceToken(credentials: OAuthCredentials | null): Token | null {
		if (!credentials?.accountId) {
			return null;
		}

		const token: Token = {
			accessToken: credentials.accessToken,
			credentialVersion: credentials.credentialVersion,
			workspaceId: credentials.accountId
		};

		return token;
	}

	private static async refreshToken(
		provider: SubscriptionProvider,
		accountId: string,
		credentialVersion: number | undefined
	): Promise<Token | null> {
		if (provider === 'claude') {
			return OAuth.refreshAccountToken(accountId, credentialVersion);
		}

		const services = { openai: OpenAIOAuthService, gemini: GeminiOAuthService };
		const credentials = await services[provider].refreshAccountToken(accountId, credentialVersion);

		return this.workspaceToken(credentials);
	}

	private static headers(provider: SubscriptionProvider, token: Token): Record<string, string> {
		const headers: Record<string, string> = {
			Accept: 'application/json',
			Authorization: `Bearer ${token.accessToken}`
		};

		if (provider === 'claude') {
			headers['anthropic-beta'] = config.anthropic.usageBeta;
			headers['User-Agent'] = RequestBuilder.getClaudeOAuthUserAgent();
		} else if (provider === 'gemini') {
			headers['Content-Type'] = 'application/json';
			headers['User-Agent'] = config.gemini.userAgent;
		} else {
			headers['chatgpt-account-id'] = token.workspaceId ?? '';
			headers.originator = 'codex_cli_rs';
		}

		return headers;
	}

	private static async send(provider: SubscriptionProvider, token: Token): Promise<Response> {
		const urls: Record<SubscriptionProvider, string> = {
			claude: config.anthropic.usageUrl,
			openai: config.openai.usageUrl,
			gemini: `${config.gemini.codeAssistUrl}:retrieveUserQuota`
		};
		const init: RequestInit = {
			method: 'GET',
			headers: this.headers(provider, token),
			signal: AbortSignal.timeout(USAGE_FETCH_TIMEOUT_MS)
		};

		// Code Assist reports quota for the account's managed project.
		if (provider === 'gemini') {
			init.method = 'POST';
			init.body = JSON.stringify({ project: token.workspaceId });
		}

		try {
			return await fetch(urls[provider], init);
		} catch (error) {
			if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
				throw new UsageFetchError('Usage request timed out');
			}

			throw new UsageFetchError('Usage request failed');
		}
	}

	private static async request(provider: SubscriptionProvider, token: Token): Promise<UsageFetchResult> {
		const response = await this.send(provider, token);
		const failure: UsageFetchFailure = {
			ok: false,
			status: response.status,
			error: `Usage request failed (HTTP ${response.status})`
		};

		if (!response.ok) {
			await response.body?.cancel().catch(() => undefined);

			return failure;
		}

		const body: unknown = await response.json().catch(() => undefined);

		if (body === undefined) {
			failure.error = 'Usage response was not JSON';

			return failure;
		}

		const success: UsageFetchSuccess = { ok: true, ...this.parse(provider, body) };

		if (provider === 'claude') {
			success.planType = await this.claudePlan(this.headers(provider, token));
		}

		return success;
	}

	private static parse(provider: SubscriptionProvider, body: unknown): UsageEndpointResult {
		if (provider === 'claude') {
			return UsageParser.getClaudeEndpointUsage(body);
		}

		if (provider === 'gemini') {
			// The tier comes from `loadCodeAssist` at login; quota buckets do not report it.
			const usage: UsageEndpointResult = { planType: null, windows: UsageParser.getGeminiQuotaBuckets(body), cleared: [] };

			return usage;
		}

		return UsageParser.getCodexEndpointUsage(body);
	}

	/** Best effort: a failed profile fetch only means the tier is unknown for this refresh. */
	private static async claudePlan(headers: Record<string, string>): Promise<string | null> {
		try {
			const response = await fetch(config.anthropic.profileUrl, {
				method: 'GET',
				headers,
				signal: AbortSignal.timeout(USAGE_FETCH_TIMEOUT_MS)
			});
			if (!response.ok) {
				await response.body?.cancel().catch(() => undefined);

				return null;
			}

			const body: unknown = await response.json().catch(() => undefined);

			return UsageParser.getClaudeProfilePlan(body);
		} catch {
			return null;
		}
	}
}
