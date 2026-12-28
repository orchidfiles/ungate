import { eq } from 'drizzle-orm';

import { OAuthAccounts } from './oauth-accounts';
import { providerSettings } from './schema';

import { getDb } from './index';

import type { AIProviderName, OAuthCredentials } from '../auth/base-provider';

/** `provider_settings` row of the user's Gemini OAuth client: `account_id` = client id, `access_token` = client secret. */
const GEMINI_OAUTH_CLIENT = 'gemini-oauth-client';

export class ProviderSettings {
	static getGeminiOAuthClient(): { clientId: string; clientSecret: string } | null {
		const row = getDb().select().from(providerSettings).where(eq(providerSettings.provider, GEMINI_OAUTH_CLIENT)).get();

		if (!row?.accountId) {
			return null;
		}

		return { clientId: row.accountId, clientSecret: row.accessToken };
	}

	static saveGeminiOAuthClient(clientId: string, clientSecret: string): void {
		getDb()
			.insert(providerSettings)
			.values({ provider: GEMINI_OAUTH_CLIENT, accessToken: clientSecret, accountId: clientId, createdAt: Date.now() })
			.onConflictDoUpdate({ target: providerSettings.provider, set: { accessToken: clientSecret, accountId: clientId } })
			.run();
	}

	static removeGeminiOAuthClient(): void {
		getDb().delete(providerSettings).where(eq(providerSettings.provider, GEMINI_OAUTH_CLIENT)).run();
	}

	static get(provider: AIProviderName) {
		if (provider === 'claude' || provider === 'openai') {
			const row = OAuthAccounts.active(provider);

			if (!row) {
				return undefined;
			}

			const settings = { ...row, accountId: row.providerAccountId, baseUrl: null };

			return settings;
		}

		const db = getDb();

		return db.select().from(providerSettings).where(eq(providerSettings.provider, provider)).get();
	}

	static upsertApiKey(provider: AIProviderName, accessToken: string, baseUrl?: string): void {
		const db = getDb();

		db.insert(providerSettings)
			.values({
				provider,
				accessToken,
				createdAt: Date.now(),
				...(baseUrl && { baseUrl })
			})
			.onConflictDoUpdate({
				target: providerSettings.provider,
				set: {
					accessToken,
					...(baseUrl !== undefined && { baseUrl })
				}
			})
			.run();
	}

	static upsertOAuth(provider: AIProviderName, data: OAuthCredentials): void {
		// Claude/OpenAI OAuth credentials live in oauth_accounts; this legacy path writes the active account.
		if (provider === 'claude' || provider === 'openai') {
			OAuthAccounts.upsertActiveCredentials(provider, data, { email: data.email, providerAccountId: data.accountId });

			return;
		}

		const db = getDb();

		db.insert(providerSettings)
			.values({
				provider,
				accessToken: data.accessToken,
				refreshToken: data.refreshToken,
				expiresAt: data.expiresAt,
				email: data.email ?? null,
				accountId: data.accountId ?? null,
				createdAt: Date.now()
			})
			.onConflictDoUpdate({
				target: providerSettings.provider,
				set: {
					accessToken: data.accessToken,
					refreshToken: data.refreshToken,
					expiresAt: data.expiresAt,
					email: data.email ?? null,
					accountId: data.accountId ?? null
				}
			})
			.run();
	}

	static updateBaseUrl(provider: AIProviderName, baseUrl: string): boolean {
		const db = getDb();
		const existing = this.get(provider);

		if (!existing) {
			return false;
		}

		db.update(providerSettings).set({ baseUrl }).where(eq(providerSettings.provider, provider)).run();

		return true;
	}

	static remove(provider: AIProviderName): void {
		if (provider === 'claude' || provider === 'openai') {
			const active = OAuthAccounts.active(provider);

			if (active) {
				OAuthAccounts.remove(provider, active.id);
			}

			return;
		}

		const db = getDb();

		db.delete(providerSettings).where(eq(providerSettings.provider, provider)).run();
	}
}
