import type { Database as DatabaseType } from 'better-sqlite3';

interface LegacyProviderRow {
	access_token: string;
	refresh_token: string | null;
	expires_at: number | null;
	email: string | null;
	account_id: string | null;
	created_at: number;
}

/**
 * Claude/OpenAI rows in `provider_settings` can reappear after `_0012` ran when an older Ungate
 * build (pre multi-account) shares the same database file and refreshes or logs in. The row is
 * left in place so that build keeps working; its credentials are adopted only when useful:
 * - no account saved for the provider → insert `legacy-<provider>` and make it active, unless the
 *   list is empty because the user removed the last account (policy `last_switch_reason` is
 *   `removed`): an explicit removal wins, even after the older build refreshes the row;
 * - `legacy-<provider>` still unverified (never reconnected) and the row's token expires later
 *   (i.e. is newer) → take over its credentials;
 * - anything else → no-op (never overwrite a verified account or a newer generation).
 * Idempotent: re-running with the same row changes nothing.
 */
export class LegacyOAuthAdoption {
	static adopt(sqlite: DatabaseType): void {
		sqlite.transaction(() => {
			for (const provider of ['claude', 'openai']) {
				const legacy = sqlite
					.prepare(
						'SELECT access_token, refresh_token, expires_at, email, account_id, created_at FROM provider_settings WHERE provider = ?'
					)
					.get(provider) as LegacyProviderRow | undefined;

				if (!legacy?.access_token) {
					continue;
				}

				const count = (
					sqlite.prepare('SELECT count(*) AS n FROM oauth_accounts WHERE provider = ?').get(provider) as { n: number }
				).n;

				if (count === 0) {
					this.insertFirstAccount(sqlite, provider, legacy);
				} else {
					this.takeNewerCredentials(sqlite, provider, legacy);
				}
			}
		})();
	}

	private static insertFirstAccount(sqlite: DatabaseType, provider: string, legacy: LegacyProviderRow): void {
		const policy = sqlite.prepare('SELECT last_switch_reason FROM oauth_policies WHERE provider = ?').get(provider) as
			| { last_switch_reason: string | null }
			| undefined;

		if (policy?.last_switch_reason === 'removed') {
			return;
		}

		const id = `legacy-${provider}`;
		sqlite
			.prepare(
				`INSERT INTO oauth_accounts (id, provider, label, email, provider_account_id, access_token, refresh_token, expires_at, created_at, updated_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
			)
			.run(
				id,
				provider,
				legacy.email ?? `${provider} account`,
				legacy.email,
				legacy.account_id,
				legacy.access_token,
				legacy.refresh_token,
				legacy.expires_at,
				legacy.created_at,
				Date.now()
			);
		sqlite.prepare('INSERT OR IGNORE INTO oauth_policies (provider) VALUES (?)').run(provider);
		sqlite
			.prepare(
				'UPDATE oauth_policies SET active_account_id = ?, revision = revision + 1 WHERE provider = ? AND active_account_id IS NULL'
			)
			.run(id, provider);
	}

	private static takeNewerCredentials(sqlite: DatabaseType, provider: string, legacy: LegacyProviderRow): void {
		sqlite
			.prepare(
				`UPDATE oauth_accounts SET access_token = ?, refresh_token = ?, expires_at = ?,
				 email = COALESCE(?, email), provider_account_id = COALESCE(?, provider_account_id),
				 credential_version = credential_version + 1, needs_login = 0, updated_at = ?
				 WHERE id = ? AND provider = ? AND provider_user_id IS NULL
				 AND access_token <> ? AND COALESCE(expires_at, 0) < COALESCE(?, 0)`
			)
			.run(
				legacy.access_token,
				legacy.refresh_token,
				legacy.expires_at,
				legacy.email,
				legacy.account_id,
				Date.now(),
				`legacy-${provider}`,
				provider,
				legacy.access_token,
				legacy.expires_at
			);
	}
}
