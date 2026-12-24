import { logger } from 'src/utils/logger';

import { OAuth } from '../auth/oauth';
import { OpenAIOAuthService } from '../auth/openai/openai-oauth-service';
import { config } from '../config';
import { OAuthAccounts, type OAuthAccountRow } from '../database/oauth-accounts';
import { RequestBuilder } from '../proxy/request-builder';

import { UsageFetchError } from './usage-fetch-error';
import { UsageParser, type UsageEndpointResult } from './usage-parsers';
import { AccountUsageStore } from './usage-store';

import type { OAuthCredentials } from '../auth/base-provider';
import type { SubscriptionProvider } from '@ungate/shared';

/** Accounts fetched (successfully or not) more recently than this are not fetched again unless forced. */
const USAGE_FETCH_THROTTLE_MS = 60_000;
const USAGE_FETCH_TIMEOUT_MS = 10_000;

interface Token {
	accessToken: string;
	credentialVersion?: number;
	/** ChatGPT workspace id (`chatgpt-account-id`). */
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
 * Live usage fetches from the providers' subscription usage endpoints. Read-only with respect to
 * account state: never cools an account down or marks it as needing login (token refresh still
 * goes through the shared account token service, so a rejected refresh token is recorded there).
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
		const token = await this.token(provider, accountId);

		if (!token) {
			throw new UsageFetchError('No valid login for this account');
		}

		let result = await this.request(provider, token);

		if (!result.ok && result.status === 401) {
			const refreshed = await this.refreshToken(provider, accountId, token.credentialVersion);

			if (!refreshed) {
				throw new UsageFetchError('Login expired; reconnect this account');
			}

			result = await this.request(provider, refreshed);
		}

		if (!result.ok) {
			throw new UsageFetchError(result.error);
		}

		// The account may have been removed while the request was in flight.
		if (!OAuthAccounts.get(accountId, provider)) {
			return;
		}

		AccountUsageStore.recordEndpoint(accountId, result);
	}

	private static async token(provider: SubscriptionProvider, accountId: string): Promise<Token | null> {
		if (provider === 'claude') {
			const claudeCredentials = await OAuth.getValidToken(accountId);

			if (claudeCredentials?.localAccountId !== accountId) {
				return null;
			}

			return claudeCredentials;
		}

		const credentials = await OpenAIOAuthService.getValidToken(accountId);

		if (credentials?.localAccountId !== accountId) {
			return null;
		}

		return this.workspaceToken(credentials);
	}

	/** ChatGPT usage is reported per workspace, so credentials without one cannot be used. */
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

		const credentials = await OpenAIOAuthService.refreshAccountToken(accountId, credentialVersion);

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
		} else {
			headers['chatgpt-account-id'] = token.workspaceId ?? '';
			headers.originator = 'codex_cli_rs';
		}

		return headers;
	}

	private static async send(provider: SubscriptionProvider, token: Token): Promise<Response> {
		const urls: Record<SubscriptionProvider, string> = {
			claude: config.anthropic.usageUrl,
			openai: config.openai.usageUrl
		};

		try {
			return await fetch(urls[provider], {
				method: 'GET',
				headers: this.headers(provider, token),
				signal: AbortSignal.timeout(USAGE_FETCH_TIMEOUT_MS)
			});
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

		return success;
	}

	private static parse(provider: SubscriptionProvider, body: unknown): UsageEndpointResult {
		if (provider === 'claude') {
			return UsageParser.getClaudeEndpointUsage(body);
		}

		return UsageParser.getCodexEndpointUsage(body);
	}
}
