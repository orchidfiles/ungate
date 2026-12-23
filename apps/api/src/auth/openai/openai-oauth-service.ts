import { config } from 'src/config';
import { OAuthAccounts } from 'src/database/oauth-accounts';

import { AccountAuthError } from '../account-auth-error';
import { AccountLoginSessions } from '../account-login-sessions';
import { AccountTokenService, type RefreshResult } from '../account-token-service';

import { OpenAICallbackServer } from './callback-server';
import { OpenAIOAuthClient } from './oauth-client';
import { OpenAIOAuthUtils } from './openai-oauth-utils';

import type { AuthStatus, LoginStart } from '../../types/index';
import type { OAuthCredentials } from '../base-provider';
import type { AccountLoginCompleteResponse } from '@ungate/shared';
import type { ServerResponse } from 'node:http';

export class OpenAIOAuthService {
	private static starting = false;
	private static listenerSession: string | null = null;

	/**
	 * Starts a session-scoped login. Only one OpenAI login may be pending because the provider's
	 * fixed redirect URI owns a single local callback listener; overlapping starts throw
	 * a `login_pending` `AccountAuthError` instead of silently replacing the listener.
	 */
	public static async startLogin(accountId?: string): Promise<LoginStart> {
		const pending = AccountLoginSessions.findPending('openai');

		if (this.starting || pending) {
			throw new AccountAuthError('login_pending', 'Another login is already pending; cancel it first', pending);
		}

		this.starting = true;
		let sessionId: string | undefined;
		try {
			const { verifier, challenge } = await OpenAIOAuthUtils.generatePkce();
			const session = AccountLoginSessions.create('openai', verifier, accountId);
			sessionId = session.result.sessionId;
			await OpenAICallbackServer.stop();
			await OpenAICallbackServer.start((url, path, response) => this.handleCallbackRequest(url, path, response));
			this.listenerSession = sessionId;
			const oauthConfig = config.openai.oauth;
			const params = new URLSearchParams({
				response_type: 'code',
				client_id: oauthConfig.clientId,
				redirect_uri: oauthConfig.redirectUri,
				scope: oauthConfig.scope,
				code_challenge: challenge,
				code_challenge_method: oauthConfig.codeChallengeMethod,
				...oauthConfig.extraParams,
				state: sessionId
			});

			const login: LoginStart = { authUrl: `${oauthConfig.authorizeUrl}?${params}`, sessionId };

			return login;
		} catch (error) {
			if (sessionId) {
				AccountLoginSessions.cancel(sessionId, 'openai');
			}

			throw error;
		} finally {
			this.starting = false;
		}
	}

	public static async completeLogin(code: string, sessionId: string): Promise<AccountLoginCompleteResponse> {
		const session = AccountLoginSessions.claim(sessionId, 'openai');

		if (!session) {
			const missing: AccountLoginCompleteResponse = { ok: false, error: 'Session not found, expired, or already used' };

			return missing;
		}

		try {
			const tokens = await OpenAIOAuthClient.exchangeCode(code, session.verifier);

			if (typeof tokens.access_token !== 'string' || typeof tokens.id_token !== 'string') {
				throw new Error('OpenAI returned no access or id token');
			}

			// Identity is accepted only from the token endpoint response, never client-submitted claims.
			const parsed = OpenAIOAuthUtils.parseIdToken(tokens.id_token);

			if (!parsed.userId) {
				throw new Error('Provider did not return a user identity');
			}

			if (!AccountLoginSessions.pending(session)) {
				const expired: AccountLoginCompleteResponse = { ok: false, error: 'Login cancelled or expired' };

				return expired;
			}

			const row = OAuthAccounts.saveLogin(
				'openai',
				this.tokenResult(tokens, tokens.access_token, null),
				{
					providerUserId: parsed.userId,
					providerAccountId: OpenAIOAuthUtils.resolveWorkspace(parsed.authInfo),
					email: parsed.email
				},
				session.snapshot,
				session.reconnectId
			);
			AccountLoginSessions.finish(session, row.id);

			const saved: AccountLoginCompleteResponse = { ok: true, email: row.email ?? undefined, accountId: row.id };

			return saved;
		} catch (error) {
			let message = 'Login failed';

			if (error instanceof Error) {
				message = error.message;
			}

			AccountLoginSessions.finish(session, undefined, message);
			const failed: AccountLoginCompleteResponse = { ok: false, error: message };

			return failed;
		}
	}

	public static getSession(sessionId: string) {
		return AccountLoginSessions.status(sessionId, 'openai');
	}

	public static async cancelLogin(sessionId: string): Promise<boolean> {
		const cancelled = AccountLoginSessions.cancel(sessionId, 'openai');

		if (this.listenerSession === sessionId) {
			this.listenerSession = null;
			await OpenAICallbackServer.stop();
		}

		return cancelled;
	}

	private static async exchangeRefresh(token: string): Promise<RefreshResult | null> {
		const tokens = await OpenAIOAuthClient.refreshToken(token);

		if (!tokens || typeof tokens.access_token !== 'string') {
			return null;
		}

		return this.tokenResult(tokens, tokens.access_token, token);
	}

	private static tokenResult(
		tokens: Record<string, unknown>,
		accessToken: string,
		fallbackRefreshToken: string | null
	): RefreshResult & { refreshToken: string | null } {
		let refreshToken = fallbackRefreshToken;
		let expiresIn = 3600;

		if (typeof tokens.refresh_token === 'string') {
			refreshToken = tokens.refresh_token;
		}

		if (typeof tokens.expires_in === 'number') {
			expiresIn = tokens.expires_in;
		}

		const result = { accessToken, refreshToken, expiresAt: Date.now() + expiresIn * 1000 };

		return result;
	}

	public static async getValidToken(accountId?: string): Promise<OAuthCredentials | null> {
		return AccountTokenService.get('openai', accountId, 60_000, (token) => this.exchangeRefresh(token));
	}

	public static async refreshAccountToken(accountId: string, expectedVersion?: number): Promise<OAuthCredentials | null> {
		return AccountTokenService.refresh('openai', accountId, (token) => this.exchangeRefresh(token), expectedVersion);
	}

	public static async refreshToken(refreshTokenValue: string): Promise<OAuthCredentials | null> {
		const row = OAuthAccounts.list('openai').find((account) => account.refreshToken === refreshTokenValue);

		if (!row) {
			return null;
		}

		return this.refreshAccountToken(row.id, row.credentialVersion);
	}

	public static getAuthStatus(): AuthStatus {
		const row = OAuthAccounts.active('openai');
		const status: AuthStatus = { authenticated: !!row && !row.needsLogin, email: row?.email ?? undefined };

		return status;
	}

	public static logout(): void {
		const row = OAuthAccounts.active('openai');

		if (row) {
			OAuthAccounts.remove('openai', row.id);
		}
	}

	private static async handleCallbackRequest(
		requestUrl: string | undefined,
		path: string,
		response: ServerResponse
	): Promise<void> {
		const url = new URL(requestUrl ?? '/', config.openai.oauth.redirectUri);
		response.setHeader('Content-Type', 'text/html; charset=utf-8');

		if (url.pathname !== path) {
			response.statusCode = 404;
			response.end('Not found');

			return;
		}

		const sessionId = url.searchParams.get('state');
		const code = url.searchParams.get('code');

		if (!sessionId || sessionId !== this.listenerSession) {
			response.statusCode = 400;
			response.end('Invalid login session');

			return;
		}

		let result: AccountLoginCompleteResponse = { ok: false };

		if (code) {
			result = await this.completeLogin(code, sessionId);
		} else {
			const session = AccountLoginSessions.get(sessionId, 'openai');
			let reason = 'Missing authorization code';

			if (url.searchParams.has('error')) {
				reason = 'Provider denied authorization';
			}

			if (session) {
				AccountLoginSessions.finish(session, undefined, reason);
			}
		}

		response.statusCode = 400;

		if (result.ok) {
			response.statusCode = 200;
		}

		response.end(OpenAIOAuthUtils.callbackPage(result.ok, result.error));

		// Old callbacks cannot close a newer session's listener.
		if (this.listenerSession === sessionId) {
			this.listenerSession = null;
			await OpenAICallbackServer.stop();
		}
	}
}
