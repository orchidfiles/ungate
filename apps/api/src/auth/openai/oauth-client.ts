import { config } from 'src/config';
import { logger } from 'src/utils/logger';

import { AccountAuthError } from '../account-auth-error';
import { REFRESH_TIMEOUT_MS } from '../account-token-service';

export class OpenAIOAuthClient {
	public static async exchangeCode(code: string, codeVerifier: string): Promise<Record<string, unknown>> {
		const oauthConfig = config.openai.oauth;
		let response: Response;
		try {
			response = await fetch(oauthConfig.tokenUrl, {
				method: 'POST',
				headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
				body: new URLSearchParams({
					grant_type: 'authorization_code',
					client_id: oauthConfig.clientId,
					code,
					redirect_uri: oauthConfig.redirectUri,
					code_verifier: codeVerifier
				})
			});
		} catch (error) {
			logger.error('Token exchange request failed:', error);
			let target = new URL(oauthConfig.tokenUrl).host;

			if (error instanceof Error) {
				const cause = error.cause as { code?: string } | undefined;

				if (cause?.code) {
					target = `${target} (${cause.code})`;
				}
			}

			throw new Error(`Could not reach ${target}. Check your connection and sign in again.`);
		}

		const body: unknown = await response.json().catch(() => null);

		if (!response.ok) {
			const reason = (body as { error?: { message?: unknown } } | null)?.error?.message;
			logger.error('Token exchange failed:', response.status, body);
			let message = `OpenAI rejected the sign-in (${response.status})`;

			if (typeof reason === 'string') {
				message = `${message}: ${reason}`;
			}

			throw new Error(message);
		}

		return (body ?? {}) as Record<string, unknown>;
	}

	public static async refreshToken(refreshTokenValue: string): Promise<Record<string, unknown> | null> {
		const oauthConfig = config.openai.oauth;

		try {
			const response = await fetch(oauthConfig.tokenUrl, {
				method: 'POST',
				headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
				body: new URLSearchParams({
					grant_type: 'refresh_token',
					client_id: oauthConfig.clientId,
					refresh_token: refreshTokenValue
				}),
				signal: AbortSignal.timeout(REFRESH_TIMEOUT_MS)
			});

			if (!response.ok) {
				const body: { error?: string } | null = await response.json().catch(() => null);

				if (response.status === 401 || body?.error === 'invalid_grant') {
					throw new AccountAuthError('refresh_rejected', 'Refresh rejected');
				}

				logger.error('Token refresh failed:', response.status);

				return null;
			}

			const parsedTokens = await response.json();
			const tokens = parsedTokens as Record<string, unknown>;

			return tokens;
		} catch (error) {
			if (error instanceof AccountAuthError) {
				throw error;
			}

			logger.error('Failed to refresh token');

			return null;
		}
	}
}
