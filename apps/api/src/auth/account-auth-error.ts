export type AccountAuthErrorCode = 'account_not_found' | 'login_pending' | 'refresh_rejected';

/**
 * Expected account failures that callers branch on by `code`:
 * - `login_pending`: another login for the provider is pending; `pendingSessionId` identifies it when known;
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
