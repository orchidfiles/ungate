export type AccountAuthErrorCode = 'account_not_found' | 'login_pending' | 'login_not_configured' | 'refresh_rejected';

/**
 * Expected account failures that callers branch on by `code`:
 * - `login_pending`: another login for the provider is pending; `pendingSessionId` identifies it when known;
 * - `login_not_configured`: the provider's OAuth client is set neither in the dashboard nor in the environment;
 * - `refresh_rejected`: the provider refused the refresh token, so the account needs a new login.
 */
export class AccountAuthError extends Error {
	constructor(
		readonly code: AccountAuthErrorCode,
		message: string,
		readonly pendingSessionId?: string
	) {
		super(message);
	}
}
